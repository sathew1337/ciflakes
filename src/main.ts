import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { badgeColor, renderBadge } from "./badge.js";
import { sampleRuns, totalExecutions } from "./executions.js";
import pkg from "../package.json" with { type: "json" };
import { cacheDir, createCachedFetch, stripHints, type CacheStats } from "./cache.js";
import { describeError } from "./errors.js";
import { createClient, getRateLimit } from "./github.js";
import { formatRepo, parseRepo } from "./repo.js";
import { cancelledBeforePass, findFlakes, findTimeouts } from "./detect.js";
import { fetchJobs, selectRuns } from "./jobs.js";
import { computeMetrics, type JobMetrics } from "./metrics.js";
import { filterRuns, listWorkflows, matchesWorkflow, type RunFilter } from "./filter.js";
import { formatCount, formatRate, renderJson, renderMarkdown, renderReport, type PreviousPeriod } from "./report.js";
import { fetchRuns } from "./runs.js";
import { resolveToken, type ResolvedToken } from "./token.js";

export interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: Record<string, string | undefined>;
  /** Injected in tests. */
  fetch?: typeof globalThis.fetch;
  /** Injected in tests. */
  ghToken?: () => string | undefined;
  now?: () => Date;
  /** Injected in tests to skip retry waits. */
  retryDelayMs?: number;
  /** Progress is drawn only when stderr is a terminal. */
  isTTY?: boolean;
  /** Injected in tests. */
  homedir?: () => string;
  /** Whether stdout is a terminal; colors are used only then. */
  stdoutIsTTY?: boolean;
  /** Terminal width, when stdout is a terminal. */
  columns?: number;
  /** Injected in tests. */
  writeFile?: (path: string, data: string) => Promise<void>;
}

export const HELP = `ciflakes ${pkg.version}

Find GitHub Actions jobs that fail and then pass on the same commit, and how
much runner time they cost.

Usage
  ciflakes <owner/repo> [options]

The repository can also be a GitHub URL, such as https://github.com/owner/repo.

Options
  --days <n>          How many days back to look, 1 to 400 (default: 30)
  --workflow <file>   Only this workflow: file name (ci.yml), path or name.
                      Repeat to include more than one
  --branch <name>     Only runs on this branch. Repeat to include more than one
  --min-reruns <n>    Hide jobs re-run fewer times than this (default: 1)
  --json              Print JSON instead of the table
  --markdown          Print a Markdown summary and table
  --badge <file>      Also write an SVG badge with the share of job executions
                      that were flaky failures: green below 1%, yellow up to
                      5%, red above
  --trend             Compare wasted time with the previous period of the
                      same length, fetching it if the cache doesn't have it.
                      Without this flag the comparison is shown only when the
                      cache already has the whole previous period
  --token <token>     GitHub token (default: GITHUB_TOKEN, GH_TOKEN or
                      \`gh auth token\`)
  --no-cache          Ignore and don't write the local cache
  --verbose           Print request counts and cache hits to stderr
  -h, --help          Show this help
  -v, --version       Show the version

A job is flaky when it fails and then passes on the same commit: in a re-run
of the same workflow run, or, for push, merge_group and schedule events, in a
later run of the same workflow.

Examples
  ciflakes my-org/my-repo
  ciflakes my-org/my-repo --workflow ci.yml --days 14
  ciflakes my-org/my-repo --branch main --min-reruns 3
  ciflakes my-org/my-repo --days 7 --trend
  ciflakes my-org/my-repo --json > flaky.json
  ciflakes my-org/my-repo --badge flaky.svg

Environment
  GITHUB_TOKEN, GH_TOKEN  GitHub token
  CIFLAKES_CACHE_DIR      Cache location (default: ~/.cache/ciflakes)
  NO_COLOR, FORCE_COLOR   Turn colors off or on
`;

const NO_TOKEN_WARNING =
  "No GitHub token found, so GitHub allows only 60 requests per hour. Set GITHUB_TOKEN or log in with `gh auth login`.\n";

