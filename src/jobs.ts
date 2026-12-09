import { RUN_STATE_HEADER } from "./cache.js";
import { CROSS_RUN_EVENTS } from "./detect.js";
import type { Client } from "./github.js";
import { createLimiter } from "./limit.js";
import type { Repo } from "./repo.js";
import type { WorkflowRun } from "./runs.js";

export interface Job {
  id: number;
  runId: number;
  runAttempt: number;
  name: string;
  workflowName: string;
  headSha: string;
  status: string | null;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  htmlUrl: string | null;
}

/**
 * Pages of 50: for runs with hundreds of jobs GitHub answers 502 to page 2
 * and later when per_page is 100 (seen on denoland/deno, December 2026).
 */
export const JOBS_PER_PAGE = 50;

/** Run results that can be the failing half of a flaky pair. A timeout ends as cancelled. */
const BAD = new Set(["failure", "timed_out", "cancelled"]);

/**
 * Runs worth asking for jobs: every re-run run, and every run in a group of
 * one workflow, event and commit that has both a success and a bad result,
 * for the events where rule B applies.
 * Everything else cannot contain a flaky job, so its jobs are never fetched.
 */
export function selectRuns(runs: WorkflowRun[]): WorkflowRun[] {
  const groups = new Map<string, WorkflowRun[]>();
  for (const r of runs) {
    const key = `${r.workflowId}\u0000${r.event}\u0000${r.headSha}`;
    const g = groups.get(key);
    if (g) g.push(r);
    else groups.set(key, [r]);
  }
  const picked = new Set<WorkflowRun>();
  for (const r of runs) if (r.runAttempt > 1) picked.add(r);
  for (const g of groups.values()) {
    // Mixed results across runs matter only where rule B applies.
    if (g.length < 2 || !CROSS_RUN_EVENTS.has(g[0]!.event)) continue;
    const results = g.map((r) => r.conclusion);
    if (results.includes("success") && results.some((c) => c !== null && BAD.has(c))) {
      for (const r of g) picked.add(r);
    }
  }
  return runs.filter((r) => picked.has(r));
}

type ApiJob = {
  id: number;
  run_id: number;
  run_attempt?: number;
  name: string;
  workflow_name?: string | null;
  head_sha: string;
  status: string | null;
  conclusion: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  html_url?: string | null;
};

function toJob(j: ApiJob): Job {
  return {
    id: j.id,
    runId: j.run_id,
    runAttempt: j.run_attempt ?? 1,
    name: j.name,
    workflowName: j.workflow_name ?? "",
    headSha: j.head_sha,
    status: j.status,
    conclusion: j.conclusion,
    startedAt: j.started_at ?? null,
    completedAt: j.completed_at ?? null,
    htmlUrl: j.html_url ?? null,
  };
}

export interface FetchJobsOptions {
  concurrency?: number;
  onProgress?: (done: number, total: number) => void;
}

export interface FetchJobsResult {
  /** Jobs of every attempt, keyed by run id. */
  jobs: Map<number, Job[]>;
  requests: number;
}

/**
 * Lists the jobs of every attempt (filter=all) of the given runs. Pages are
 * counted from total_count rather than followed through Link headers, which
 * point to /repositories/<id>/ URLs that the cache does not store.
 */
export async function fetchJobs(
  client: Client,
  repo: Repo,
  runs: WorkflowRun[],
  opts: FetchJobsOptions = {},
): Promise<FetchJobsResult> {
  const limit = createLimiter(opts.concurrency ?? 4);
  const jobs = new Map<number, Job[]>();
  let requests = 0;
  let done = 0;

  const page = (run: WorkflowRun, n: number) =>
    limit(async () => {
      requests++;
      const { data } = await client.request("GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs", {
        owner: repo.owner,
        repo: repo.repo,
        run_id: run.id,
        filter: "all",
        per_page: JOBS_PER_PAGE,
        page: n,
        headers: { [RUN_STATE_HEADER]: `${run.runAttempt}:${run.updatedAt}:${run.status}` },
      });
      const body = data as unknown as { total_count: number; jobs: ApiJob[] };
      if (!Array.isArray(body.jobs)) throw new Error(`GitHub sent an unexpected answer for the jobs of run ${run.id}.`);
      return body;
    });

  opts.onProgress?.(0, runs.length);
  await Promise.all(
    runs.map(async (run) => {
      const first = await page(run, 1);
      const pages = Math.ceil(first.total_count / JOBS_PER_PAGE);
      const rest = await Promise.all(Array.from({ length: Math.max(0, pages - 1) }, (_, i) => page(run, i + 2)));
      const all = [first, ...rest].flatMap((p) => p.jobs).map(toJob);
      all.sort((a, b) => a.runAttempt - b.runAttempt || a.id - b.id);
      jobs.set(run.id, all);
      opts.onProgress?.(++done, runs.length);
    }),
  );
  return { jobs, requests };
}
