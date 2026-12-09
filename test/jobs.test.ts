import { describe, expect, it } from "vitest";
import { prepareJobs } from "../src/cache.js";
import { createClient } from "../src/github.js";
import { fetchJobs, selectRuns } from "../src/jobs.js";
import { parseRepo } from "../src/repo.js";
import { fetchRuns, type WorkflowRun } from "../src/runs.js";
import { fixtureFetch, loadFixture } from "./fixture.js";

let nextId = 1;
function run(over: Partial<WorkflowRun>): WorkflowRun {
  return {
    id: nextId++,
    name: "CI",
    workflowId: 1,
    path: ".github/workflows/ci.yml",
    event: "push",
    headSha: "aaa",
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

describe("selectRuns", () => {
  it("picks every re-run run", () => {
    const r = run({ runAttempt: 2 });
    expect(selectRuns([run({}), r])).toEqual([r]);
  });

  it("picks both runs when one commit has a failure and a success", () => {
    const a = run({ conclusion: "failure" });
    const b = run({ conclusion: "success" });
    expect(selectRuns([a, b, run({ headSha: "bbb" })])).toEqual([a, b]);
  });

  it("counts cancelled as bad, because a timeout ends as cancelled", () => {
    const a = run({ conclusion: "cancelled" });
    const b = run({});
    expect(selectRuns([a, b])).toEqual([a, b]);
  });

  it("does not mix events, workflows or commits", () => {
    expect(
      selectRuns([
        run({ conclusion: "failure", event: "push" }),
        run({ event: "pull_request" }),
        run({ conclusion: "failure", workflowId: 2 }),
        run({ conclusion: "failure", headSha: "ccc" }),
      ]),
    ).toEqual([]);
  });

  it("does not fetch jobs for mixed pull_request groups, where rule B doesn't apply", () => {
    expect(selectRuns([run({ event: "pull_request", conclusion: "failure" }), run({ event: "pull_request" })])).toEqual([]);
    const a = run({ event: "schedule", conclusion: "failure" });
    const b = run({ event: "schedule" });
    expect(selectRuns([a, b])).toEqual([a, b]);
  });

  it("skips groups that only passed, only failed, or were skipped", () => {
    expect(
      selectRuns([
        run({}),
        run({}),
        run({ headSha: "f", conclusion: "failure" }),
        run({ headSha: "f", conclusion: "failure" }),
        run({ headSha: "s", conclusion: "skipped" }),
        run({ headSha: "s" }),
      ]),
    ).toEqual([]);
  });
});

describe("prepareJobs", () => {
  const job = (id: number, conclusion: string, completed: string) => ({
    id,
    run_id: 1,
    run_attempt: 1,
    name: "test",
    head_sha: "a",
    status: "completed",
    conclusion,
    completed_at: completed,
    runner_name: "GitHub Actions 12",
    labels: ["ubuntu-latest"],
    steps: [{ number: 1, name: "Run", status: "completed", conclusion, started_at: null, completed_at: null }],
  });

  it("keeps steps only for jobs that did not pass and drops runner details", () => {
    const text = JSON.stringify({ total_count: 2, jobs: [job(1, "success", "2026-11-01T10:00:00Z"), job(2, "failure", "2026-11-01T11:00:00Z")] });
    const jobs = JSON.parse(prepareJobs(text).body).jobs;
    expect(jobs[0].steps).toBeUndefined();
    expect(jobs[1].steps).toHaveLength(1);
    expect(jobs[0].runner_name).toBeUndefined();
  });

  it("is final a week after the last job completed", () => {
    const text = JSON.stringify({ total_count: 2, jobs: [job(1, "success", "2026-11-01T10:00:00Z"), job(2, "failure", "2026-11-01T11:00:00Z")] });
    expect(prepareJobs(text).finalAfter).toBe(Date.parse("2026-11-08T11:00:00Z"));
    const running = JSON.stringify({ total_count: 1, jobs: [{ ...job(1, "success", ""), status: "in_progress" }] });
    expect(prepareJobs(running).finalAfter).toBeNull();
  });
});

async function replay(file: string) {
  const fixture = loadFixture(file);
  const missing: string[] = [];
  const client = createClient({ token: "t", fetch: fixtureFetch(fixture, missing), warn: () => {}, retryDelayMs: 0 });
  const repo = parseRepo(fixture.repo)!;
  const { runs } = await fetchRuns(client, repo, { since: new Date(fixture.since), until: new Date(fixture.until) });
  return { client, repo, runs, missing };
}

describe("fetchJobs on recorded data", () => {
  it("finds the sandbox job that failed on attempt 1 and passed on attempt 2", async () => {
    const { client, repo, runs, missing } = await replay("sandbox.json");
    const selected = selectRuns(runs);
    const { jobs, requests } = await fetchJobs(client, repo, selected);
    expect(missing).toEqual([]);
    expect(selected.every((r) => r.name === "Flaky")).toBe(true);
    expect(requests).toBe(selected.length);

    const flipped = [...jobs.values()].flatMap((js) => {
      const byName = new Map<string, string[]>();
      for (const j of js) byName.set(j.name, [...(byName.get(j.name) ?? []), `${j.runAttempt}:${j.conclusion}`]);
      return [...byName.values()];
    });
    expect(flipped).toContainEqual(["1:failure", "2:success"]);
  });

  it("asks only about re-run runs and mixed groups in the deno day", async () => {
    const { client, repo, runs, missing } = await replay("deno-2026-11-17.json");
    const pr = runs.filter((r) => r.headSha.startsWith("b686fb3") && r.name === "pr");
    const selected = selectRuns(runs);
    expect(selected).toEqual(expect.arrayContaining(pr));
    // The fixture holds jobs only for a few of them; fetch those.
    const ci = runs.find((r) => r.headSha.startsWith("b686fb3") && r.name === "ci")!;
    const { jobs, requests } = await fetchJobs(client, repo, [...pr, ci]);
    expect(missing).toEqual([]);
    expect(jobs.get(ci.id)).toHaveLength(134);
    expect(requests).toBe(2 + 3); // one page each for the pr runs, three for ci
  });

  it("sorts jobs by attempt", async () => {
    const { client, repo, runs } = await replay("sandbox.json");
    const { jobs } = await fetchJobs(client, repo, selectRuns(runs));
    for (const js of jobs.values()) {
      expect(js.map((j) => j.runAttempt)).toEqual([...js.map((j) => j.runAttempt)].sort((a, b) => a - b));
    }
  });
});

describe("debug runs on the recorded sandbox", () => {
  it("does not ask GitHub about jobs of unchanged completed runs a second time", async () => {
    const { capture, tempCacheDir } = await import("./helpers.js");
    const fixture = loadFixture("sandbox.json");
    const sent: Request[] = [];
    const io = {
      fetch: fixtureFetch(fixture, [], sent),
      env: { GITHUB_TOKEN: "t", CIFLAKES_CACHE_DIR: tempCacheDir() },
      now: () => new Date(fixture.until),
    };
    const argv = ["debug", "runs", fixture.repo, "--days", "1", "--verbose"];
    const first = await capture(argv, io);
    expect(first.code).toBe(0);
    const jobsFirst = sent.filter((r) => r.url.includes("/jobs")).length;
    expect(jobsFirst).toBeGreaterThan(0);

    sent.length = 0;
    const second = await capture(argv, io);
    expect(second.stdout).toBe(first.stdout);
    expect(sent.filter((r) => r.url.includes("/jobs"))).toHaveLength(0);
    expect(sent.every((r) => !r.headers.has("x-ciflakes-run-state"))).toBe(true);
  });
});
