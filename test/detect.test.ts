import { describe, expect, it } from "vitest";
import { cancelledBeforePass, findFlakes, findSameRunFlakes, findTimeouts } from "../src/detect.js";
import { createClient } from "../src/github.js";
import { fetchJobs, selectRuns, type Job } from "../src/jobs.js";
import { parseRepo } from "../src/repo.js";
import { fetchRuns, type WorkflowRun } from "../src/runs.js";
import { fixtureFetch, loadFixture } from "./fixture.js";

const run: WorkflowRun = {
  id: 1,
  name: "CI",
  workflowId: 1,
  path: ".github/workflows/ci.yml",
  event: "push",
  headSha: "aaa",
  headBranch: "main",
  runAttempt: 3,
  status: "completed",
  conclusion: "success",
  createdAt: "2026-12-01T00:00:00Z",
  runStartedAt: null,
  updatedAt: "2026-12-01T01:00:00Z",
  htmlUrl: "",
};

let nextId = 100;
function job(name: string, attempt: number, conclusion: string): Job {
  return {
    id: nextId++,
    runId: 1,
    runAttempt: attempt,
    name,
    workflowName: "CI",
    headSha: "aaa",
    status: "completed",
    conclusion,
    startedAt: null,
    completedAt: null,
    htmlUrl: null,
  };
}

const summary = (flakes: ReturnType<typeof findSameRunFlakes>) =>
  flakes.map((f) => `${f.jobName}: ${f.failed.map((j) => j.runAttempt).join(",")} -> ${f.passed.runAttempt}`);

describe("rule A: re-run in the same run", () => {
  it("a job that failed and passed on re-run is flaky", () => {
    const jobs = [job("test", 1, "failure"), job("lint", 1, "success"), job("test", 2, "success")];
    expect(summary(findSameRunFlakes(run, jobs))).toEqual(["test: 1 -> 2"]);
  });

  it("two failures and then a pass give one flake with two failed attempts", () => {
    const jobs = [job("test", 1, "failure"), job("test", 2, "failure"), job("test", 3, "success")];
    const flakes = findSameRunFlakes(run, jobs);
    expect(summary(flakes)).toEqual(["test: 1,2 -> 3"]);
    expect(flakes[0]!.timeouts).toBe(0);
  });

  it("keeps matrix jobs apart even though they share a base name", () => {
    const jobs = [
      job("test (ubuntu-latest)", 1, "failure"),
      job("test (windows-latest)", 1, "success"),
      job("test (ubuntu-latest)", 2, "failure"),
      job("test (windows-latest)", 2, "success"),
      job("test (macos-latest)", 1, "failure"),
      job("test (macos-latest)", 2, "success"),
    ];
    expect(summary(findSameRunFlakes(run, jobs))).toEqual(["test (macos-latest): 1 -> 2"]);
  });

  it("a cancelled job does not count", () => {
    const jobs = [job("test", 1, "cancelled"), job("test", 2, "success")];
    expect(findSameRunFlakes(run, jobs)).toEqual([]);
  });

  it("a cancelled job stopped by timeout-minutes counts", () => {
    const cancelled = job("test", 1, "cancelled");
    const jobs = [cancelled, job("test", 2, "success")];
    const flakes = findSameRunFlakes(run, jobs, new Set([cancelled.id]));
    expect(summary(flakes)).toEqual(["test: 1 -> 2"]);
    expect(flakes[0]!.timeouts).toBe(1);
  });

  it("a job that fails in every attempt is a real failure, not flaky", () => {
    const jobs = [job("test", 1, "failure"), job("test", 2, "failure"), job("test", 3, "failure")];
    expect(findSameRunFlakes(run, jobs)).toEqual([]);
  });
});