export async function run(argv: string[], io: Io): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
        token: { type: "string" },
        days: { type: "string" },
        "no-cache": { type: "boolean" },
        verbose: { type: "boolean" },
        workflow: { type: "string", multiple: true },
        branch: { type: "string", multiple: true },
        "min-reruns": { type: "string" },
        json: { type: "boolean" },
        markdown: { type: "boolean" },
        trend: { type: "boolean" },
        badge: { type: "string" },
      },
    });
  } catch (err) {
    io.stderr(`${(err as Error).message}\nRun "ciflakes --help" for usage.\n`);
    return 2;
  }

  const { values, positionals } = parsed;

  if (values.version) {
    io.stdout(`${pkg.version}\n`);
    return 0;
  }

  if (values.help || positionals.length === 0) {
    io.stdout(HELP);
    return 0;
  }

  const days = parseDays(values.days);
  if (days === undefined) {
    io.stderr(`--days must be a whole number from 1 to ${MAX_DAYS}.\n`);
    return 2;
  }

  const minReruns = parseMinReruns(values["min-reruns"]);
  if (minReruns === undefined) {
    io.stderr("--min-reruns must be a whole number of at least 1.\n");
    return 2;
  }
  if (values.json && values.markdown) {
    io.stderr("Use either --json or --markdown, not both.\n");
    return 2;
  }
  if (values.badge !== undefined && values.badge.trim() === "") {
    io.stderr("--badge needs a file name.\n");
    return 2;
  }
  for (const [flag, list] of [["--workflow", values.workflow], ["--branch", values.branch]] as const) {
    if (list?.some((v) => v.trim() === "")) {
      io.stderr(`${flag} needs a value.\n`);
      return 2;
    }
  }

  const token = resolveToken({ flag: values.token, env: io.env, ghToken: io.ghToken });
  if (token.source === "none") io.stderr(NO_TOKEN_WARNING);

  // Hidden helper for checking the token and the remaining rate limit.
  if (positionals[0] === "debug" && positionals[1] === "rate") {
    return debugRate(token, { cache: false, verbose: false }, io);
  }

  // Hidden helper for checking run counts against the Actions tab.
  if (positionals[0] === "debug" && positionals[1] === "runs") {
    const repo = parseRepo(positionals[2] ?? "");
    if (!repo) {
      io.stderr("Usage: ciflakes debug runs <owner/repo> [--days <n>]\n");
      return 2;
    }
    return debugRuns(repo, days, token, { cache: !values["no-cache"], verbose: !!values.verbose }, io);
  }

  if (positionals.length > 1) {
    io.stderr(`Expected one repository, got ${positionals.length}.\nRun "ciflakes --help" for usage.\n`);
    return 2;
  }
  const repo = parseRepo(positionals[0]!);
  if (!repo) {
    io.stderr(`"${positionals[0]}" is not a repository. Use owner/repo or a GitHub URL.\n`);
    return 2;
  }
  return report(
    repo,
    {
      days,
      filter: { workflows: values.workflow, branches: values.branch },
      minReruns,
      format: values.json ? "json" : values.markdown ? "markdown" : "table",
      trend: !!values.trend,
      badge: values.badge,
    },
    token,
    { cache: !values["no-cache"], verbose: !!values.verbose },
    io,
  );
}

function parseMinReruns(value: string | undefined): number | undefined {
  if (value === undefined) return 1;
  if (!/^\d+$/.test(value)) return undefined;
  const n = Number(value);
  return n >= 1 ? n : undefined;
}

/**
 * Colors follow https://no-color.org and FORCE_COLOR, and are otherwise on
 * only when stdout is a terminal, so `ciflakes x | cat` stays plain.
 */
export function useColor(io: Pick<Io, "env" | "stdoutIsTTY">): boolean {
  if (io.env.NO_COLOR) return false;
  const force = io.env.FORCE_COLOR;
  if (force !== undefined && force !== "") return force !== "0" && force !== "false";
  return !!io.stdoutIsTTY;
}

const MAX_DAYS = 400;

function parseDays(value: string | undefined): number | undefined {
  if (value === undefined) return 30;
  if (!/^\d+$/.test(value)) return undefined;
  const n = Number(value);
  return n >= 1 && n <= MAX_DAYS ? n : undefined;
}

