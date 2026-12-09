import type { JobMetrics, Metrics } from "./metrics.js";

export interface ReportInput {
  repo: string;
  days: number;
  /** Runs looked at in the period. */
  runs: number;
  metrics: Metrics;
}

export interface ReportOptions {
  /** ANSI colors; only for a terminal. */
  color: boolean;
  /** Line width; the report never goes past 80 columns. */
  width?: number;
  /** How many jobs to list; the rest are summed up in one line. */
  limit?: number;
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
        : `No flaky jobs: no job failed and then passed on the same commit in ${plural(input.runs, "run")}.`,
    );
    lines.push(...summaryNote(metrics.aggregates, width, p));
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
  lines.push("");
  lines.push(...table(metrics.jobs.slice(0, limit), width, p));
  const rest = metrics.jobs.length - limit;
  if (rest > 0) {
    const restMs = metrics.jobs.slice(limit).reduce((n, j) => n + j.wastedMs, 0);
    lines.push(p.dim(`…and ${plural(rest, "more job")}, ${formatDuration(restMs)} wasted in all.`));
  }
  lines.push(...summaryNote(metrics.aggregates, width, p));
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

function summaryNote(aggregates: JobMetrics[], width: number, p: Paint): string[] {
  if (aggregates.length === 0) return [];
  const names = aggregates.map((j) => `${j.workflow} / ${j.job}`).join(", ");
  const text =
    `Left out ${plural(aggregates.length, "summary job")} that only failed after another job ` +
    `had failed: ${names}.`;
  return ["", ...wrap(text, width).map(p.dim)];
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