describe("rule A, edge cases", () => {
  it("counts the old timed_out conclusion as a timeout", () => {
    const flakes = findSameRunFlakes(run, [job("t", 1, "timed_out"), job("t", 2, "success")]);
    expect(flakes[0]!.timeouts).toBe(1);
  });

  it("ignores skipped jobs and startup failures", () => {
    const jobs = [job("a", 1, "skipped"), job("a", 2, "success"), job("b", 1, "startup_failure"), job("b", 2, "success")];
    expect(findSameRunFlakes(run, jobs)).toEqual([]);
  });

  it("a pass then a failure is not flaky", () => {
    expect(findSameRunFlakes(run, [job("t", 1, "success"), job("t", 2, "failure")])).toEqual([]);
  });

  it("a manual cancel between a failure and a pass keeps the failure", () => {
    const jobs = [job("t", 1, "failure"), job("t", 2, "cancelled"), job("t", 3, "success")];
    expect(summary(findSameRunFlakes(run, jobs))).toEqual(["t: 1 -> 3"]);
  });

  it("does not pair a cancel in one run with a pass in another run", () => {
    const cancelled = job("t", 1, "cancelled");
    const other = { ...job("t", 2, "success"), runId: 2 };
    // Run 2 is a different commit, so the pass there says nothing about run 1.
    const run2 = { ...run, id: 2, headSha: "bbb" };
    expect(cancelledBeforePass([run, run2], new Map([[1, [cancelled]], [2, [other]]]))).toEqual([]);
    const failed = job("u", 1, "failure");
    const passedElsewhere = { ...job("u", 2, "success"), runId: 2 };
    expect(findSameRunFlakes(run, [failed, passedElsewhere])).toEqual([]);
  });

  it("asks about annotations only for cancelled jobs that later passed", () => {
    const a = job("a", 1, "cancelled");
    const jobs = [a, job("a", 2, "success"), job("b", 1, "cancelled"), job("b", 2, "failure"), job("c", 1, "cancelled")];
    expect(cancelledBeforePass([run], new Map([[run.id, jobs]]))).toEqual([a]);
  });
});

describe("rule A on recorded data", () => {
  async function load(file: string) {
    const fixture = loadFixture(file);
    const missing: string[] = [];
    const client = createClient({ token: "t", fetch: fixtureFetch(fixture, missing), warn: () => {}, retryDelayMs: 0 });
    const repo = parseRepo(fixture.repo)!;
    const { runs } = await fetchRuns(client, repo, { since: new Date(fixture.since), until: new Date(fixture.until) });
    return { client, repo, runs, missing };
  }

  it("finds the three failed and one timed out job in the sandbox", async () => {
    const { client, repo, runs, missing } = await load("sandbox.json");
    const selected = selectRuns(runs);
    const { jobs } = await fetchJobs(client, repo, selected);
    const { timedOut, requests } = await findTimeouts(client, repo, cancelledBeforePass(selected, jobs));
    expect(requests).toBe(1);
    const flakes = selected.flatMap((r) => findSameRunFlakes(r, jobs.get(r.id) ?? [], timedOut));
    expect(missing).toEqual([]);
    expect(flakes.map((f) => `${f.jobName} ${f.timeouts}`).sort()).toEqual([
      "test (random) 0",
      "test (random) 0",
      "test (random) 0",
      "test (slow) 1",
    ]);
  });

  it("finds re-run flakes in the recorded deno runs", async () => {
    const { client, repo, runs } = await load("deno-2026-11-17.json");
    const pr = runs.filter((r) => r.headSha.startsWith("b686fb3") && r.name === "pr");
    const { jobs } = await fetchJobs(client, repo, pr);
    const flakes = pr.flatMap((r) => findSameRunFlakes(r, jobs.get(r.id) ?? []));
    // Both "pr" runs were re-run; only a job that failed and then passed counts.
    for (const f of flakes) {
      expect(f.failed.every((j) => j.runAttempt < f.passed.runAttempt)).toBe(true);
      expect(f.passed.conclusion).toBe("success");
    }
    const failedRun = pr.find((r) => r.conclusion === "failure")!;
    const lastAttemptFailures = (jobs.get(failedRun.id) ?? []).filter((j) => j.runAttempt === 2 && j.conclusion === "failure");
    expect(lastAttemptFailures.length).toBeGreaterThan(0);
    for (const j of lastAttemptFailures) expect(flakes.some((f) => f.jobName === j.name && f.run.id === failedRun.id)).toBe(false);
  });
});

