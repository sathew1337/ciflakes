import { describe, expect, it } from "vitest";
import { cancelledBeforePass, findFlakes, findTimeouts } from "../src/detect.js";
import { createClient } from "../src/github.js";
import { fetchJobs, selectRuns, type Job } from "../src/jobs.js";
import { computeMetrics } from "../src/metrics.js";
import { parseRepo } from "../src/repo.js";
import { fetchRuns, type WorkflowRun } from "../src/runs.js";
import { fixtureFetch, loadFixture } from "./fixture.js";

function mkRun(id: number, over: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id,
    name: "CI",
    workflowId: 1,
    path: ".github/workflows/ci.yml",
    event: "push",
    headSha: `sha${id}`,
    headBranch: "main",
    runAttempt: 1,
    status: "completed",
    conclusion: "success",
    createdAt: `2026-12-01T00:${String(id).padStart(2, "0")}:00Z`,
    runStartedAt: null,
    updatedAt: "2026-12-01T01:00:00Z",
    htmlUrl: "",
    ...over,
  };
}

let nextId = 1000;
/** A job that ran from minute `from` to minute `to` of 2026-12-01 10:00. */
function job(runId: number, name: string, attempt: number, conclusion: string, from: number, to: number): Job {
  const at = (m: number) => new Date(Date.UTC(2026, 11, 1, 10, 0) + m * 60_000).toISOString();
  return {
    id: nextId++,
    runId,
    runAttempt: attempt,
    name,
    workflowName: "CI",
    headSha: `sha${runId}`,
    status: "completed",
    conclusion,
    startedAt: at(from),
    completedAt: at(to),
    htmlUrl: `https://github.com/o/r/actions/runs/${runId}/job/${nextId}`,
  };
}

function metricsFor(runs: WorkflowRun[], jobs: Job[]) {
  const byRun = new Map<number, Job[]>();
  for (const j of jobs) byRun.set(j.runId, [...(byRun.get(j.runId) ?? []), j]);
  const selected = runs.filter((r) => byRun.has(r.id));
  return computeMetrics(runs, byRun, findFlakes(selected, byRun));
}

