import type { Job } from "./jobs.js";
import { executions } from "./metrics.js";
import type { WorkflowRun } from "./runs.js";

/** A run whose jobs were all skipped (GitHub gives the run the conclusion "skipped") ran nothing. */
const ranNothing = (r: WorkflowRun) => r.conclusion === "skipped";

/**
 * Completed runs of workflows that have no run with fetched jobs: one per
 * workflow, the most recent that ran something, to learn how many jobs a run
 * of it has.
 */
export function sampleRuns(runs: WorkflowRun[], jobsByRun: ReadonlyMap<number, Job[]>): WorkflowRun[] {
  const covered = new Set(runs.filter((r) => jobsByRun.has(r.id)).map((r) => r.workflowId));
  const latest = new Map<number, WorkflowRun>();
  for (const r of runs) {
    if (r.status !== "completed" || ranNothing(r) || covered.has(r.workflowId)) continue;
    const seen = latest.get(r.workflowId);
    if (!seen || r.createdAt > seen.createdAt) latest.set(r.workflowId, r);
  }
  return [...latest.values()];
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/**
 * All job executions in the period, for the share of flaky failures. Jobs
 * of fetched runs are counted one by one. Every other completed run counts
 * as a typical run of its workflow: the median number of jobs that ran in
 * the first attempt of its fetched runs, or of its sample run. Runs whose
 * jobs were all skipped count as none.
 *
 * @param jobsByRun jobs of the selected runs
 * @param samples jobs of the runs from sampleRuns
 */
export function totalExecutions(
  runs: WorkflowRun[],
  jobsByRun: ReadonlyMap<number, Job[]>,
  samples: ReadonlyMap<number, Job[]>,
): number {
  const byWorkflow = new Map<number, { completed: number; fetched: number; counted: number; perRun: number[] }>();
  const entry = (id: number) => {
    let e = byWorkflow.get(id);
    if (!e) byWorkflow.set(id, (e = { completed: 0, fetched: 0, counted: 0, perRun: [] }));
    return e;
  };
  for (const r of runs) {
    if (r.status !== "completed" || ranNothing(r)) continue;
    const e = entry(r.workflowId);
    e.completed++;
    const jobs = jobsByRun.get(r.id);
    if (jobs) {
      const ran = executions(jobs);
      e.fetched++;
      e.counted += ran.length;
      e.perRun.push(ran.filter((j) => j.runAttempt === 1).length);
    }
    const sample = samples.get(r.id);
    // Jobs are fetched for all attempts, and the first attempt always runs every job.
    if (sample) e.perRun.push(executions(sample).filter((j) => j.runAttempt === 1).length);
  }
  let total = 0;
  for (const e of byWorkflow.values()) {
    const typical = e.perRun.length > 0 ? median(e.perRun) : 0;
    total += e.counted + (e.completed - e.fetched) * typical;
  }
  return Math.round(total);
}
