import type { JobMetrics, Metrics } from "./metrics.js";

export interface ReportInput {
  repo: string;
  days: number;
  /** Runs looked at in the period. */
  runs: number;
  metrics: Metrics;
  /** The period of the same length just before this one, when known. */
  previous?: PreviousPeriod | null;
}

export interface PreviousPeriod {
  since: Date;
  until: Date;
  runs: number;
  flakyFailures: number;
  wastedMs: number;
}

/** Change of wasted time against the previous period in whole percent, or null when there is nothing to compare. */
export function wastedChange(currentMs: number, previous: PreviousPeriod): number | null {
  if (previous.runs === 0 || previous.wastedMs === 0) return null;
  return Math.round(((currentMs - previous.wastedMs) / previous.wastedMs) * 100);
}

/** One sentence comparing wasted time with the previous period. */
function trendSentence(input: ReportInput, bold: (s: string) => string = (s) => s): string | null {
  const prev = input.previous;
  if (!prev) return null;
  const span = `the previous ${plural(input.days, "day")}`;
  const now = input.metrics.totals.wastedMs;
  if (prev.runs === 0) return `No runs in ${span} to compare with.`;
  if (prev.wastedMs === 0) {
    return now === 0 ? `No wasted time in ${span} either.` : `No flaky failures in ${span}.`;
  }
  const change = wastedChange(now, prev)!;
  const before = formatDuration(prev.wastedMs);
  if (change === 0) return `Wasted time is about the same as in ${span} (${before}).`;
  return `Wasted time is ${bold(`${change > 0 ? "up" : "down"} ${Math.abs(change)}%`)} on ${span} (${before}).`;
}

export interface ReportOptions {
  /** ANSI colors; only for a terminal. */
  color: boolean;
  /** Line width; the report never goes past 80 columns. */
  width?: number;
  /** How many jobs to list; the rest are summed up in one line. */
  limit?: number;
  /** Hide jobs re-run fewer times than this. */
  minReruns?: number;
}

export const MAX_WIDTH = 80;
const MIN_WIDTH = 50;
const DEFAULT_LIMIT = 20;

/** A duration as people read it: "3d 4h", "14h 22m", "35m", "9m 5s", "45s". Seconds only under 10 minutes. */
export function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 10) return s % 60 === 0 ? `${m}m` : `${m}m ${s % 60}s`;
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 === 0 ? `${h}h` : `${h}h ${m % 60}m`;
  const d = Math.floor(h / 24);
  return h % 24 === 0 ? `${d}d` : `${d}d ${h % 24}h`;
}

export function formatCount(n: number): string {
  return n.toLocaleString("en-US");
}

export function formatRate(rate: number): string {
  if (rate === 0) return "0%";
  if (rate < 0.0005) return "<0.1%";
  return `${(rate * 100).toFixed(1)}%`;
}

/** Cuts text to `width` characters, ending with "…" when cut. */
export function truncate(text: string, width: number): string {
  const chars = [...text];
  if (chars.length <= width) return text;
  return width <= 1 ? "…".slice(0, width) : `${chars.slice(0, width - 1).join("")}…`;
}

/**
 * Cuts text to `width` characters by taking out the middle, so both the
 * workflow at the start and the matrix values at the end of a job name stay.
 */
export function truncateMiddle(text: string, width: number): string {
  const chars = [...text];
  if (chars.length <= width) return text;
  if (width < 5) return truncate(text, width);
  const tail = Math.floor((width - 1) / 2);
  const head = width - 1 - tail;
  return `${chars.slice(0, head).join("")}…${chars.slice(chars.length - tail).join("")}`;
}

function painter(color: boolean) {
  const wrap = (code: string) => (text: string) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  return { bold: wrap("1"), dim: wrap("2"), red: wrap("31"), yellow: wrap("33") };
}

const plural = (n: number, one: string, many = `${one}s`) => `${formatCount(n)} ${n === 1 ? one : many}`;

