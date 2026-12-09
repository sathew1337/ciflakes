import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/** After this long, a window of completed runs is treated as final. */
export const IMMUTABLE_AFTER_MS = 7 * 86_400_000;

const KEPT_HEADERS = ["content-type", "etag", "link"];

export interface CacheStats {
  /** Answered from disk without asking GitHub. */
  fresh: number;
  /** GitHub answered 304 Not Modified, body taken from disk. */
  revalidated: number;
  /** Downloaded in full. */
  downloaded: number;
  /** Offline only: requests the cache could not answer. */
  missed: number;
}

export interface CachedFetchOptions {
  dir: string;
  fetch: typeof globalThis.fetch;
  now: () => Date;
  /**
   * Answer only from disk, also with entries that are not final yet, and
   * never touch the network. A request the cache can't answer gets 410 Gone
   * and counts in `stats.missed`, so the caller can tell the data is
   * incomplete.
   */
  offline?: boolean;
}

/** Header on the 410 response an offline cache gives for a request it can't answer. */
export const CACHE_MISS_HEADER = "x-ciflakes-cache-miss";

interface Entry {
  url: string;
  etag: string;
  headers: Record<string, string>;
  body: string;
  /** Epoch ms after which the entry may be used without asking GitHub, or null. */
  finalAfter: number | null;
  /** For jobs: the run state the page was stored for, see RUN_STATE_HEADER. */
  runState?: string;
}

/**
 * Request header that fetchJobs sets to the run's attempt, status and
 * updated_at. It never reaches GitHub. Jobs of a completed run change only
 * when the run is re-run, which changes that state, so a stored page with all
 * jobs completed and the same state is used without asking.
 */
export const RUN_STATE_HEADER = "x-ciflakes-run-state";

/**
 * Removes ciflakes' own request headers. Wrap the fetch that talks to the
 * network with it: the cache, which sits above, still has to see them.
 */
export function stripHints(base: typeof globalThis.fetch): typeof globalThis.fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    if (!request.headers.has(RUN_STATE_HEADER)) return base(request);
    const headers = new Headers(request.headers);
    headers.delete(RUN_STATE_HEADER);
    return base(new Request(request, { headers }));
  };
}

/** CIFLAKES_CACHE_DIR, then $XDG_CACHE_HOME/ciflakes, then ~/.cache/ciflakes. */
export function cacheDir(env: Record<string, string | undefined>, home: () => string = homedir): string {
  if (env.CIFLAKES_CACHE_DIR) return env.CIFLAKES_CACHE_DIR;
  if (env.XDG_CACHE_HOME) return join(env.XDG_CACHE_HOME, "ciflakes");
  return join(home(), ".cache", "ciflakes");
}

const REPO_PATH = /^\/repos\/([^/]+)\/([^/]+)\//;
const RUNS_PATH = /^\/repos\/[^/]+\/[^/]+\/actions\/runs$/;
const JOBS_PATH = /^\/repos\/[^/]+\/[^/]+\/actions\/runs\/\d+\/jobs$/;
/** Annotations are only read for completed jobs, whose annotations no longer change. */
const ANNOTATIONS_PATH = /^\/repos\/[^/]+\/[^/]+\/check-runs\/\d+\/annotations$/;

/** Where a URL is stored, or undefined for URLs that are not cached. */
export function entryPath(dir: string, url: URL): string | undefined {
  const m = REPO_PATH.exec(url.pathname);
  if (!m) return undefined;
  const key = createHash("sha256").update(url.href).digest("hex").slice(0, 32);
  const safe = (s: string) => decodeURIComponent(s).replace(/[^A-Za-z0-9_.-]/g, "_").toLowerCase();
  return join(dir, safe(m[1]!), safe(m[2]!), `${key}.json.gz`);
}

/** Fields of a run that ciflakes reads. The rest (repository objects, head commit) is most of the size. */
const RUN_FIELDS = [
  "id",
  "name",
  "display_title",
  "workflow_id",
  "path",
  "event",
  "head_sha",
  "head_branch",
  "run_number",
  "run_attempt",
  "status",
  "conclusion",
  "created_at",
  "run_started_at",
  "updated_at",
  "html_url",
  "pull_requests",
];

type Json = Record<string, unknown>;

/** Shrinks a runs list for storage and works out when it becomes final. */
export function prepareRuns(url: URL, text: string): { body: string; finalAfter: number | null } {
  const data = JSON.parse(text) as { total_count: number; workflow_runs: Json[] };
  const runs = data.workflow_runs.map((run) => {
    const slim: Json = {};
    for (const f of RUN_FIELDS) if (f in run) slim[f] = run[f];
    const head = run.head_repository as Json | null | undefined;
    if (head) slim.head_repository = { full_name: head.full_name };
    return slim;
  });
  const body = JSON.stringify({ total_count: data.total_count, workflow_runs: runs });

  // created=a..b: once b is a week old and every run on the page is completed,
  // the page is not expected to change.
  const end = url.searchParams.get("created")?.split("..")[1];
  const endMs = end ? Date.parse(end) : NaN;
  const allDone = runs.every((r) => r.status === "completed");
  const finalAfter = Number.isFinite(endMs) && allDone ? endMs + IMMUTABLE_AFTER_MS : null;
  return { body, finalAfter };
}

const JOB_FIELDS = [
  "id",
  "run_id",
  "run_attempt",
  "workflow_name",
  "head_sha",
  "head_branch",
  "name",
  "status",
  "conclusion",
  "created_at",
  "started_at",
  "completed_at",
  "html_url",
];
const STEP_FIELDS = ["number", "name", "status", "conclusion", "started_at", "completed_at"];

