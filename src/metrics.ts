import type { Flake } from "./detect.js";
import type { Job } from "./jobs.js";
import type { WorkflowRun } from "./runs.js";

/** Numbers for one job (workflow and full job name) that had at least one flake. */
export interface JobMetrics {
  workflowId: number;
  workflow: string;
  job: string;
  /**
   * How many times the job ran. Jobs are only fetched for selected runs, so
   * every other completed run of the workflow counts as one execution. That
   * overcounts jobs that some runs skip, so the flake rate is a lower bound.
   */
  executions: number;
  /** Failures followed by a pass on the same commit. */
  flakes: number;
  /** Failed attempts in those flakes. Two failures before a pass count as two. Each one was retried. */
  flakyFailures: number;
  /** flakyFailures / executions. */
  rate: number;
  timeouts: number;
  /** Total duration of the failed attempts that later passed. */
  wastedMs: number;
  /** Link to the most recent failed attempt. */
  lastFailureUrl: string | null;
  lastFailureAt: string | null;
}

export interface Totals {
  flakes: number;
  flakyFailures: number;
  /** Re-runs and later runs that the flakes caused: one re-run that fixed three jobs counts once. */
  retries: number;
  wastedMs: number;
  /** Median time from the end of a failed attempt to the start of the next attempt of the job. */
  medianRetryDelayMs: number | null;
}

export interface Metrics {
  /** Sorted by wasted time, most first. */
  jobs: JobMetrics[];
  /**
   * Jobs whose every flaky failure came right after another job of the same
   * run attempt failed or was cancelled (see followsOtherFailure), such as
   * an "all checks passed" job that needs the others.
   * They only repeat other failures, so they are left out of `jobs` and
   * `totals`.
   */
  aggregates: JobMetrics[];
  /**
   * Pull request checks of the title, labels or commit message convention.
   * A re-run reads the PR as it is now, so it passes once someone fixes the
   * title even though the code didn't change. Left out like `aggregates`.
   */
  prChecks: JobMetrics[];
  totals: Totals;
}

const ms = (iso: string | null): number | null => (iso ? Date.parse(iso) : null);

function duration(job: Job): number {
  const start = ms(job.startedAt);
  const end = ms(job.completedAt);
  return start !== null && end !== null && end > start ? end - start : 0;
}

/**
 * Jobs that really ran. A re-run of failed jobs copies the jobs that passed
 * into the new attempt with a new id but the same start and end time.
 */