/** The terminal report: a summary and a table of jobs sorted by wasted time. */
export function renderReport(input: ReportInput, opts: ReportOptions): string {
  const width = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, opts.width ?? MAX_WIDTH));
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const p = painter(opts.color);
  const { metrics } = input;
  const t = metrics.totals;
  const lines: string[] = [];

  const period = `last ${plural(input.days, "day")}`;
  lines.push(p.bold(truncate(`${input.repo} · ${period} · ${plural(input.runs, "run")}`, width)));
  lines.push("");

  if (metrics.jobs.length === 0) {
    lines.push(
      input.runs === 0
        ? `No workflow runs in the ${period}.`
        : metrics.aggregates.length + metrics.prChecks.length > 0
          ? `No flaky jobs in ${plural(input.runs, "run")}, apart from the jobs below.`
          : `No flaky jobs: no job failed and then passed on the same commit in ${plural(input.runs, "run")}.`,
    );
    const trend = trendSentence(input);
    if (trend) lines.push(...wrap(trend, width));
    lines.push(...leftOutNotes(metrics, width, p));
    return `${lines.join("\n")}\n`;
  }

  const timeouts = metrics.jobs.reduce((n, j) => n + j.timeouts, 0);
  lines.push(
    ...wrap(
      `${plural(t.flakyFailures, "flaky failure")} in ${plural(metrics.jobs.length, "job")} ` +
        `wasted ${p.bold(formatDuration(t.wastedMs))} of runner time` +
        (timeouts > 0 ? ` (${plural(timeouts, "timeout")})` : "") +
        ` and took ${plural(t.retries, "retry", "retries")}.`,
      width,
    ),
  );
  if (t.medianRetryDelayMs !== null) {
    lines.push(`Median wait before a retry: ${formatDuration(t.medianRetryDelayMs)}.`);
  }
  const trend = trendSentence(input, p.bold);
  if (trend) lines.push(...wrap(trend, width));
  lines.push("");
  const { jobs, hidden } = visibleJobs(metrics, opts.minReruns ?? 1);
  if (jobs.length > 0) lines.push(...table(jobs.slice(0, limit), width, p));
  const rest = jobs.length - limit;
  if (rest > 0) {
    const restMs = jobs.slice(limit).reduce((n, j) => n + j.wastedMs, 0);
    lines.push(p.dim(`…and ${plural(rest, "more job")}, ${formatDuration(restMs)} wasted in all.`));
  }
  if (hidden > 0) {
    lines.push(
      ...wrap(`${plural(hidden, "job")} re-run fewer than ${plural(opts.minReruns ?? 1, "time")} not shown.`, width).map(p.dim),
    );
  }
  lines.push(...leftOutNotes(metrics, width, p));
  return `${lines.join("\n")}\n`;
}

type Paint = ReturnType<typeof painter>;

function table(jobs: JobMetrics[], width: number, p: Paint): string[] {
  const cells = jobs.map((j) => ({
    wasted: formatDuration(j.wastedMs),
    failed: formatCount(j.flakyFailures),
    runs: formatCount(j.executions),
    rate: formatRate(j.rate),
    rateValue: j.rate,
    name: `${j.workflow} / ${j.job}`,
  }));
  const head = { wasted: "WASTED", failed: "FAILED", runs: "RUNS", rate: "RATE", name: "JOB" };
  const col = (key: "wasted" | "failed" | "runs" | "rate") =>
    Math.max(head[key].length, ...cells.map((c) => c[key].length));
  const w = { wasted: col("wasted"), failed: col("failed"), runs: col("runs"), rate: col("rate") };
  const fixed = w.wasted + w.failed + w.runs + w.rate + 4 * 2;
  const nameWidth = Math.max(10, width - fixed);

  const row = (c: typeof head, rate: (s: string) => string = (s) => s) =>
    [
      c.wasted.padStart(w.wasted),
      c.failed.padStart(w.failed),
      c.runs.padStart(w.runs),
      rate(c.rate.padStart(w.rate)),
      truncateMiddle(c.name, nameWidth),
    ].join("  ");

  return [
    p.dim(row(head)),
    ...cells.map((c) => row(c, c.rateValue >= 0.05 ? p.red : c.rateValue >= 0.01 ? p.yellow : (s) => s)),
  ];
}

/** Sentences naming the jobs that were left out, and why. */
function leftOutSentences(metrics: Metrics, name: (j: JobMetrics) => string): string[] {
  const out: string[] = [];
  if (metrics.aggregates.length > 0) {
    out.push(
      `Left out ${plural(metrics.aggregates.length, "summary job")} that only failed after another job ` +
        `had failed: ${metrics.aggregates.map(name).join(", ")}.`,
    );
  }
  if (metrics.prChecks.length > 0) {
    out.push(
      `Left out ${plural(metrics.prChecks.length, "pull request check")} of the title or labels, which pass ` +
        `on a re-run once the pull request is fixed: ${metrics.prChecks.map(name).join(", ")}.`,
    );
  }
  return out;
}

function leftOutNotes(metrics: Metrics, width: number, p: Paint): string[] {
  return leftOutSentences(metrics, (j) => `${j.workflow} / ${j.job}`).flatMap((text) => ["", ...wrap(text, width).map(p.dim)]);
}

/** Wraps text at spaces. Words longer than the width are cut. */
function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    const visible = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
    if (line && visible(`${line} ${word}`).length > width) {
      out.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) out.push(line);
  return out.map((l) => (l.replace(/\x1b\[[0-9;]*m/g, "").length > width ? truncate(l, width) : l));
}

/** Jobs re-run at least `minReruns` times, and how many were hidden. */
export function visibleJobs(metrics: Metrics, minReruns: number): { jobs: JobMetrics[]; hidden: number } {
  const jobs = metrics.jobs.filter((j) => j.flakyFailures >= minReruns);
  return { jobs, hidden: metrics.jobs.length - jobs.length };
}