interface RunOptions {
  cache: boolean;
  verbose: boolean;
}

function clientFor(token: ResolvedToken, opts: RunOptions, io: Io, offline = false) {
  // stripHints sits right above the network, under the cache.
  const baseFetch = stripHints(io.fetch ?? globalThis.fetch);
  const dir = cacheDir(io.env, io.homedir);
  const cached =
    opts.cache || offline
      ? createCachedFetch({ dir, fetch: baseFetch, now: () => io.now?.() ?? new Date(), offline })
      : undefined;
  const client = createClient({
    token: token.token,
    fetch: cached?.fetch ?? baseFetch,
    // An offline client only reads the cache, so it has nothing to warn about.
    warn: offline ? () => {} : (m) => io.stderr(`${io.isTTY ? "\r\x1b[K" : ""}${m}\n`),
    retryDelayMs: io.retryDelayMs,
  });
  return { client, stats: cached?.stats, dir };
}

function cacheReport(requests: number, stats: CacheStats | undefined, dir: string): string {
  if (!stats) return `requests: ${requests}, cache off\n`;
  const fromCache = stats.fresh + stats.revalidated;
  const pct = requests === 0 ? 0 : Math.round((fromCache / requests) * 100);
  return (
    `requests: ${requests}, ${fromCache} from cache (${pct}%): ` +
    `${stats.fresh} not sent, ${stats.revalidated} not modified, ${stats.downloaded} downloaded\n` +
    `cache: ${dir}\n`
  );
}

type RepoRef = { owner: string; repo: string };

/** Fetches runs, jobs and annotations for the period and works out the flakes and metrics. */
interface AnalyzeOptions {
  filter?: RunFilter;
  /** End of the period; now by default. */
  until?: Date;
  /** Fail when --workflow matches no run. Off for the previous period, where a new workflow had no runs yet. */
  checkWorkflow?: boolean;
}

async function analyze(
  client: ReturnType<typeof clientFor>["client"],
  repo: RepoRef,
  days: number,
  io: Io,
  { filter = {}, until = io.now?.() ?? new Date(), checkWorkflow = true }: AnalyzeOptions = {},
) {
  const since = new Date(until.getTime() - days * 86_400_000);
  const result = await fetchRuns(client, repo, {
    since,
    until,
    onProgress: io.isTTY
      ? (p) => io.stderr(`\r\x1b[KFetching runs: ${p.windowsDone}/${p.windowsTotal} periods, ${p.runs} runs`)
      : undefined,
  });
  const runs = filterRuns(result.runs, filter);
  if (io.isTTY) io.stderr("\r\x1b[K");
  const workflows = filter.workflows ?? [];
  if (checkWorkflow && workflows.length > 0 && result.runs.length > 0 && !result.runs.some((r) => workflows.some((w) => matchesWorkflow(r, w)))) {
    throw new UsageError(
      `No runs of ${workflows.join(", ")} in this period. Workflows with runs: ${listWorkflows(result.runs)}.`,
    );
  }
  const selected = selectRuns(runs);
  const jobs = await fetchJobs(client, repo, selected, {
    onProgress: io.isTTY
      ? (done, total) => io.stderr(`\r\x1b[KFetching jobs: ${done}/${total} runs`)
      : undefined,
  });
  if (io.isTTY) io.stderr("\r\x1b[KChecking timeouts");
  const timeouts = await findTimeouts(client, repo, cancelledBeforePass(selected, jobs.jobs));
  if (io.isTTY) io.stderr("\r\x1b[K");
  const flakes = findFlakes(selected, jobs.jobs, timeouts.timedOut);
  const metrics = computeMetrics(runs, jobs.jobs, flakes);
  return { since, until, result, runs, selected, jobs, timeouts, flakes, metrics };
}

function truncatedWarning(io: Io) {
  io.stderr("Some minutes had more than 1,000 runs, so the list is incomplete.\n");
}

/** A mistake in the arguments that only shows once the runs are known. */
class UsageError extends Error {}

