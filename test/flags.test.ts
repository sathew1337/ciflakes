import { describe, expect, it } from "vitest";
import { filterRuns, matchesWorkflow } from "../src/filter.js";
import { HELP } from "../src/main.js";
import type { WorkflowRun } from "../src/runs.js";
import { capture } from "./helpers.js";
import { fixtureFetch, loadFixture } from "./fixture.js";

const fixture = loadFixture("sandbox.json");
const sandbox = (...args: string[]) =>
  capture([fixture.repo, "--days", "1", ...args], {
    fetch: fixtureFetch(fixture),
    now: () => new Date(fixture.until),
    env: { GITHUB_TOKEN: "t" },
  });

function run(over: Partial<WorkflowRun>): WorkflowRun {
  return {
    id: 1,
    name: "CI",
    workflowId: 1,
    path: ".github/workflows/ci.yaml",
    event: "push",
    headSha: "a",
    headBranch: "main",
    runAttempt: 1,
    status: "completed",
    conclusion: "success",
    createdAt: "2026-12-01T00:00:00Z",
    runStartedAt: null,
    updatedAt: "2026-12-01T00:00:00Z",
    htmlUrl: "",
    ...over,
  };
}

describe("matchesWorkflow and filterRuns", () => {
  it.each(["ci.yaml", "ci.yml", "ci", ".github/workflows/ci.yaml", "CI", "ci "])("finds the workflow by %j", (value) => {
    expect(matchesWorkflow(run({}), value)).toBe(true);
  });

  it.each(["release.yml", "C", "workflows/ci.yaml"])("does not match %j", (value) => {
    expect(matchesWorkflow(run({}), value)).toBe(false);
  });

  it("keeps runs that match any given workflow and any given branch", () => {
    const runs = [
      run({ id: 1 }),
      run({ id: 2, headBranch: "dev" }),
      run({ id: 3, path: ".github/workflows/release.yml", name: "Release" }),
      run({ id: 4, headBranch: null }),
    ];
    const ids = (f: Parameters<typeof filterRuns>[1]) => filterRuns(runs, f).map((r) => r.id);
    expect(ids({})).toEqual([1, 2, 3, 4]);
    expect(ids({ workflows: ["ci.yml"] })).toEqual([1, 2, 4]);
    expect(ids({ workflows: ["ci.yml", "Release"] })).toEqual([1, 2, 3, 4]);
    expect(ids({ branches: ["main"] })).toEqual([1, 3]);
    expect(ids({ branches: ["main", "dev"], workflows: ["ci"] })).toEqual([1, 2]);
  });
});

