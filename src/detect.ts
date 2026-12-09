import type { Client } from "./github.js";
import type { Job } from "./jobs.js";
import { createLimiter } from "./limit.js";
import type { Repo } from "./repo.js";
import type { WorkflowRun } from "./runs.js";

/** A job that failed in one attempt of a run and passed in a later attempt of the same run. */
export interface SameRunFlake {
  rule: "same-run";
  run: WorkflowRun;
  /** Full job name, matrix values included, e.g. "test (ubuntu-latest, 3.12)". */
  jobName: string;
  /** The failed attempts before the pass, oldest first. */
  failed: Job[];
  passed: Job;
  /** How many of the failed attempts were timeouts. */
  timeouts: number;
}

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

/** Jobs grouped by run and full name, each group sorted by attempt. */
function byName(jobs: Job[]): Map<string, Job[]> {
  const groups = new Map<string, Job[]>();
  for (const j of jobs) {
    const key = `${j.runId}\u0000${j.name}`;
    const g = groups.get(key);
    if (g) g.push(j);
    else groups.set(key, [j]);
  }
  for (const g of groups.values()) g.sort((a, b) => a.runAttempt - b.runAttempt || a.id - b.id);
  return groups;
}

/**
 * Rule A: within one run, a job that failed in attempt k and passed in a
 * later attempt. Two failures and then a pass give one flake with two failed
 * attempts. A job that never passes is a real failure, not a flake.
 */
export function findSameRunFlakes(
  run: WorkflowRun,
  jobs: Job[],
  timedOut: ReadonlySet<number> = new Set(),
): SameRunFlake[] {
  const flakes: SameRunFlake[] = [];
  for (const seq of byName(jobs).values()) {
    const name = seq[0]!.name;
    let pending: Job[] = [];
    for (const job of seq) {
      if (isBad(job, timedOut)) {
        pending.push(job);
      } else if (job.conclusion === "success") {
        const failed = pending.filter((f) => f.runAttempt < job.runAttempt);
        if (failed.length > 0) {
          flakes.push({
            rule: "same-run",
            run,
            jobName: name,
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

/**
 * Cancelled jobs that a later attempt of the same job in the same run
 * passed. Only these could turn into flakes, so only their annotations are
 * worth fetching. Takes jobs of any number of runs.
 */
export function cancelledBeforePass(jobs: Job[]): Job[] {
  const out: Job[] = [];
  for (const seq of byName(jobs).values()) {
    seq.forEach((job, i) => {
      if (job.conclusion !== "cancelled") return;
      if (seq.slice(i + 1).some((later) => later.runAttempt > job.runAttempt && later.conclusion === "success")) {
        out.push(job);
      }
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
