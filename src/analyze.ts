import { cancelledBeforePass, findFlakes, findTimeouts } from "./detect.js";
import { filterRuns, listWorkflows, matchesWorkflow, type RunFilter } from "./filter.js";
import type { Client } from "./github.js";
import { fetchJobs, selectRuns } from "./jobs.js";
import { computeMetrics } from "./metrics.js";
import { formatCount } from "./report.js";
import type { Repo } from "./repo.js";
import { fetchRuns } from "./runs.js";

/** A mistake in the arguments that only shows once the runs are known. */
export class UsageError extends Error {}

export interface AnalyzeOptions {
  filter?: RunFilter;
  /** End of the period. */
  until: Date;
  /** Fail when a workflow filter matches no run. Off for the previous period, where a new workflow had no runs yet. */
  checkWorkflow?: boolean;
  /** Called with a short status line while fetching, and with "" when done. */
  progress?: (text: string) => void;
}

/** Fetches runs, jobs and annotations for the period and works out the flakes and metrics. */
export async function analyzeRepo(
  client: Client,
  repo: Repo,
  days: number,
  { filter = {}, until, checkWorkflow = true, progress }: AnalyzeOptions,
) {
  const since = new Date(until.getTime() - days * 86_400_000);
  const result = await fetchRuns(client, repo, {
    since,
    until,
    onProgress: progress && ((p) => progress(`Fetching runs: ${p.windowsDone}/${p.windowsTotal} periods, ${formatCount(p.runs)} runs`)),
  });
  progress?.("");
  const runs = filterRuns(result.runs, filter);
  const workflows = filter.workflows ?? [];
  if (
    checkWorkflow &&
    workflows.length > 0 &&
    result.runs.length > 0 &&
    !result.runs.some((r) => workflows.some((w) => matchesWorkflow(r, w)))
  ) {
    throw new UsageError(
      `No runs of ${workflows.join(", ")} in this period. Workflows with runs: ${listWorkflows(result.runs)}.`,
    );
  }
  const selected = selectRuns(runs);
  const jobs = await fetchJobs(client, repo, selected, {
    onProgress: progress && ((done, total) => progress(`Fetching jobs: ${done}/${total} runs`)),
  });
  progress?.("Checking timeouts");
  const timeouts = await findTimeouts(client, repo, cancelledBeforePass(selected, jobs.jobs));
  progress?.("");
  const flakes = findFlakes(selected, jobs.jobs, timeouts.timedOut);
  const metrics = computeMetrics(runs, jobs.jobs, flakes);
  return { since, until, result, runs, selected, jobs, timeouts, flakes, metrics };
}

export type Analysis = Awaited<ReturnType<typeof analyzeRepo>>;