interface ReportOptions {
  days: number;
  filter: RunFilter;
  minReruns: number;
  format: "table" | "json" | "markdown";
  /** Fetch the previous period if the cache doesn't have it. */
  trend: boolean;
  /** Write an SVG badge to this file. */
  badge?: string;
}

/**
 * The previous period of the same length. With --trend it is fetched like
 * the current one. Without it, it is read from the cache alone, and left out
 * if anything is missing there, so a partial period never shows as a trend.
 */
async function previousPeriod(
  repo: RepoRef,
  o: ReportOptions,
  until: Date,
  token: ResolvedToken,
  opts: RunOptions,
  io: Io,
  client: ReturnType<typeof clientFor>["client"],
): Promise<{ period: PreviousPeriod | null; requests: number }> {
  const summary = (a: Awaited<ReturnType<typeof analyze>>): PreviousPeriod => ({
    since: a.since,
    until: a.until,
    runs: a.runs.length,
    flakyFailures: a.metrics.totals.flakyFailures,
    wastedMs: a.metrics.totals.wastedMs,
  });
  if (o.trend) {
    const a = await analyze(client, repo, o.days, io, { filter: o.filter, until, checkWorkflow: false });
    return { period: summary(a), requests: a.result.requests + a.jobs.requests + a.timeouts.requests };
  }
  if (!opts.cache) return { period: null, requests: 0 };
  const offline = clientFor(token, opts, { ...io, isTTY: false }, true);
  try {
    const a = await analyze(offline.client, repo, o.days, { ...io, isTTY: false }, {
      filter: o.filter,
      until,
      checkWorkflow: false,
    });
    return { period: offline.stats!.missed === 0 ? summary(a) : null, requests: 0 };
  } catch {
    return { period: null, requests: 0 };
  }
}

async function report(repo: RepoRef, o: ReportOptions, token: ResolvedToken, opts: RunOptions, io: Io): Promise<number> {
  const { client, stats, dir } = clientFor(token, opts, io);
  try {
    const a = await analyze(client, repo, o.days, io, { filter: o.filter });
    const previous = await previousPeriod(repo, o, a.since, token, opts, io, client);
    const input = {
      repo: formatRepo(repo),
      days: o.days,
      runs: a.runs.length,
      metrics: a.metrics,
      previous: previous.period,
    };
    if (o.format === "json") {
      io.stdout(renderJson({ ...input, since: a.since, until: a.until, minReruns: o.minReruns }));
    } else if (o.format === "markdown") {
      io.stdout(renderMarkdown({ ...input, minReruns: o.minReruns }));
    } else {
      io.stdout(
        renderReport(input, {
          color: useColor(io),
          width: io.stdoutIsTTY ? io.columns : undefined,
          minReruns: o.minReruns,
        }),
      );
    }
    let badgeRequests = 0;
    if (o.badge) {
      // How many jobs ran in all, for the share of flaky failures.
      const samples = await fetchJobs(client, repo, sampleRuns(a.runs, a.jobs.jobs));
      badgeRequests = samples.requests;
      const executions = totalExecutions(a.runs, a.jobs.jobs, samples.jobs);
      const rate = executions > 0 ? a.metrics.totals.flakyFailures / executions : null;
      await (io.writeFile ?? ((path, data) => writeFile(path, data, "utf8")))(o.badge, renderBadge({ rate }));
      const color = { "#4c1": "green", "#dfb317": "yellow", "#e05d44": "red" }[badgeColor(rate)] ?? "grey";
      io.stderr(
        rate === null
          ? `Wrote ${o.badge}: no job executions in the period.\n`
          : `Wrote ${o.badge}: ${formatRate(rate)} of ${formatCount(executions)} job executions were flaky failures (${color}).\n`,
      );
    }
    if (opts.verbose) {
      io.stderr(
        cacheReport(a.result.requests + a.jobs.requests + a.timeouts.requests + previous.requests + badgeRequests, stats, dir),
      );
    }
    if (a.result.truncated) truncatedWarning(io);
    return 0;
  } catch (err) {
    if (io.isTTY) io.stderr("\r\x1b[K");
    if (err instanceof UsageError) {
      io.stderr(`${err.message}\n`);
      return 2;
    }
    io.stderr(`${describeError(err, token.source)}\n`);
    return 1;
  }
}

