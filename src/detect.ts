import type { Client } from "./github.js";
import type { Job } from "./jobs.js";
import { createLimiter } from "./limit.js";
import type { Repo } from "./repo.js";
import type { WorkflowRun } from "./runs.js";

/**
 * A job that failed and then passed on the same commit.
 *
 * - "same-run" (rule A): the pass came in a later attempt of a run in which
 *   the job had failed.
 * - "cross-run" (rule B): the job failed only in earlier runs of the same
 *   workflow and event on the same commit, and passed in a later run.
 *
 * Both rules read the same ordered history of the job, so a failure that
 * matches both is counted once, as "same-run".
 *
 * Rule B only applies to events where the commit alone decides what runs
 * (CROSS_RUN_EVENTS). A pull_request run tests a merge with the base branch
 * and can depend on the PR title or labels, so a later run on the same head
 * commit may pass for a real reason (seen on denoland/deno: a PR title check
 * failed, the title was fixed, the next run passed).
 */
export interface Flake {
  rule: "same-run" | "cross-run";
  /** The run in which the job passed. */
  run: WorkflowRun;
  /** Full job name, matrix values included, e.g. "test (ubuntu-latest, 3.12)". */
  jobName: string;
  /** The failed attempts before the pass, oldest first, possibly from earlier runs. */
  failed: Job[];
  passed: Job;
  /** How many of the failed attempts were timeouts. */
  timeouts: number;
}

/** Kept for code that only looks at one run. */
export type SameRunFlake = Flake;

/** Events for which a failure and a later pass in another run on the same commit count (rule B). */
export const CROSS_RUN_EVENTS: ReadonlySet<string> = new Set(["push", "merge_group", "schedule"]);

/** GitHub's annotation on a job stopped by timeout-minutes. */
const TIMEOUT_MESSAGE = "exceeded the maximum execution time";

/**
 * Whether a job counts as a failure. A job stopped by timeout-minutes ends as
 * cancelled, so a cancelled job counts only if its annotation says it timed
 * out. Skipped jobs, startup failures and manual cancels don't count.
 */
function isBad(job: Job, timedOut: ReadonlySet<number>): boolean {
  if (job.conclusion === "failure" || job.conclusion === "timed_out") return true;
  return job.conclusion === "cancelled" && timedOut.has(job.id);
}

/**
 * The history of every job on one commit: runs are grouped by workflow,
 * event and commit and ordered by creation time, and each job name gets the
 * list of its attempts across those runs, oldest first. A push and a
 * pull_request on the same commit stay apart, and runs of events outside
 * CROSS_RUN_EVENTS each keep their own history.
 */
function histories(runs: WorkflowRun[], jobsByRun: ReadonlyMap<number, Job[]>): Job[][] {
  const order = new Map<number, number>();
  [...runs]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id)
    .forEach((r, i) => order.set(r.id, i));

  const groups = new Map<string, Job[]>();
  for (const run of runs) {
    // Runs of other events only ever form a history with themselves (rule A).
    const scope = CROSS_RUN_EVENTS.has(run.event)
      ? `${run.workflowId}\u0000${run.event}\u0000${run.headSha}`
      : `run\u0000${run.id}`;
    for (const job of jobsByRun.get(run.id) ?? []) {
      const key = `${scope}\u0000${job.name}`;
      const g = groups.get(key);
      if (g) g.push(job);
      else groups.set(key, [job]);
    }
  }
  const pos = (j: Job) => order.get(j.runId) ?? 0;
  for (const g of groups.values()) {
    g.sort((a, b) => pos(a) - pos(b) || a.runAttempt - b.runAttempt || a.id - b.id);
  }
  return [...groups.values()];
}

/** Whether `a` happened in an earlier attempt or an earlier run than `b`. */
function before(a: Job, b: Job): boolean {
  return a.runId !== b.runId || a.runAttempt < b.runAttempt;
}

/**
 * Rules A and B: a job that failed and later passed on the same commit,
 * either in a later attempt of the same run or in a later run of the same
 * workflow and event. Two failures before a pass make one flake. A job that
 * never passes is a real failure, not a flake.
 */
export function findFlakes(
  runs: WorkflowRun[],
  jobsByRun: ReadonlyMap<number, Job[]>,
  timedOut: ReadonlySet<number> = new Set(),
): Flake[] {
  const runById = new Map(runs.map((r) => [r.id, r]));
  const flakes: Flake[] = [];
  for (const seq of histories(runs, jobsByRun)) {
    let pending: Job[] = [];
    for (const job of seq) {
      if (isBad(job, timedOut)) {
        pending.push(job);
      } else if (job.conclusion === "success") {
        const failed = pending.filter((f) => before(f, job));
        if (failed.length > 0) {
          flakes.push({
            rule: failed.some((f) => f.runId === job.runId) ? "same-run" : "cross-run",
            run: runById.get(job.runId)!,
            jobName: job.name,
            failed,
            passed: job,
            timeouts: failed.filter((f) => f.conclusion !== "failure").length,
          });
        }
        pending = [];
      }
      // Anything else (manual cancel, skipped) neither fails nor passes.
    }
  }
  return flakes;
}

/** Rule A alone, for one run. */
export function findSameRunFlakes(run: WorkflowRun, jobs: Job[], timedOut: ReadonlySet<number> = new Set()): Flake[] {
  return findFlakes([run], new Map([[run.id, jobs.filter((j) => j.runId === run.id)]]), timedOut);
}

/**
 * Cancelled jobs that a later attempt or a later run of the same job on the
 * same commit passed. Only these could turn into flakes, so only their
 * annotations are worth fetching.
 */
export function cancelledBeforePass(runs: WorkflowRun[], jobsByRun: ReadonlyMap<number, Job[]>): Job[] {
  const out: Job[] = [];
  for (const seq of histories(runs, jobsByRun)) {
    seq.forEach((job, i) => {
      if (job.conclusion !== "cancelled") return;
      if (seq.slice(i + 1).some((later) => before(job, later) && later.conclusion === "success")) out.push(job);
    });
  }
  return out;
}

export interface TimeoutResult {
  timedOut: Set<number>;
  requests: number;
}

/** Reads the annotations of the given jobs and returns the ids of those stopped by timeout-minutes. */
export async function findTimeouts(
  client: Client,
  repo: Repo,
  jobs: Job[],
  concurrency = 4,
): Promise<TimeoutResult> {
  const limit = createLimiter(concurrency);
  const timedOut = new Set<number>();
  let requests = 0;
  await Promise.all(
    jobs.map((job) =>
      limit(async () => {
        requests++;
        try {
          const { data } = await client.request("GET /repos/{owner}/{repo}/check-runs/{check_run_id}/annotations", {
            owner: repo.owner,
            repo: repo.repo,
            check_run_id: job.id,
          });
          if (data.some((a) => (a.message ?? "").includes(TIMEOUT_MESSAGE))) timedOut.add(job.id);
        } catch (err) {
          // No annotations for this job: treat it as a plain cancel.
          if ((err as { status?: number }).status !== 404) throw err;
        }
      }),
    ),
  );
  return { timedOut, requests };
}