export interface JsonInput extends ReportInput {
  since: Date;
  until: Date;
  minReruns: number;
}

const seconds = (ms: number) => Math.round(ms / 1000);

/** Machine-readable output. Totals cover all jobs, also those hidden by --min-reruns. */
export function renderJson(input: JsonInput): string {
  const { jobs, hidden } = visibleJobs(input.metrics, input.minReruns);
  const job = (j: JobMetrics) => ({
    name: j.job,
    workflow: j.workflow,
    executions: j.executions,
    flakyFailures: j.flakyFailures,
    flakyRate: Number(j.rate.toFixed(6)),
    timeouts: j.timeouts,
    wastedSeconds: seconds(j.wastedMs),
    lastFailureAt: j.lastFailureAt,
    lastFailureUrl: j.lastFailureUrl,
  });
  const t = input.metrics.totals;
  return `${JSON.stringify(
    {
      repo: input.repo,
      since: input.since.toISOString(),
      until: input.until.toISOString(),
      runs: input.runs,
      jobs: jobs.map(job),
      hiddenJobs: hidden,
      summaryJobs: input.metrics.aggregates.map(job),
      prCheckJobs: input.metrics.prChecks.map(job),
      previous: input.previous
        ? {
            since: input.previous.since.toISOString(),
            until: input.previous.until.toISOString(),
            runs: input.previous.runs,
            flakyFailures: input.previous.flakyFailures,
            wastedSeconds: seconds(input.previous.wastedMs),
            wastedChangePercent: wastedChange(t.wastedMs, input.previous),
          }
        : null,
      totals: {
        flakyFailures: t.flakyFailures,
        reruns: t.retries,
        wastedSeconds: seconds(t.wastedMs),
        medianWaitSeconds: t.medianRetryDelayMs === null ? null : seconds(t.medianRetryDelayMs),
      },
    },
    null,
    2,
  )}\n`;
}

const mdCell = (text: string) => text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\n/g, " ");

/** A Markdown summary and table, for an issue, a PR comment or a chat. */
export function renderMarkdown(input: ReportInput & { minReruns: number }, limit = DEFAULT_LIMIT): string {
  const { metrics } = input;
  const t = metrics.totals;
  const period = `last ${plural(input.days, "day")}`;
  const lines = [`### Flaky jobs in ${mdCell(input.repo)}`, ""];
  if (metrics.jobs.length === 0) {
    lines.push(
      input.runs === 0
        ? `No workflow runs in the ${period}.`
        : `No flaky jobs in the ${period}: no job failed and then passed on the same commit in ${plural(input.runs, "run")}.`,
    );
    const trend = trendSentence(input);
    if (trend) lines.push("", trend);
    return `${lines.join("\n")}\n`;
  }
  const timeouts = metrics.jobs.reduce((n, j) => n + j.timeouts, 0);
  lines.push(
    `In the ${period} (${plural(input.runs, "run")}), ${plural(t.flakyFailures, "flaky failure")} in ` +
      `${plural(metrics.jobs.length, "job")} wasted **${formatDuration(t.wastedMs)}** of runner time` +
      (timeouts > 0 ? ` (${plural(timeouts, "timeout")})` : "") +
      ` and took ${plural(t.retries, "retry", "retries")}.` +
      (t.medianRetryDelayMs !== null ? ` Median wait before a retry: ${formatDuration(t.medianRetryDelayMs)}.` : "") +
      (trendSentence(input, (s) => `**${s}**`) ? ` ${trendSentence(input, (s) => `**${s}**`)}` : ""),
  );
  const { jobs, hidden } = visibleJobs(metrics, input.minReruns);
  lines.push("");
  if (jobs.length > 0) {
    lines.push("| Job | Wasted | Flaky failures | Runs | Rate | Latest |", "|---|---:|---:|---:|---:|---|");
    for (const j of jobs.slice(0, limit)) {
      const latest = j.lastFailureUrl ? `[failure](${j.lastFailureUrl})` : "";
      lines.push(
        `| ${mdCell(`${j.workflow} / ${j.job}`)} | ${formatDuration(j.wastedMs)} | ${formatCount(j.flakyFailures)} | ` +
          `${formatCount(j.executions)} | ${formatRate(j.rate)} | ${latest} |`,
      );
    }
  }
  const notes: string[] = [];
  const rest = jobs.length - limit;
  if (rest > 0) notes.push(`${plural(rest, "more job")} not listed.`);
  if (hidden > 0) notes.push(`${plural(hidden, "job")} re-run fewer than ${plural(input.minReruns, "time")} not listed.`);
  notes.push(...leftOutSentences(metrics, (j) => mdCell(`${j.workflow} / ${j.job}`)));
  if (notes.length > 0) lines.push("", ...notes);
  return `${lines.join("\n")}\n`;
}