describe("flags on the recorded sandbox", () => {
  it("--workflow keeps one workflow, by file or by name", async () => {
    for (const value of ["flaky.yml", "flaky.yaml", "Flaky", ".github/workflows/flaky.yml"]) {
      const r = await sandbox("--workflow", value);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("last 1 day · 7 runs");
      expect(r.stdout).toContain("4 flaky failures in 2 jobs");
    }
    const rerun = await sandbox("--workflow", "rerun.yml");
    expect(rerun.stdout).toContain("last 1 day · 11 runs");
    expect(rerun.stdout).toContain("No flaky jobs");
    const both = await sandbox("--workflow", "rerun.yml", "--workflow", "flaky.yml");
    expect(both.stdout).toContain("· 18 runs");
  });

  it("--workflow with an unknown name lists the workflows that have runs", async () => {
    const r = await sandbox("--workflow", "flakey.yml");
    expect(r.code).toBe(2);
    expect(r.stderr).toBe(
      "No runs of flakey.yml in this period. Workflows with runs: flaky.yml (Flaky), rerun.yml (Rerun failed).\n",
    );
    expect(r.stdout).toBe("");
  });

  it("--branch keeps runs on that branch", async () => {
    const main = await sandbox("--branch", "main");
    expect(main.stdout).toContain("· 18 runs");
    expect(main.stdout).toContain("4 flaky failures");
    const other = await sandbox("--branch", "release");
    expect(other.code).toBe(0);
    expect(other.stdout).toContain("No workflow runs in the last 1 day.");
  });

  it("--min-reruns hides jobs re-run fewer times, but keeps the totals", async () => {
    const r = await sandbox("--min-reruns", "2");
    expect(r.stdout).toContain("4 flaky failures in 2 jobs");
    expect(r.stdout).toContain("Flaky / test (random)");
    expect(r.stdout).not.toContain("Flaky / test (slow)");
    expect(r.stdout).toContain("1 job re-run fewer than 2 times not shown.");
  });

  it("--json prints the numbers for scripts", async () => {
    const r = await sandbox("--json", "--min-reruns", "2");
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out).toEqual({
      repo: "sathew1337/ciflakes-sandbox",
      since: "2026-12-09T00:00:00.000Z",
      until: "2026-12-10T00:00:00.000Z",
      runs: 18,
      jobs: [
        {
          name: "test (random)",
          workflow: "Flaky",
          executions: 10,
          flakyFailures: 3,
          flakyRate: 0.3,
          timeouts: 0,
          wastedSeconds: 9,
          lastFailureAt: expect.stringMatching(/^2026-12-09T/),
          lastFailureUrl: expect.stringMatching(/^https:\/\/github\.com\/sathew1337\/ciflakes-sandbox\/actions\/runs\//),
        },
      ],
      hiddenJobs: 1,
      summaryJobs: [],
      prCheckJobs: [],
      previous: null,
      totals: { flakyFailures: 4, reruns: 4, wastedSeconds: 81, medianWaitSeconds: 17 },
    });
  });

  it("--markdown prints a table for an issue or a chat", async () => {
    const r = await sandbox("--markdown");
    expect(r.code).toBe(0);
    expect(r.stdout.replace(/\(https:[^)]+\)/g, "(url)")).toMatchInlineSnapshot(`
      "### Flaky jobs in sathew1337/ciflakes-sandbox

      In the last 1 day (18 runs), 4 flaky failures in 2 jobs wasted **1m 21s** of runner time (1 timeout) and took 4 retries. Median wait before a retry: 16s.

      | Job | Wasted | Flaky failures | Runs | Rate | Latest |
      |---|---:|---:|---:|---:|---|
      | Flaky / test (slow) | 1m 12s | 1 | 8 | 12.5% | [failure](url) |
      | Flaky / test (random) | 9s | 3 | 10 | 30.0% | [failure](url) |
      "
    `);
  });

  it("refuses --json together with --markdown", async () => {
    const r = await capture(["o/r", "--json", "--markdown"], { env: { GITHUB_TOKEN: "t" } });
    expect(r.code).toBe(2);
    expect(r.stderr).toBe("Use either --json or --markdown, not both.\n");
  });

  it.each(["0", "-1", "1.5", "x"])("refuses --min-reruns %s", async (value) => {
    const r = await capture(["o/r", `--min-reruns=${value}`], { env: { GITHUB_TOKEN: "t" } });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--min-reruns must be a whole number of at least 1.");
  });

  it("refuses an empty --workflow or --branch", async () => {
    for (const flag of ["--workflow", "--branch"]) {
      const r = await capture(["o/r", `${flag}=`], { env: { GITHUB_TOKEN: "t" } });
      expect(r.code).toBe(2);
      expect(r.stderr).toBe(`${flag} needs a value.\n`);
    }
  });
});

describe("--help", () => {
  it("describes every option", () => {
    for (const flag of [
      "--days",
      "--workflow",
      "--branch",
      "--min-reruns",
      "--json",
      "--markdown",
      "--trend",
      "--badge",
      "--token",
      "--no-cache",
      "--verbose",
      "--help",
      "--version",
    ]) {
      expect(HELP).toContain(flag);
    }
  });

  it("fits in 80 columns", () => {
    for (const line of HELP.split("\n")) expect(line.length).toBeLessThanOrEqual(80);
  });
});