export function executions(jobs: Job[]): Job[] {
  const seen = new Set<string>();
  const out: Job[] = [];
  for (const j of [...jobs].sort((a, b) => a.runAttempt - b.runAttempt || a.id - b.id)) {
    if (j.conclusion === "skipped" || j.startedAt === null) continue;
    const key = `${j.runId}\u0000${j.name}\u0000${j.startedAt}\u0000${j.completedAt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(j);
  }
  return out;
}

const BAD = new Set(["failure", "timed_out", "cancelled"]);

/** A summary job only checks the results of others, so its failures are short. */
const SUMMARY_MAX_MS = 60_000;

/**
 * Whether a failed attempt looks like a job that sums up the others: another
 * job of the same run attempt had already failed or been cancelled when it
 * started, and either every other job had finished by then or the attempt
 * itself took under a minute. A summary job may not wait for jobs it doesn't
 * check (benchmarks, for example), and jobs that just wait for their own
 * build (`needs`) start while others still run and then work for minutes.
 */
function followsOtherFailure(failed: Job, attemptJobs: Job[]): boolean {
  const start = ms(failed.startedAt);
  if (start === null) return false;
  const others = attemptJobs.filter((j) => j.id !== failed.id && j.name !== failed.name && j.conclusion !== "skipped");
  const finishedBefore = (j: Job) => {
    const end = ms(j.completedAt);
    return end !== null && end <= start;
  };
  if (!others.some((j) => BAD.has(j.conclusion ?? "") && finishedBefore(j))) return false;
  return others.every(finishedBefore) || duration(failed) < SUMMARY_MAX_MS;
}

const PR_EVENTS = new Set(["pull_request", "pull_request_target"]);
/** Names of jobs and workflows that check PR metadata rather than code. */
const PR_CHECK_NAME = /\b(titles?|labels?|labell?ing|semantic|conventional)\b/i;

/** Whether all of a job's flakes are in PR runs of a job that checks the PR title or labels. */
function isPrCheck(workflow: string, job: string, flakes: Flake[]): boolean {
  return PR_CHECK_NAME.test(`${workflow} / ${job}`) && flakes.every((f) => PR_EVENTS.has(f.run.event));
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : Math.round((s[mid - 1]! + s[mid]!) / 2);
}

/**
 * Per-job and overall numbers for the flakes found in a period.
 *
 * @param runs every run in the period (completed or not); unselected
 *   completed runs count as one execution of each job of their workflow
 * @param jobsByRun jobs of the selected runs
 */
export function computeMetrics(
  runs: WorkflowRun[],
  jobsByRun: ReadonlyMap<number, Job[]>,
  flakes: Flake[],
): Metrics {
  const runById = new Map(runs.map((r) => [r.id, r]));
  const keyOf = (workflowId: number, job: string) => `${workflowId}\u0000${job}`;

  // Executions: real jobs in fetched runs, plus one per other completed run.
  const fetched = new Map<string, number>();
  const fetchedRuns = new Map<number, number>();
  for (const [runId, jobs] of jobsByRun) {
    const run = runById.get(runId);
    if (!run) continue;
    fetchedRuns.set(run.workflowId, (fetchedRuns.get(run.workflowId) ?? 0) + 1);
    for (const j of executions(jobs)) {
      const k = keyOf(run.workflowId, j.name);
      fetched.set(k, (fetched.get(k) ?? 0) + 1);
    }
  }
  const completedRuns = new Map<number, number>();
  for (const r of runs) {
    if (r.status === "completed") completedRuns.set(r.workflowId, (completedRuns.get(r.workflowId) ?? 0) + 1);
  }

  // Jobs of each run attempt, to tell a job that sums up others.
  const attemptJobs = new Map<string, Job[]>();
  for (const jobs of jobsByRun.values()) {
    for (const j of jobs) {
      const k = `${j.runId}\u0000${j.runAttempt}`;
      const list = attemptJobs.get(k);
      if (list) list.push(j);
      else attemptJobs.set(k, [j]);
    }
  }

  const byJob = new Map<string, { metrics: JobMetrics; secondary: number; flakes: Flake[] }>();
  for (const f of flakes) {
    const k = keyOf(f.run.workflowId, f.jobName);
    let entry = byJob.get(k);
    if (!entry) {
      const others = Math.max(0, (completedRuns.get(f.run.workflowId) ?? 0) - (fetchedRuns.get(f.run.workflowId) ?? 0));
      entry = {
        metrics: {
          workflowId: f.run.workflowId,
          workflow: f.run.name,
          job: f.jobName,
          executions: (fetched.get(k) ?? 0) + others,
          flakes: 0,
          flakyFailures: 0,
          rate: 0,
          timeouts: 0,
          wastedMs: 0,
          lastFailureUrl: null,
          lastFailureAt: null,
        },
        secondary: 0,
        flakes: [],
      };
      byJob.set(k, entry);
    }
    const m = entry.metrics;
    entry.flakes.push(f);
    m.flakes += 1;
    m.flakyFailures += f.failed.length;
    m.timeouts += f.timeouts;
    for (const failed of f.failed) {
      m.wastedMs += duration(failed);
      const at = failed.completedAt ?? failed.startedAt;
      if (at && (m.lastFailureAt === null || at > m.lastFailureAt)) {
        m.lastFailureAt = at;
        m.lastFailureUrl = failed.htmlUrl;
      }
      if (followsOtherFailure(failed, attemptJobs.get(`${failed.runId}\u0000${failed.runAttempt}`) ?? [])) {
        entry.secondary += 1;
      }
    }
  }

  const jobs: JobMetrics[] = [];
  const aggregates: JobMetrics[] = [];
  const prChecks: JobMetrics[] = [];
  const counted: Flake[] = [];
  for (const { metrics, secondary, flakes: own } of byJob.values()) {
    metrics.rate = metrics.executions > 0 ? metrics.flakyFailures / metrics.executions : 0;
    if (secondary === metrics.flakyFailures) {
      aggregates.push(metrics);
    } else if (isPrCheck(metrics.workflow, metrics.job, own)) {
      prChecks.push(metrics);
    } else {
      jobs.push(metrics);
      counted.push(...own);
    }
  }
  const order = (a: JobMetrics, b: JobMetrics) =>
    b.wastedMs - a.wastedMs || b.flakyFailures - a.flakyFailures || a.workflow.localeCompare(b.workflow) || a.job.localeCompare(b.job);
  jobs.sort(order);
  aggregates.sort(order);
  prChecks.sort(order);

  // Each retry is the attempt (or later run) that passed after a failure.
  const retries = new Set<string>();
  const delays: number[] = [];
  for (const f of counted) {
    const seq = [...f.failed, f.passed];
    for (let i = 0; i < f.failed.length; i++) {
      const next = seq[i + 1]!;
      retries.add(`${next.runId}\u0000${next.runAttempt}`);
      const end = ms(seq[i]!.completedAt);
      const start = ms(next.startedAt);
      if (end !== null && start !== null && start >= end) delays.push(start - end);
    }
  }

  return {
    jobs,
    aggregates,
    prChecks,
    totals: {
      flakes: counted.length,
      flakyFailures: jobs.reduce((n, j) => n + j.flakyFailures, 0),
      retries: retries.size,
      wastedMs: jobs.reduce((n, j) => n + j.wastedMs, 0),
      medianRetryDelayMs: median(delays),
    },
  };
}
