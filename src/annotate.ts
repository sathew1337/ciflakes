import { analyzeRepo } from "./analyze.js";
import { annotateMarker, REPORT_MARKER } from "./markers.js";
import type { Client } from "./github.js";
import type { JobMetrics } from "./metrics.js";
import type { Repo } from "./repo.js";

/** A problem with the event or a permission, explained to the person who set up the workflow. */
export class AnnotateError extends Error {}

export { annotateMarker };

/** The part of the workflow_run event that is used here. */
export interface WorkflowRunEvent {
  workflow_run?: {
    id: number;
    run_attempt: number;
    conclusion: string | null;
    head_sha: string;
    workflow_id: number;
    path: string;
    name: string;
    html_url: string;
    pull_requests?: { number: number }[];
  };
}

export interface AnnotateContext {
  client: Client;
  repo: Repo;
  days: number;
  /** Label of the report issue, for the link to it. */
  label: string;
  eventName: string | undefined;
  event: WorkflowRunEvent;
  now: Date;
  log: (line: string) => void;
}

export interface AnnotateResult {
  /** Jobs that failed in the run and have flaky failures in the period. */
  flaky: { name: string; metrics: JobMetrics }[];
  comments: { pr: number; url: string; created: boolean }[];
  body: string | null;
}

const times = (n: number) => (n === 1 ? "once" : n === 2 ? "twice" : `${n} times`);

/**
 * On a failed workflow run of a pull request, looks up whether the failed
 * jobs were flaky in the period. If any were, it writes one comment on the
 * pull request, or edits the one an earlier run wrote. If none were, it
 * writes nothing.
 */
export async function annotate(ctx: AnnotateContext): Promise<AnnotateResult> {
  const { client, repo, log } = ctx;
  const none: AnnotateResult = { flaky: [], comments: [], body: null };
  if (ctx.eventName !== "workflow_run") {
    throw new AnnotateError(
      `The annotate mode runs on workflow_run events, not ${ctx.eventName ?? "this event"}. See the README for the workflow to use.`,
    );
  }
  const run = ctx.event.workflow_run;
  if (!run) throw new AnnotateError("The event has no workflow_run.");
  if (run.conclusion !== "failure") {
    log(`${run.name} ended with ${run.conclusion ?? "no conclusion"}, so there is nothing to check.`);
    return none;
  }

  const prs = await pullRequestsFor(client, repo, run);
  if (prs.length === 0) {
    log(`${run.name} did not run for an open pull request, so there is nowhere to comment.`);
    return none;
  }

  const jobs = await client.paginate("GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}/jobs", {
    owner: repo.owner,
    repo: repo.repo,
    run_id: run.id,
    attempt_number: run.run_attempt,
    per_page: 100,
  });
  const failed = [...new Set(jobs.filter((j) => j.conclusion === "failure").map((j) => j.name))];
  if (failed.length === 0) {
    log("No job failed in this attempt.");
    return none;
  }
  log(`Failed: ${failed.join(", ")}. Looking at the last ${ctx.days} days of ${run.name}.`);

  const a = await analyzeRepo(client, repo, ctx.days, {
    until: ctx.now,
    filter: { workflows: [run.path] },
    checkWorkflow: false,
  });
  // Summary jobs and pull request checks are left out of metrics.jobs, so they never count.
  const flaky = failed
    .map((name) => ({ name, metrics: a.metrics.jobs.find((m) => m.workflowId === run.workflow_id && m.job === name) }))
    .filter((f): f is { name: string; metrics: JobMetrics } => !!f.metrics && f.metrics.flakyFailures > 0);
  if (flaky.length === 0) {
    log("None of the failed jobs failed and then passed in that time, so this looks like a real failure. No comment.");
    return none;
  }

  const report = await reportIssueUrl(client, repo, ctx.label);
  const body = commentBody(run, flaky, ctx.days, report);
  const comments = [];
  for (const pr of prs) {
    try {
      comments.push({ pr, ...(await upsertComment(client, repo, pr, annotateMarker(run.workflow_id), body)) });
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 403 || status === 404) {
        throw new AnnotateError(
          `Could not comment on pull request #${pr} (${status}). Add "pull-requests: write" to the job's permissions.`,
        );
      }
      throw err;
    }
  }
  for (const c of comments) log(`${c.created ? "Commented on" : "Updated the comment on"} #${c.pr}: ${c.url}`);
  return { flaky, comments, body };
}

export function commentBody(
  run: NonNullable<WorkflowRunEvent["workflow_run"]>,
  flaky: { name: string; metrics: JobMetrics }[],
  days: number,
  reportUrl: string | null,
): string {
  const lines = flaky.map(({ name, metrics: m }) => {
    const latest = m.lastFailureUrl ? ` [Latest flaky failure](${m.lastFailureUrl}).` : "";
    return (
      `\`${name}\` failed here. It failed and then passed on the same commit ${times(m.flakyFailures)} ` +
      `in ${days === 1 ? "the last day" : `the last ${days} days`}, so this may not be caused by your change.${latest}`
    );
  });
  const footer =
    `<sub>ciflakes on [${run.name}, attempt ${run.run_attempt}](${run.html_url}).` +
    (reportUrl ? ` [Flaky CI report](${reportUrl}).` : "") +
    ` This comment is edited when the workflow fails again.</sub>`;
  return `${lines.join("\n\n")}\n\n${footer}\n\n${annotateMarker(run.workflow_id)}\n`;
}

/**
 * The pull requests of the run. GitHub lists them in the event only for
 * branches of this repository, so runs from forks are matched by head commit.
 */
async function pullRequestsFor(
  client: Client,
  repo: Repo,
  run: NonNullable<WorkflowRunEvent["workflow_run"]>,
): Promise<number[]> {
  if (run.pull_requests && run.pull_requests.length > 0) return run.pull_requests.map((p) => p.number);
  const open = await client.paginate("GET /repos/{owner}/{repo}/pulls", {
    owner: repo.owner,
    repo: repo.repo,
    state: "open",
    per_page: 100,
  });
  return open.filter((p) => p.head.sha === run.head_sha).map((p) => p.number);
}

/** The open report issue, if the report mode wrote one and the token may read issues. */
async function reportIssueUrl(client: Client, repo: Repo, label: string): Promise<string | null> {
  try {
    const { data } = await client.request("GET /repos/{owner}/{repo}/issues", {
      owner: repo.owner,
      repo: repo.repo,
      labels: label,
      state: "open",
      per_page: 100,
    });
    const issue = data.find((i) => !i.pull_request && (i.body ?? "").includes(REPORT_MARKER));
    return issue?.html_url ?? null;
  } catch {
    return null;
  }
}

async function upsertComment(
  client: Client,
  repo: Repo,
  pr: number,
  marker: string,
  body: string,
): Promise<{ url: string; created: boolean }> {
  const comments = await client.paginate("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", {
    owner: repo.owner,
    repo: repo.repo,
    issue_number: pr,
    per_page: 100,
  });
  const mine = comments.find((c) => (c.body ?? "").includes(marker));
  if (mine) {
    const { data } = await client.request("PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}", {
      owner: repo.owner,
      repo: repo.repo,
      comment_id: mine.id,
      body,
    });
    return { url: data.html_url, created: false };
  }
  const { data } = await client.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
    owner: repo.owner,
    repo: repo.repo,
    issue_number: pr,
    body,
  });
  return { url: data.html_url, created: true };
}
