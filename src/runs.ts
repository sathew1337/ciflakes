import type { Client } from "./github.js";
import { createLimiter } from "./limit.js";
import type { Repo } from "./repo.js";

export interface WorkflowRun {
  id: number;
  name: string;
  workflowId: number;
  path: string;
  event: string;
  headSha: string;
  headBranch: string | null;
  runAttempt: number;
  status: string | null;
  conclusion: string | null;
  createdAt: string;
  runStartedAt: string | null;
  updatedAt: string;
  htmlUrl: string;
}

export interface Progress {
  windowsDone: number;
  windowsTotal: number;
  runs: number;
}

export interface FetchRunsOptions {
  since: Date;
  until: Date;
  concurrency?: number;
  onProgress?: (p: Progress) => void;
}

export interface FetchRunsResult {
  runs: WorkflowRun[];
  /** True if some window still had more than 1,000 runs after splitting down to a minute. */
  truncated: boolean;
  /** Number of API requests made. */
  requests: number;
}

const PAGE_SIZE = 100;
/** The runs endpoint returns at most this many results for one filtered query. */
const MAX_RESULTS = 1000;
const MIN_WINDOW_MS = 60_000;
const DAY_MS = 86_400_000;

function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Half-open UTC day windows [start, end) covering [since, until). */
export function dayWindows(since: Date, until: Date): [number, number][] {
  const windows: [number, number][] = [];
  let start = since.getTime();
  const end = until.getTime();
  while (start < end) {
    const nextDay = Math.floor(start / DAY_MS) * DAY_MS + DAY_MS;
    const stop = Math.min(nextDay, end);
    windows.push([start, stop]);
    start = stop;
  }
  return windows;
}

/** `created` filter for a half-open window. created_at has second precision. */
export function createdFilter(start: number, end: number): string {
  return `${iso(start)}..${iso(end - 1000)}`;
}

type ApiRun = {
  id: number;
  name?: string | null;
  workflow_id: number;
  path?: string;
  event: string;
  head_sha: string;
  head_branch: string | null;
  run_attempt?: number;
  status: string | null;
  conclusion: string | null;
  created_at: string;
  run_started_at?: string;
  updated_at: string;
  html_url: string;
};

function toRun(r: ApiRun): WorkflowRun {
  return {
    id: r.id,
    name: r.name ?? "",
    workflowId: r.workflow_id,
    path: r.path ?? "",
    event: r.event,
    headSha: r.head_sha,
    headBranch: r.head_branch,
    runAttempt: r.run_attempt ?? 1,
    status: r.status,
    conclusion: r.conclusion,
    createdAt: r.created_at,
    runStartedAt: r.run_started_at ?? null,
    updatedAt: r.updated_at,
    htmlUrl: r.html_url,
  };
}

/**
 * Lists every workflow run created in [since, until).
 *
 * The API stops paginating after 1,000 results per filtered query, so the
 * period is split into whole UTC days, and any window that still reports more
 * than 1,000 runs is halved until it fits. Runs outside [since, until) are
 * dropped afterwards.
 */
export async function fetchRuns(
  client: Client,
  repo: Repo,
  opts: FetchRunsOptions,
): Promise<FetchRunsResult> {
  const limit = createLimiter(opts.concurrency ?? 4);
  const byId = new Map<number, WorkflowRun>();
  // Whole UTC days are fetched and trimmed afterwards, so the same day always
  // gives the same request URLs and the disk cache can answer them.
  const sinceMs = opts.since.getTime();
  const untilMs = opts.until.getTime();
  const days = dayWindows(
    new Date(Math.floor(sinceMs / DAY_MS) * DAY_MS),
    new Date(Math.ceil(untilMs / DAY_MS) * DAY_MS),
  );
  const progress: Progress = { windowsDone: 0, windowsTotal: days.length, runs: 0 };
  let truncated = false;
  let requests = 0;

  const report = () => opts.onProgress?.({ ...progress, runs: byId.size });

  const page = (start: number, end: number, n: number) =>
    limit(async () => {
      requests++;
      const { data } = await client.request("GET /repos/{owner}/{repo}/actions/runs", {
        owner: repo.owner,
        repo: repo.repo,
        created: createdFilter(start, end),
        per_page: PAGE_SIZE,
        page: n,
      });
      const body = data as { total_count: number; workflow_runs: ApiRun[] };
      if (!Array.isArray(body.workflow_runs)) throw new Error("GitHub sent an unexpected answer for the list of runs.");
      return body;
    });

  const add = (runs: ApiRun[]) => {
    for (const r of runs) {
      const created = Date.parse(r.created_at);
      if (created >= sinceMs && created < untilMs) byId.set(r.id, toRun(r));
    }
  };

  async function fetchWindow(start: number, end: number): Promise<void> {
    const first = await page(start, end, 1);

    if (first.total_count > MAX_RESULTS) {
      if (end - start > MIN_WINDOW_MS) {
        const mid = start + Math.floor((end - start) / 2000) * 1000;
        progress.windowsTotal += 1; // one window becomes two
        await Promise.all([fetchWindow(start, mid), fetchWindow(mid, end)]);
        return;
      }
      truncated = true;
    }

    add(first.workflow_runs);
    const pages = Math.min(Math.ceil(first.total_count / PAGE_SIZE), MAX_RESULTS / PAGE_SIZE);
    const rest = await Promise.all(
      Array.from({ length: Math.max(0, pages - 1) }, (_, i) => page(start, end, i + 2)),
    );
    for (const p of rest) add(p.workflow_runs);

    progress.windowsDone += 1;
    report();
  }

  report();
  await Promise.all(days.map(([start, end]) => fetchWindow(start, end)));

  const runs = [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
  return { runs, truncated, requests };
}
