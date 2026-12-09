import { describe, expect, it } from "vitest";
import { cancelledBeforePass, findSameRunFlakes, findTimeouts } from "../src/detect.js";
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
    expect(cancelledBeforePass([cancelled, other])).toEqual([]);
    const failed = job("u", 1, "failure");
    const passedElsewhere = { ...job("u", 2, "success"), runId: 2 };
    expect(findSameRunFlakes(run, [failed, passedElsewhere])).toEqual([]);
  });

  it("asks about annotations only for cancelled jobs that later passed", () => {
    const a = job("a", 1, "cancelled");
    const jobs = [a, job("a", 2, "success"), job("b", 1, "cancelled"), job("b", 2, "failure"), job("c", 1, "cancelled")];
    expect(cancelledBeforePass(jobs)).toEqual([a]);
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
    const all = [...jobs.values()].flat();
    const { timedOut, requests } = await findTimeouts(client, repo, cancelledBeforePass(all));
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