describe("rule B: different runs on the same commit", () => {
  const mkRun = (id: number, over: Partial<WorkflowRun> = {}): WorkflowRun => ({
    ...run,
    id,
    runAttempt: 1,
    createdAt: `2026-12-01T0${id}:00:00Z`,
    ...over,
  });
  const jobIn = (r: WorkflowRun, name: string, attempt: number, conclusion: string): Job => ({
    ...job(name, attempt, conclusion),
    runId: r.id,
  });
  const detect = (runs: WorkflowRun[], jobs: Job[], timedOut = new Set<number>()) =>
    findFlakes(
      runs,
      new Map(runs.map((r) => [r.id, jobs.filter((j) => j.runId === r.id)])),
      timedOut,
    ).map((f) => `${f.rule} ${f.jobName}: ${f.failed.map((j) => `${j.runId}.${j.runAttempt}`).join(",")} -> ${f.passed.runId}.${f.passed.runAttempt}`);

  it("a job that failed in one run and passed in a later run of the same push is flaky", () => {
    const r1 = mkRun(1);
    const r2 = mkRun(2);
    expect(detect([r1, r2], [jobIn(r1, "test", 1, "failure"), jobIn(r2, "test", 1, "success")])).toEqual([
      "cross-run test: 1.1 -> 2.1",
    ]);
  });

  it("orders runs by creation time, not by list order", () => {
    const r1 = mkRun(1);
    const r2 = mkRun(2);
    expect(detect([r2, r1], [jobIn(r2, "test", 1, "failure"), jobIn(r1, "test", 1, "success")])).toEqual([]);
  });

  it("push and pull_request on the same commit are not flaky", () => {
    const push = mkRun(1, { event: "push" });
    const pr = mkRun(2, { event: "pull_request" });
    expect(detect([push, pr], [jobIn(push, "test", 1, "failure"), jobIn(pr, "test", 1, "success")])).toEqual([]);
  });

  it("does not mix workflows", () => {
    const a = mkRun(1, { workflowId: 1 });
    const b = mkRun(2, { workflowId: 2 });
    expect(detect([a, b], [jobIn(a, "test", 1, "failure"), jobIn(b, "test", 1, "success")])).toEqual([]);
  });

  it("does not apply to pull_request runs, whose title, labels or base may have changed", () => {
    const r1 = mkRun(1, { event: "pull_request" });
    const r2 = mkRun(2, { event: "pull_request" });
    expect(detect([r1, r2], [jobIn(r1, "lint title", 1, "failure"), jobIn(r2, "lint title", 1, "success")])).toEqual([]);
  });

  it("counts a case caught by both rules once", () => {
    const r1 = mkRun(1);
    const r2 = mkRun(2, { runAttempt: 2 });
    const jobs = [jobIn(r1, "test", 1, "failure"), jobIn(r2, "test", 1, "failure"), jobIn(r2, "test", 2, "success")];
    expect(detect([r1, r2], jobs)).toEqual(["same-run test: 1.1,2.1 -> 2.2"]);
  });

  it("a pass followed by a failure in a later run is not flaky", () => {
    const r1 = mkRun(1);
    const r2 = mkRun(2);
    expect(detect([r1, r2], [jobIn(r1, "test", 1, "success"), jobIn(r2, "test", 1, "failure")])).toEqual([]);
  });

  it("checks annotations of a cancel in one run that a later run passed", () => {
    const r1 = mkRun(1);
    const r2 = mkRun(2);
    const cancelled = jobIn(r1, "test", 1, "cancelled");
    const jobs = [cancelled, jobIn(r2, "test", 1, "success")];
    const map = new Map([[1, [jobs[0]!]], [2, [jobs[1]!]]]);
    expect(cancelledBeforePass([r1, r2], map)).toEqual([cancelled]);
    expect(detect([r1, r2], jobs)).toEqual([]);
    expect(detect([r1, r2], jobs, new Set([cancelled.id]))).toEqual(["cross-run test: 1.1 -> 2.1"]);
  });

  it("does not flag the recorded deno PR title check, which passed after the title changed", async () => {
    const fixture = loadFixture("deno-2026-11-17.json");
    const client = createClient({ token: "t", fetch: fixtureFetch(fixture), warn: () => {}, retryDelayMs: 0 });
    const repo = parseRepo(fixture.repo)!;
    const { runs } = await fetchRuns(client, repo, { since: new Date(fixture.since), until: new Date(fixture.until) });
    const pair = runs.filter((r) => r.headSha.startsWith("b686fb3") && r.name === "pr");
    const { jobs } = await fetchJobs(client, repo, pair);
    expect(findFlakes(pair, jobs)).toEqual([]);
  });
});