describe("computeMetrics", () => {
  it("counts failures, rate and wasted time of a job that failed twice before passing", () => {
    const runs = [mkRun(1, { runAttempt: 3 }), mkRun(2), mkRun(3), mkRun(4, { status: "in_progress" })];
    const m = metricsFor(runs, [
      job(1, "test", 1, "failure", 0, 10),
      job(1, "test", 2, "failure", 12, 17),
      job(1, "test", 3, "success", 20, 30),
    ]);
    expect(m.jobs).toHaveLength(1);
    const t = m.jobs[0]!;
    // 3 attempts in run 1, one each in runs 2 and 3, none in the unfinished run 4.
    expect(t).toMatchObject({ workflow: "CI", job: "test", executions: 5, flakes: 1, flakyFailures: 2, timeouts: 0 });
    expect(t.rate).toBeCloseTo(0.4);
    expect(t.wastedMs).toBe(15 * 60_000);
    expect(m.totals).toEqual({
      flakes: 1,
      flakyFailures: 2,
      retries: 2,
      wastedMs: 15 * 60_000,
      medianRetryDelayMs: 2.5 * 60_000,
    });
  });

  it("does not count jobs that a re-run of failed jobs copied into the new attempt", () => {
    const runs = [mkRun(1, { runAttempt: 2 })];
    const m = metricsFor(runs, [
      job(1, "lint", 1, "success", 0, 2),
      job(1, "test", 1, "failure", 0, 5),
      { ...job(1, "lint", 2, "success", 0, 2) },
      job(1, "test", 2, "success", 6, 11),
      job(1, "docs", 1, "skipped", 0, 0),
    ]);
    expect(m.jobs.map((j) => [j.job, j.executions])).toEqual([["test", 2]]);
  });

  it("counts one re-run that fixed two jobs as one retry", () => {
    const runs = [mkRun(1, { runAttempt: 2 })];
    const m = metricsFor(runs, [
      job(1, "a", 1, "failure", 0, 4),
      job(1, "b", 1, "failure", 0, 6),
      job(1, "a", 2, "success", 8, 12),
      job(1, "b", 2, "success", 8, 14),
    ]);
    expect(m.totals).toMatchObject({ flakes: 2, flakyFailures: 2, retries: 1, wastedMs: 10 * 60_000 });
    expect(m.totals.medianRetryDelayMs).toBe(3 * 60_000);
    // Sorted by wasted time.
    expect(m.jobs.map((j) => j.job)).toEqual(["b", "a"]);
  });

  it("leaves out a job that only fails after another job of the same attempt failed", () => {
    const runs = [mkRun(1, { runAttempt: 2 }), mkRun(2, { runAttempt: 2 })];
    const m = metricsFor(runs, [
      // Run 1: test fails, the summary job runs after it and fails too.
      job(1, "test", 1, "failure", 0, 10),
      job(1, "all checks passed", 1, "failure", 11, 11),
      job(1, "test", 2, "success", 15, 25),
      job(1, "all checks passed", 2, "success", 26, 26),
      // Run 2: the same, with a cancelled job as the cause.
      job(2, "build", 1, "cancelled", 0, 5),
      job(2, "all checks passed", 1, "failure", 6, 6),
      job(2, "build", 2, "success", 10, 20),
      job(2, "all checks passed", 2, "success", 21, 21),
    ]);
    expect(m.jobs.map((j) => j.job)).toEqual(["test"]);
    expect(m.aggregates.map((j) => [j.job, j.flakyFailures])).toEqual([["all checks passed", 2]]);
    expect(m.totals).toMatchObject({ flakes: 1, flakyFailures: 1, retries: 1, wastedMs: 10 * 60_000 });
  });

  it("leaves out a short summary job even when a job it doesn't wait for still runs", () => {
    const runs = [mkRun(1, { runAttempt: 2 })];
    const m = metricsFor(runs, [
      job(1, "test", 1, "failure", 0, 10),
      job(1, "benchmarks", 1, "success", 0, 30),
      job(1, "all checks passed", 1, "failure", 11, 11.25),
      job(1, "test", 2, "success", 35, 45),
      job(1, "all checks passed", 2, "success", 46, 46.25),
    ]);
    expect(m.aggregates.map((j) => j.job)).toEqual(["all checks passed"]);
  });

  it("keeps a job that waits for its own build while another build has already failed", () => {
    const runs = [mkRun(1, { runAttempt: 2 })];
    const m = metricsFor(runs, [
      job(1, "build linux", 1, "failure", 0, 5),
      job(1, "build mac", 1, "success", 0, 20),
      job(1, "test mac", 1, "failure", 21, 40),
      job(1, "build windows", 1, "success", 0, 60),
      job(1, "test linux", 1, "skipped", 0, 0),
      job(1, "build linux", 2, "success", 65, 70),
      job(1, "test mac", 2, "success", 65, 80),
    ]);
    // "test mac" started after "build linux" failed, but "build windows" was still running.
    expect(m.aggregates).toEqual([]);
    expect(m.jobs.map((j) => j.job)).toEqual(["test mac", "build linux"]);
  });

  it("keeps a job that sometimes fails on its own", () => {
    const runs = [mkRun(1, { runAttempt: 2 }), mkRun(2, { runAttempt: 2 })];
    const m = metricsFor(runs, [
      job(1, "build", 1, "failure", 0, 5),
      job(1, "e2e", 1, "failure", 6, 9),
      job(1, "build", 2, "success", 10, 15),
      job(1, "e2e", 2, "success", 16, 20),
      job(2, "build", 1, "success", 0, 5),
      job(2, "e2e", 1, "failure", 6, 9),
      job(2, "e2e", 2, "success", 10, 14),
    ]);
    expect(m.jobs.map((j) => [j.job, j.flakyFailures])).toEqual([
      ["e2e", 2],
      ["build", 1],
    ]);
    expect(m.aggregates).toEqual([]);
  });

  it("leaves out pull request title and label checks, but not the same names on push", () => {
    const pr = (id: number) => mkRun(id, { runAttempt: 2, event: "pull_request" });
    const m = metricsFor(
      [pr(1), pr(2), mkRun(3, { runAttempt: 2, name: "Labels" })],
      [
        job(1, "pull-request-title-check", 1, "failure", 0, 0.1),
        job(1, "pull-request-title-check", 2, "success", 1, 1.1),
        job(2, "test", 1, "failure", 0, 5),
        job(2, "test", 2, "success", 6, 11),
        job(3, "sync", 1, "failure", 0, 2),
        job(3, "sync", 2, "success", 3, 5),
      ],
    );
    expect(m.prChecks.map((j) => j.job)).toEqual(["pull-request-title-check"]);
    expect(m.jobs.map((j) => j.job)).toEqual(["test", "sync"]);
    expect(m.totals.flakyFailures).toBe(2);
  });

  it("gives no median when there are no flakes", () => {
    const m = metricsFor([mkRun(1)], []);
    expect(m).toEqual({
      jobs: [],
      aggregates: [],
      prChecks: [],
      totals: { flakes: 0, flakyFailures: 0, retries: 0, wastedMs: 0, medianRetryDelayMs: null },
    });
  });
});

describe("metrics on the recorded sandbox", () => {
  // Counted by hand from the Actions tab (attempt by attempt) for 2026-12-09:
  // 7 Flaky runs, 4 of them re-run.
  // test (random): 7 + 3 re-runs = 10 executions, 3 failures of 3 s each.
  // test (slow): 7 + 1 re-run = 8 executions, 1 timeout from 00:53:44 to 00:54:56.
  // test (stable): never failed, so no row.
  // Waits before the retries: 15, 16, 17 and 17 s.
  it("matches the hand count", async () => {
    const fixture = loadFixture("sandbox.json");
    const client = createClient({ token: "t", fetch: fixtureFetch(fixture), warn: () => {}, retryDelayMs: 0 });
    const repo = parseRepo(fixture.repo)!;
    const { runs } = await fetchRuns(client, repo, { since: new Date(fixture.since), until: new Date(fixture.until) });
    const selected = selectRuns(runs);
    const { jobs } = await fetchJobs(client, repo, selected);
    const { timedOut } = await findTimeouts(client, repo, cancelledBeforePass(selected, jobs));
    const m = computeMetrics(runs, jobs, findFlakes(selected, jobs, timedOut));

    expect(m.jobs.map((j) => ({ job: j.job, executions: j.executions, failures: j.flakyFailures, timeouts: j.timeouts, wastedS: j.wastedMs / 1000 }))).toEqual([
      { job: "test (slow)", executions: 8, failures: 1, timeouts: 1, wastedS: 72 },
      { job: "test (random)", executions: 10, failures: 3, timeouts: 0, wastedS: 9 },
    ]);
    expect(m.jobs.map((j) => j.rate)).toEqual([0.125, 0.3]);
    expect(m.aggregates).toEqual([]);
    expect(m.totals).toEqual({ flakes: 4, flakyFailures: 4, retries: 4, wastedMs: 81_000, medianRetryDelayMs: 16_500 });
  });
});
