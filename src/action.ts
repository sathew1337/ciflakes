import { appendFile, readFile } from "node:fs/promises";
import pkg from "../package.json" with { type: "json" };
import { analyzeRepo, UsageError } from "./analyze.js";
import { annotate, AnnotateError, type WorkflowRunEvent } from "./annotate.js";
import { stripHints } from "./cache.js";
import { describeError } from "./errors.js";
import { createClient, type Client } from "./github.js";
import { parseRepo, type Repo } from "./repo.js";
import { renderMarkdown } from "./report.js";

import { REPORT_MARKER } from "./markers.js";

export { REPORT_MARKER };
export const ISSUE_TITLE = "Flaky CI report";

export interface ActionDeps {
  env: Record<string, string | undefined>;
  /** Injected in tests. */
  fetch?: typeof globalThis.fetch;
  now?: () => Date;
  log?: (line: string) => void;
  appendFile?: (path: string, data: string) => Promise<void>;
  /** Reads the event payload at GITHUB_EVENT_PATH. */
  readFile?: (path: string) => Promise<string>;
  retryDelayMs?: number;
  /** Space out writes the way GitHub asks; tests turn this off. */
  spaceWrites?: boolean;
}

/** An input as the runner passes it: INPUT_ and the name in capitals, hyphens kept. */
export function getInput(env: ActionDeps["env"], name: string): string {
  return (env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`] ?? "").trim();
}

class InputError extends Error {}

function wholeNumber(value: string, name: string, min: number, max: number, fallback: number): number {
  if (value === "") return fallback;
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
    throw new InputError(`The ${name} input must be a whole number from ${min} to ${max}, not "${value}".`);
  }
  return Number(value);
}

/**
 * Runs the Action and returns the exit code. Mode "report" analyses the
 * repository and keeps one open issue with the label up to date: it edits
 * the issue an earlier run opened, or opens one when there is none. Mode
 * "annotate" comments on a pull request when a failed job has been flaky.
 */
export async function runAction(deps: ActionDeps): Promise<number> {
  const { env } = deps;
  const log = deps.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const append = deps.appendFile ?? ((path: string, data: string) => appendFile(path, data, "utf8"));
  const error = (message: string) => log(`::error::${message.replace(/\r?\n/g, "%0A")}`);

  try {
    const mode = getInput(env, "mode") || "report";
    if (mode !== "report" && mode !== "annotate") throw new InputError(`The mode input must be "report" or "annotate", not "${mode}".`);

    const token = getInput(env, "token") || env.GITHUB_TOKEN || "";
    if (!token) throw new InputError("No token. Pass one with the token input, or leave it out to use github.token.");
    const repo = parseRepo(env.GITHUB_REPOSITORY ?? "");
    if (!repo) throw new InputError("GITHUB_REPOSITORY is not set. Run this as a step of a GitHub Actions job.");
    const days = wholeNumber(getInput(env, "days"), "days", 1, 400, 30);
    const minReruns = wholeNumber(getInput(env, "min-reruns"), "min-reruns", 1, Number.MAX_SAFE_INTEGER, 1);
    const workflow = getInput(env, "workflow");
    const label = getInput(env, "label") || "ciflakes";

    const client = createClient({
      token,
      fetch: stripHints(deps.fetch ?? globalThis.fetch),
      warn: (m) => log(`::warning::${m}`),
      retryDelayMs: deps.retryDelayMs,
      spaceWrites: deps.spaceWrites,
    });

    if (mode === "annotate") {
      const read = deps.readFile ?? ((path: string) => readFile(path, "utf8"));
      const event = env.GITHUB_EVENT_PATH ? (JSON.parse(await read(env.GITHUB_EVENT_PATH)) as WorkflowRunEvent) : {};
      const result = await annotate({
        client,
        repo,
        days,
        label,
        eventName: env.GITHUB_EVENT_NAME,
        event,
        now: deps.now?.() ?? new Date(),
        log,
      });
      if (result.body && env.GITHUB_STEP_SUMMARY) await append(env.GITHUB_STEP_SUMMARY, result.body);
      if (env.GITHUB_OUTPUT) {
        await append(
          env.GITHUB_OUTPUT,
          `flaky-jobs=${result.flaky.map((f) => f.name).join(", ")}\ncomment-url=${result.comments[0]?.url ?? ""}\n`,
        );
      }
      return 0;
    }

    log(`Analysing ${repo.owner}/${repo.repo}, last ${days} days.`);
    const a = await analyzeRepo(client, repo, days, {
      until: deps.now?.() ?? new Date(),
      filter: workflow ? { workflows: [workflow] } : {},
    });
    log(`${a.runs.length} runs, ${a.metrics.totals.flakyFailures} flaky failures.`);

    const runUrl =
      env.GITHUB_SERVER_URL && env.GITHUB_RUN_ID
        ? `${env.GITHUB_SERVER_URL}/${repo.owner}/${repo.repo}/actions/runs/${env.GITHUB_RUN_ID}`
        : null;
    const date = (deps.now?.() ?? new Date()).toISOString().slice(0, 10);
    const body =
      renderMarkdown({
        repo: `${repo.owner}/${repo.repo}`,
        days,
        runs: a.runs.length,
        metrics: a.metrics,
        minReruns,
      }) +
      `\n---\n<sub>Updated by [ciflakes](https://github.com/sathew1337/ciflakes) ${pkg.version} on ${date}` +
      (runUrl ? ` in [this workflow run](${runUrl})` : "") +
      `. This issue is edited on every run; close it to start a new one next time.</sub>\n\n${REPORT_MARKER}\n`;

    if (env.GITHUB_STEP_SUMMARY) await append(env.GITHUB_STEP_SUMMARY, body);

    let issue: IssueRef;
    try {
      issue = await upsertIssue(client, repo, label, body);
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 403 || status === 404) {
        throw new InputError(
          `Could not write the report issue (${status}). Add "issues: write" to the job's permissions, and check that issues are turned on for the repository. The report is in the job summary.`,
        );
      }
      throw err;
    }
    log(`${issue.created ? "Opened" : "Updated"} issue #${issue.number}: ${issue.url}`);

    if (env.GITHUB_OUTPUT) {
      await append(
        env.GITHUB_OUTPUT,
        `issue-number=${issue.number}\nissue-url=${issue.url}\n` +
          `flaky-failures=${a.metrics.totals.flakyFailures}\n` +
          `wasted-seconds=${Math.round(a.metrics.totals.wastedMs / 1000)}\n`,
      );
    }
    if (a.result.truncated) log("::warning::Some minutes had more than 1,000 runs, so the list is incomplete.");
    return 0;
  } catch (err) {
    if (err instanceof InputError || err instanceof UsageError || err instanceof AnnotateError) {
      error(err.message);
    } else if ((err as { status?: number }).status === 403 || (err as { status?: number }).status === 404) {
      // describeError covers rate limits; other refusals here are missing permissions.
      const message = describeError(err, "GITHUB_TOKEN");
      error(
        message.includes("rate limit")
          ? message
          : `GitHub refused to list the workflow runs (${(err as { status?: number }).status}). Add "actions: read" to the job's permissions.`,
      );
    } else {
      error(describeError(err, "GITHUB_TOKEN"));
    }
    return 1;
  }
}