const pick = (o: Json, fields: string[]): Json =>
  Object.fromEntries(fields.filter((f) => f in o).map((f) => [f, o[f]]));

/**
 * Shrinks a page of jobs for storage. Steps are kept only for jobs that did
 * not pass. The page is final a week after its last job completed, if every
 * job has completed.
 */
export function prepareJobs(text: string): { body: string; finalAfter: number | null } {
  const data = JSON.parse(text) as { total_count: number; jobs: Json[] };
  const jobs = data.jobs.map((j) => ({
    ...pick(j, JOB_FIELDS),
    ...(j.conclusion === "success" || j.conclusion === "skipped"
      ? {}
      : { steps: ((j.steps as Json[] | undefined) ?? []).map((st) => pick(st, STEP_FIELDS)) }),
  }));
  const body = JSON.stringify({ total_count: data.total_count, jobs });
  const allDone = data.jobs.length > 0 && data.jobs.every((j) => j.status === "completed");
  const last = Math.max(...data.jobs.map((j) => Date.parse(String(j.completed_at))));
  const finalAfter = allDone && Number.isFinite(last) ? last + IMMUTABLE_AFTER_MS : null;
  return { body, finalAfter };
}

async function readEntry(file: string): Promise<Entry | undefined> {
  try {
    const raw = await gunzipAsync(await readFile(file));
    const entry = JSON.parse(raw.toString("utf8")) as Entry;
    JSON.parse(entry.body); // an entry without a usable body counts as missing
    return entry;
  } catch {
    return undefined; // missing or damaged: treat as not cached
  }
}

async function writeEntry(file: string, entry: Entry): Promise<void> {
  try {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(tmp, await gzipAsync(JSON.stringify(entry)));
    await rename(tmp, file);
  } catch {
    // A cache that cannot be written only makes the next run slower.
  }
}

/**
 * A built Response has an empty `url`, but Octokit's paginate reads it, so
 * set it to the address the response belongs to.
 */
export function withUrl(response: Response, url: string): Response {
  Object.defineProperty(response, "url", { value: url });
  return response;
}

function fromEntry(entry: Entry): Response {
  return withUrl(new Response(entry.body, { status: 200, headers: entry.headers }), entry.url);
}

/**
 * Wraps fetch with a disk cache for GET requests under /repos/. Stored
 * responses are revalidated with If-None-Match, and runs lists that can no
 * longer change are served without a request.
 */
export function createCachedFetch(opts: CachedFetchOptions): {
  fetch: typeof globalThis.fetch;
  stats: CacheStats;
} {
  const stats: CacheStats = { fresh: 0, revalidated: 0, downloaded: 0, missed: 0 };

  const cachedFetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const file = request.method === "GET" ? entryPath(opts.dir, url) : undefined;
    if (!file) return opts.fetch(request);

    const runState = request.headers.get(RUN_STATE_HEADER) ?? undefined;
    const entry = await readEntry(file);
    if (opts.offline) {
      if (entry && entry.url === url.href) {
        stats.fresh++;
        return fromEntry(entry);
      }
      stats.missed++;
      return withUrl(
        new Response(JSON.stringify({ message: "Not in the local cache" }), {
          status: 410,
          headers: { "content-type": "application/json", [CACHE_MISS_HEADER]: "1" },
        }),
        url.href,
      );
    }
    if (entry && entry.url === url.href) {
      const final = entry.finalAfter !== null && opts.now().getTime() >= entry.finalAfter;
      const sameRun = runState !== undefined && entry.runState === runState;
      if (final || sameRun) {
        stats.fresh++;
        return fromEntry(entry);
      }
    }

    const headers = new Headers(request.headers);
    headers.delete(RUN_STATE_HEADER);
    if (entry?.etag) headers.set("if-none-match", entry.etag);
    const response = await opts.fetch(new Request(request, { headers }));

    // Jobs pages: remember the run state only when every job has completed
    // (prepareJobs gives finalAfter only then) and the run itself is done.
    const keepState = (finalAfter: number | null) =>
      runState !== undefined && finalAfter !== null && runState.endsWith(":completed") ? runState : undefined;

    if (response.status === 304 && entry) {
      stats.revalidated++;
      const state = keepState(entry.finalAfter);
      if (state && entry.runState !== state) await writeEntry(file, { ...entry, runState: state });
      return fromEntry(entry);
    }

    stats.downloaded++;
    const etag = response.headers.get("etag");
    if (response.status !== 200 || !etag) return response;

    const text = await response.text();
    try {
      JSON.parse(text);
    } catch {
      // Never store a body that can't be read back; pass it on unchanged.
      return withUrl(
        new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers }),
        response.url || url.href,
      );
    }
    let body = text;
    let finalAfter: number | null = null;
    try {
      if (RUNS_PATH.test(url.pathname)) ({ body, finalAfter } = prepareRuns(url, text));
      else if (JOBS_PATH.test(url.pathname)) ({ body, finalAfter } = prepareJobs(text));
      else if (ANNOTATIONS_PATH.test(url.pathname)) finalAfter = 0;
    } catch {
      // Unexpected shape: store it as is.
    }
    const kept: Record<string, string> = {};
    for (const h of KEPT_HEADERS) {
      const v = response.headers.get(h);
      if (v !== null) kept[h] = v;
    }
    await writeEntry(file, { url: url.href, etag, headers: kept, body, finalAfter, runState: keepState(finalAfter) });
    return withUrl(
      new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers }),
      response.url || url.href,
    );
  };

  return { fetch: cachedFetch, stats };
}