async function debugRuns(repo: RepoRef, days: number, token: ResolvedToken, opts: RunOptions, io: Io): Promise<number> {
  const { client, stats, dir } = clientFor(token, opts, io);
  try {
    const { since, until, result, selected, jobs, timeouts, flakes, metrics } = await analyze(client, repo, days, io);
    const crossRun = flakes.filter((f) => f.rule === "cross-run").length;
    const t = metrics.totals;
    const row = (m: JobMetrics) =>
      `  ${minutes(m.wastedMs)} min  ${m.flakyFailures}/${m.executions} (${(m.rate * 100).toFixed(1)}%)  ` +
      `${m.workflow} / ${m.job}\n`;
    const inProgress = result.runs.filter((r) => r.status !== "completed").length;
    const jobCount = [...jobs.jobs.values()].reduce((n, js) => n + js.length, 0);
    const share = result.runs.length === 0 ? 0 : Math.round((jobs.requests / result.runs.length) * 100);
    io.stdout(
      `repo: ${formatRepo(repo)}\n` +
        `period: ${since.toISOString()} .. ${until.toISOString()}\n` +
        `runs: ${result.runs.length} (${inProgress} not completed)\n` +
        `runs with re-runs or mixed results: ${selected.length}\n` +
        `jobs: ${jobCount}\n` +
        `requests: ${result.requests} for runs, ${jobs.requests} for jobs (${share}% of the run count), ` +
        `${timeouts.requests} for annotations\n` +
        `flakes: ${flakes.length} in ${new Set(flakes.map((f) => f.run.id)).size} runs ` +
        `(${flakes.length - crossRun} re-run in the same run, ${crossRun} in a later run), ` +
        `${flakes.reduce((n, f) => n + f.timeouts, 0)} of them timeouts\n` +
        `counted: ${t.flakes} flakes, ${t.flakyFailures} flaky failures, ${t.retries} retries, ` +
        `${minutes(t.wastedMs)} min wasted, median wait before a retry ` +
        `${t.medianRetryDelayMs === null ? "-" : `${minutes(t.medianRetryDelayMs)} min`}\n` +
        `left out as summary jobs: ${metrics.aggregates.length}` +
        (metrics.aggregates.length ? ` (${metrics.aggregates.map((m) => `${m.workflow} / ${m.job}`).join(", ")})` : "") +
        `\nleft out as pull request checks: ${metrics.prChecks.length}` +
        (metrics.prChecks.length ? ` (${metrics.prChecks.map((m) => `${m.workflow} / ${m.job}`).join(", ")})` : "") +
        "\n" +
        metrics.jobs.slice(0, 5).map(row).join(""),
    );
    const total = result.requests + jobs.requests + timeouts.requests;
    if (opts.verbose) io.stderr(cacheReport(total, stats, dir));
    if (result.truncated) truncatedWarning(io);
    return 0;
  } catch (err) {
    if (io.isTTY) io.stderr("\r\x1b[K");
    io.stderr(`${describeError(err, token.source)}\n`);
    return 1;
  }
}

/** Minutes with one decimal, for debug output. */
function minutes(ms: number): string {
  return (ms / 60_000).toFixed(1);
}

async function debugRate(token: ResolvedToken, opts: RunOptions, io: Io): Promise<number> {
  const { client } = clientFor(token, opts, io);
  try {
    const rate = await getRateLimit(client);
    const now = io.now?.() ?? new Date();
    const minutes = Math.max(0, Math.ceil((rate.reset * 1000 - now.getTime()) / 60000));
    io.stdout(
      `token: ${token.source}\n` +
        `rate limit: ${rate.remaining}/${rate.limit} remaining, resets in ${minutes} min\n`,
    );
    return 0;
  } catch (err) {
    io.stderr(`${describeError(err, token.source)}\n`);
    return 1;
  }
}