interface IssueRef {
  number: number;
  url: string;
  created: boolean;
}

/** Edits the open issue with the label that an earlier run wrote, or opens a new one. */
export async function upsertIssue(client: Client, repo: Repo, label: string, body: string): Promise<IssueRef> {
  const open = await client.paginate("GET /repos/{owner}/{repo}/issues", {
    owner: repo.owner,
    repo: repo.repo,
    labels: label,
    state: "open",
    per_page: 100,
  });
  const mine = open
    .filter((i) => !i.pull_request && (i.body ?? "").includes(REPORT_MARKER))
    .sort((x, y) => x.number - y.number)[0];
  if (mine) {
    const { data } = await client.request("PATCH /repos/{owner}/{repo}/issues/{issue_number}", {
      owner: repo.owner,
      repo: repo.repo,
      issue_number: mine.number,
      title: ISSUE_TITLE,
      body,
    });
    return { number: data.number, url: data.html_url, created: false };
  }

  try {
    await client.request("POST /repos/{owner}/{repo}/labels", {
      owner: repo.owner,
      repo: repo.repo,
      name: label,
      color: "d93f0b",
      description: "Flaky CI report by ciflakes",
    });
  } catch (err) {
    // 422: the label exists already.
    if ((err as { status?: number }).status !== 422) throw err;
  }
  const { data } = await client.request("POST /repos/{owner}/{repo}/issues", {
    owner: repo.owner,
    repo: repo.repo,
    title: ISSUE_TITLE,
    body,
    labels: [label],
  });
  return { number: data.number, url: data.html_url, created: true };
}
