import { parseArgs } from "node:util";
import pkg from "../package.json" with { type: "json" };
import { cacheDir, createCachedFetch, stripHints, type CacheStats } from "./cache.js";
import { describeError } from "./errors.js";
import { createClient, getRateLimit } from "./github.js";
import { formatRepo, parseRepo } from "./repo.js";
import { cancelledBeforePass, findFlakes, findTimeouts } from "./detect.js";
import { fetchJobs, selectRuns } from "./jobs.js";
import { computeMetrics, type JobMetrics } from "./metrics.js";
import { renderReport } from "./report.js";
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
}

export const HELP = `ciflakes ${pkg.version}

Find GitHub Actions jobs that fail and then pass on the same commit.

Usage
  ciflakes [owner/repo] [options]

Options
  --days <n>       How many days back to look (default: 30)
  --token <token>  GitHub token (default: GITHUB_TOKEN, GH_TOKEN or \`gh auth token\`)
  --no-cache       Ignore and don't write the local cache
  --verbose        Print request counts and cache hits to stderr
  -h, --help       Show this help
  -v, --version    Show the version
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
  return report(repo, days, token, { cache: !values["no-cache"], verbose: !!values.verbose }, io);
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

function clientFor(token: ResolvedToken, opts: RunOptions, io: Io) {
  // stripHints sits right above the network, under the cache.
  const baseFetch = stripHints(io.fetch ?? globalThis.fetch);
  const dir = cacheDir(io.env, io.homedir);
  const cached = opts.cache
    ? createCachedFetch({ dir, fetch: baseFetch, now: () => io.now?.() ?? new Date() })
    : undefined;
  const client = createClient({
    token: token.token,
    fetch: cached?.fetch ?? baseFetch,
    warn: (m) => io.stderr(`${io.isTTY ? "\r\x1b[K" : ""}${m}\n`),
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
async function analyze(client: ReturnType<typeof clientFor>["client"], repo: RepoRef, days: number, io: Io) {
  const until = io.now?.() ?? new Date();
  const since = new Date(until.getTime() - days * 86_400_000);
  const result = await fetchRuns(client, repo, {
    since,
    until,
    onProgress: io.isTTY
      ? (p) => io.stderr(`\r\x1b[KFetching runs: ${p.windowsDone}/${p.windowsTotal} periods, ${p.runs} runs`)
      : undefined,
  });
  const selected = selectRuns(result.runs);
  const jobs = await fetchJobs(client, repo, selected, {
    onProgress: io.isTTY
      ? (done, total) => io.stderr(`\r\x1b[KFetching jobs: ${done}/${total} runs`)
      : undefined,
  });
  if (io.isTTY) io.stderr("\r\x1b[KChecking timeouts");
  const timeouts = await findTimeouts(client, repo, cancelledBeforePass(selected, jobs.jobs));
  if (io.isTTY) io.stderr("\r\x1b[K");
  const flakes = findFlakes(selected, jobs.jobs, timeouts.timedOut);
  const metrics = computeMetrics(result.runs, jobs.jobs, flakes);
  return { since, until, result, selected, jobs, timeouts, flakes, metrics };
}

function truncatedWarning(io: Io) {
  io.stderr("Some minutes had more than 1,000 runs, so the list is incomplete.\n");
}

async function report(repo: RepoRef, days: number, token: ResolvedToken, opts: RunOptions, io: Io): Promise<number> {
  const { client, stats, dir } = clientFor(token, opts, io);
  try {
    const a = await analyze(client, repo, days, io);
    io.stdout(
      renderReport(
        { repo: formatRepo(repo), days, runs: a.result.runs.length, metrics: a.metrics },
        { color: useColor(io), width: io.stdoutIsTTY ? io.columns : undefined },
      ),
    );
    if (opts.verbose) io.stderr(cacheReport(a.result.requests + a.jobs.requests + a.timeouts.requests, stats, dir));
    if (a.result.truncated) truncatedWarning(io);
    return 0;
  } catch (err) {
    if (io.isTTY) io.stderr("\r\x1b[K");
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
