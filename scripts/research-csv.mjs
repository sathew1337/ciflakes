// Builds one CSV row per repository from the JSON files that
// scripts/research.sh wrote. Repositories without a file get a row with
// only their name, language and the error from runs.tsv.
//
//   node scripts/research-csv.mjs research/2026-12 > research/2026-12/summary.csv
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
if (!dir) throw new Error("usage: node scripts/research-csv.mjs <dir>");

const repos = readFileSync(join(dir, "repos.csv"), "utf8").trim().split("\n").slice(1).map((l) => l.split(","));
const runs = new Map();
for (const line of readFileSync(join(dir, "runs.tsv"), "utf8").trim().split("\n").slice(1)) {
  const [repo, requests, seconds, exit, fetchedAt] = line.split("\t");
  runs.set(repo, { requests, seconds, exit, fetchedAt }); // the latest attempt wins
}

const columns = [
  "repo", "language", "since", "until", "runs", "flaky_failures", "reruns", "flaky_jobs",
  "wasted_hours", "median_wait_minutes", "top_job", "top_job_failures", "top_job_executions",
  "top_job_rate", "top_job_wasted_hours", "timeouts", "summary_jobs_left_out", "pr_checks_left_out",
  "requests", "seconds", "error",
];
const cell = (v) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const hours = (seconds) => (seconds / 3600).toFixed(2);

console.log(columns.join(","));
for (const [repo, language] of repos) {
  const file = join(dir, `${repo.replace("/", "__")}.json`);
  const run = runs.get(repo) ?? {};
  const row = { repo, language, requests: run.requests, seconds: run.seconds };
  if (existsSync(file)) {
    const r = JSON.parse(readFileSync(file, "utf8"));
    const top = [...r.jobs].sort((a, b) => b.wastedSeconds - a.wastedSeconds)[0];
    Object.assign(row, {
      since: r.since,
      until: r.until,
      runs: r.runs,
      flaky_failures: r.totals.flakyFailures,
      reruns: r.totals.reruns,
      flaky_jobs: r.jobs.length + r.hiddenJobs,
      wasted_hours: hours(r.totals.wastedSeconds),
      median_wait_minutes: r.totals.medianWaitSeconds === null ? "" : (r.totals.medianWaitSeconds / 60).toFixed(1),
      top_job: top ? `${top.workflow} / ${top.name}` : "",
      top_job_failures: top?.flakyFailures,
      top_job_executions: top?.executions,
      top_job_rate: top ? top.flakyRate.toFixed(4) : "",
      top_job_wasted_hours: top ? hours(top.wastedSeconds) : "",
      timeouts: r.jobs.reduce((n, j) => n + j.timeouts, 0),
      summary_jobs_left_out: r.summaryJobs.length,
      pr_checks_left_out: r.prCheckJobs.length,
    });
  } else {
    const log = join(dir, "logs", `${repo.replace("/", "__")}.log`);
    const message = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").at(-1) : "";
    row.error = run.exit ? `exit ${run.exit}${message ? `: ${message}` : ""}` : "not run";
  }
  console.log(columns.map((c) => cell(row[c])).join(","));
}
