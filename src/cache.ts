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
}

export interface CachedFetchOptions {
  dir: string;
  fetch: typeof globalThis.fetch;
  now: () => Date;
}

interface Entry {
  url: string;
  etag: string;
  headers: Record<string, string>;
  body: string;
  /** Epoch ms after which the entry may be used without asking GitHub, or null. */
  finalAfter: number | null;
}

/** CIFLAKES_CACHE_DIR, then $XDG_CACHE_HOME/ciflakes, then ~/.cache/ciflakes. */
export function cacheDir(env: Record<string, string | undefined>, home: () => string = homedir): string {
  if (env.CIFLAKES_CACHE_DIR) return env.CIFLAKES_CACHE_DIR;
  if (env.XDG_CACHE_HOME) return join(env.XDG_CACHE_HOME, "ciflakes");
  return join(home(), ".cache", "ciflakes");
}

const REPO_PATH = /^\/repos\/([^/]+)\/([^/]+)\//;
const RUNS_PATH = /^\/repos\/[^/]+\/[^/]+\/actions\/runs$/;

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

async function readEntry(file: string): Promise<Entry | undefined> {
  try {
    const raw = await gunzipAsync(await readFile(file));
    return JSON.parse(raw.toString("utf8")) as Entry;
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
  const stats: CacheStats = { fresh: 0, revalidated: 0, downloaded: 0 };

  const cachedFetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const file = request.method === "GET" ? entryPath(opts.dir, url) : undefined;
    if (!file) return opts.fetch(request);

    const entry = await readEntry(file);
    if (entry && entry.url === url.href && entry.finalAfter !== null && opts.now().getTime() >= entry.finalAfter) {
      stats.fresh++;
      return fromEntry(entry);
    }

    const headers = new Headers(request.headers);
    if (entry?.etag) headers.set("if-none-match", entry.etag);
    const response = await opts.fetch(new Request(request, { headers }));

    if (response.status === 304 && entry) {
      stats.revalidated++;
      return fromEntry(entry);
    }

    stats.downloaded++;
    const etag = response.headers.get("etag");
    if (response.status !== 200 || !etag) return response;

    const text = await response.text();
    let body = text;
    let finalAfter: number | null = null;
    if (RUNS_PATH.test(url.pathname)) {
      try {
        ({ body, finalAfter } = prepareRuns(url, text));
      } catch {
        // Unexpected shape: store it as is.
      }
    }
    const kept: Record<string, string> = {};
    for (const h of KEPT_HEADERS) {
      const v = response.headers.get(h);
      if (v !== null) kept[h] = v;
    }
    await writeEntry(file, { url: url.href, etag, headers: kept, body, finalAfter });
    return withUrl(
      new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers }),
      response.url || url.href,
    );
  };

  return { fetch: cachedFetch, stats };
}
