import { describe, expect, it } from "vitest";
import type { JobMetrics, Metrics } from "../src/metrics.js";
import { formatDuration, formatRate, renderMarkdown, renderReport, truncateMiddle } from "../src/report.js";
import { capture } from "./helpers.js";
import { fixtureFetch, loadFixture } from "./fixture.js";

const ANSI = /\x1b\[[0-9;]*m/g;
const visible = (s: string) => s.replace(ANSI, "");
const MIN = 60_000;

function jm(job: string, wastedMin: number, failures: number, executions: number, over: Partial<JobMetrics> = {}): JobMetrics {
  return {
    workflowId: 1,
    workflow: "CI",
    job,
    executions,
    flakes: failures,
    flakyFailures: failures,
    rate: failures / executions,
    timeouts: 0,
    wastedMs: wastedMin * MIN,
    lastFailureUrl: null,
    lastFailureAt: null,
    ...over,
  };
}

function metrics(jobs: JobMetrics[], aggregates: JobMetrics[] = [], prChecks: JobMetrics[] = []): Metrics {
  return {
    jobs,
    aggregates,
    prChecks,
    totals: {
      flakes: jobs.reduce((n, j) => n + j.flakes, 0),
      flakyFailures: jobs.reduce((n, j) => n + j.flakyFailures, 0),
      retries: jobs.reduce((n, j) => n + j.flakyFailures, 0),
      wastedMs: jobs.reduce((n, j) => n + j.wastedMs, 0),
      medianRetryDelayMs: jobs.length ? 4.5 * MIN : null,
    },
  };
}

const sample = metrics(
  [
    jm("e2e (ubuntu-latest, chromium)", 862, 41, 1_204, { timeouts: 3 }),
    jm("test (windows-latest, node 22)", 95.5, 12, 1_204),
    jm("lint", 9.08, 70, 1_190),
    jm("benchmarks instrumented (memory: a very long matrix value that does not fit)", 0.5, 1, 6_812),
  ],
  [jm("all checks passed", 1, 30, 1_204)],
);

describe("formatting", () => {
  it.each([
    [0, "0s"],
    [45_000, "45s"],
    [60_000, "1m"],
    [545_000, "9m 5s"],
    [35 * MIN + 59_000, "35m"],
    [60 * MIN, "1h"],
    [14 * 60 * MIN + 22 * MIN + 30_000, "14h 22m"],
    [24 * 60 * MIN, "1d"],
    [(3 * 24 + 4) * 60 * MIN + 5 * MIN, "3d 4h"],
  ])("formatDuration(%i) is %s", (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });

  it.each([
    [0, "0%"],
    [0.0001, "<0.1%"],
    [0.0012, "0.1%"],
    [0.125, "12.5%"],
    [1, "100.0%"],
  ])("formatRate(%f) is %s", (rate, text) => {
    expect(formatRate(rate)).toBe(text);
  });

  it("cuts long names in the middle, keeping the matrix values", () => {
    expect(truncateMiddle("CI / test (ubuntu-latest, 3.12)", 50)).toBe("CI / test (ubuntu-latest, 3.12)");
    const cut = truncateMiddle("CI / benchmarks instrumented ty (memory: constraint_set)", 30);
    expect([...cut]).toHaveLength(30);
    expect(cut).toBe("CI / benchmarks…onstraint_set)");
  });
});

describe("renderReport", () => {
  it("prints a summary and a table sorted as given", () => {
    expect(renderReport({ repo: "acme/app", days: 30, runs: 12_345, metrics: sample }, { color: false }))
      .toMatchInlineSnapshot(`
        "acme/app · last 30 days · 12,345 runs

        124 flaky failures in 4 jobs wasted 16h 7m of runner time (3 timeouts) and took
        124 retries.
        Median wait before a retry: 4m 30s.

         WASTED  FAILED   RUNS   RATE  JOB
        14h 22m      41  1,204   3.4%  CI / e2e (ubuntu-latest, chromium)
         1h 35m      12  1,204   1.0%  CI / test (windows-latest, node 22)
          9m 4s      70  1,190   5.9%  CI / lint
            30s       1  6,812  <0.1%  CI / benchmarks instrume…value that does not fit)

        Left out 1 summary job that only failed after another job had failed: CI / all
        checks passed.
        "
      `);
  });

  it("never goes past 80 columns, or past a narrower terminal", () => {
    for (const width of [undefined, 200, 80, 60]) {
      const out = renderReport({ repo: "acme/app", days: 30, runs: 12_345, metrics: sample }, { color: true, width });
      const longest = Math.max(...out.split("\n").map((l) => [...visible(l)].length));
      expect(longest).toBeLessThanOrEqual(Math.min(80, width ?? 80));
    }
  });

  it("colors only when asked", () => {
    const plain = renderReport({ repo: "acme/app", days: 30, runs: 1, metrics: sample }, { color: false });
    const colored = renderReport({ repo: "acme/app", days: 30, runs: 1, metrics: sample }, { color: true });
    expect(plain).not.toMatch(ANSI);
    expect(colored).toMatch(ANSI);
    expect(visible(colored)).toBe(plain);
  });

  it("lists at most the given number of jobs and sums up the rest", () => {
    const out = renderReport({ repo: "acme/app", days: 30, runs: 1, metrics: sample }, { color: false, limit: 2 });
    expect(out).toContain("…and 2 more jobs, 9m 34s wasted in all.");
    expect(out).not.toContain("CI / lint");
  });

  it("has its own message when nothing was flaky", () => {
    const none = renderReport({ repo: "acme/app", days: 7, runs: 812, metrics: metrics([]) }, { color: false });
    expect(none).toBe(
      "acme/app · last 7 days · 812 runs\n\n" +
        "No flaky jobs: no job failed and then passed on the same commit in 812 runs.\n",
    );
    const leftOut = renderReport(
      { repo: "acme/app", days: 7, runs: 812, metrics: metrics([], [jm("all checks passed", 1, 1, 10)]) },
      { color: false },
    );
    expect(leftOut).toContain("No flaky jobs in 812 runs, apart from the jobs below.\n\nLeft out 1 summary job");
    const noRuns = renderReport({ repo: "acme/app", days: 1, runs: 0, metrics: metrics([]) }, { color: false });
    expect(noRuns).toBe("acme/app · last 1 day · 0 runs\n\nNo workflow runs in the last 1 day.\n");
  });
});

describe("left out jobs", () => {
  it("names pull request checks of the title or labels", () => {
    const out = renderReport(
      { repo: "acme/app", days: 30, runs: 10, metrics: metrics([jm("lint", 1, 1, 10)], [], [jm("pr-title", 0.1, 2, 50)]) },
      { color: false },
    );
    expect(out).toContain(
      "Left out 1 pull request check of the title or labels, which pass on a re-run\nonce the pull request is fixed: CI / pr-title.",
    );
  });
});

describe("renderMarkdown", () => {
  it("escapes pipes in job names so the table stays whole", () => {
    const out = renderMarkdown({ repo: "acme/app", days: 30, runs: 10, metrics: metrics([jm("a | b", 1, 1, 10)]), minReruns: 1 });
    expect(out).toContain("| CI / a \\| b | 1m | 1 | 10 | 10.0% |  |");
  });
});

describe("ciflakes owner/repo", () => {
  const fixture = loadFixture("sandbox.json");
  const opts = (io: Record<string, unknown> = {}) => ({
    fetch: fixtureFetch(fixture),
    now: () => new Date(fixture.until),
    env: { GITHUB_TOKEN: "t" },
    ...io,
  });

  it("prints the report for the recorded sandbox", async () => {
    const r = await capture([fixture.repo, "--days", "1"], opts());
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.stdout).toMatchSnapshot();
  });

  it("uses colors in a terminal but not in a pipe, and follows NO_COLOR and FORCE_COLOR", async () => {
    const piped = await capture([fixture.repo, "--days", "1"], opts({ stdoutIsTTY: false }));
    const tty = await capture([fixture.repo, "--days", "1"], opts({ stdoutIsTTY: true, columns: 120 }));
    const noColor = await capture([fixture.repo, "--days", "1"], opts({ stdoutIsTTY: true, env: { GITHUB_TOKEN: "t", NO_COLOR: "1" } }));
    const forced = await capture([fixture.repo, "--days", "1"], opts({ stdoutIsTTY: false, env: { GITHUB_TOKEN: "t", FORCE_COLOR: "1" } }));
    expect(piped.stdout).not.toMatch(ANSI);
    expect(noColor.stdout).not.toMatch(ANSI);
    expect(tty.stdout).toMatch(ANSI);
    expect(forced.stdout).toMatch(ANSI);
    expect(visible(tty.stdout)).toBe(piped.stdout);
  });

  it("rejects something that isn't a repository, and more than one", async () => {
    const bad = await capture(["not a repo"], { env: { GITHUB_TOKEN: "t" } });
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('"not a repo" is not a repository');
    const two = await capture(["a/b", "c/d"], { env: { GITHUB_TOKEN: "t" } });
    expect(two.code).toBe(2);
    expect(two.stderr).toContain("Expected one repository, got 2.");
  });
});
