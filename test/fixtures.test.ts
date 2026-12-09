import { describe, expect, it } from "vitest";
import { createClient } from "../src/github.js";
import { parseRepo } from "../src/repo.js";
import { fetchRuns } from "../src/runs.js";
import { fixtureFetch, loadFixture, type Fixture } from "./fixture.js";

interface Job {
  id: number;
  run_id: number;
  run_attempt: number;
  name: string;
  conclusion: string | null;
}

function jobsOf(fixture: Fixture, runId: number): Job[] {
  return Object.entries(fixture.responses)
    .filter(([k]) => k.includes(`/actions/runs/${runId}/jobs`))
    .flatMap(([, v]) => (v as { jobs: Job[] }).jobs);
}

async function replay(file: string) {
  const fixture = loadFixture(file);
  const missing: string[] = [];
  const client = createClient({ token: "t", fetch: fixtureFetch(fixture, missing), warn: () => {}, retryDelayMs: 0 });
  const result = await fetchRuns(client, parseRepo(fixture.repo)!, {
    since: new Date(fixture.since),
    until: new Date(fixture.until),
  });
  return { fixture, missing, ...result };
}

describe("recorded sandbox", () => {
  it("replays fetchRuns without the network", async () => {
    const { runs, missing } = await replay("sandbox.json");
    expect(missing).toEqual([]);
    expect(runs.length).toBeGreaterThan(10);
  });

  it("has a run re-run once, whose failed job passed on attempt 2", async () => {
    const { fixture, runs } = await replay("sandbox.json");
    const rerun = runs.find((r) => r.name === "Flaky" && r.runAttempt === 2);
    expect(rerun).toBeDefined();
    const jobs = jobsOf(fixture, rerun!.id);
    const byName = new Map<string, Job[]>();
    for (const j of jobs) byName.set(j.name, [...(byName.get(j.name) ?? []), j]);
    const flipped = [...byName.values()].find(
      (js) => js.some((j) => j.run_attempt === 1 && j.conclusion !== "success") && js.some((j) => j.run_attempt === 2 && j.conclusion === "success"),
    );
    expect(flipped).toBeDefined();
  });

  it("marks a timed out job with an annotation, while its conclusion is cancelled", () => {
    const fixture = loadFixture("sandbox.json");
    const timedOut = Object.entries(fixture.responses).filter(
      ([k, v]) => k.endsWith("/annotations") && JSON.stringify(v).includes("exceeded the maximum execution time"),
    );
    expect(timedOut.length).toBeGreaterThan(0);
    const jobId = Number(timedOut[0]![0].split("/")[5]);
    const job = Object.values(fixture.responses)
      .flatMap((v) => (v as { jobs?: Job[] }).jobs ?? [])
      .find((j) => j.id === jobId);
    expect(job?.conclusion).toBe("cancelled");
  });
});

describe("recorded denoland/deno, 2026-11-17", () => {
  it("replays fetchRuns without the network", async () => {
    const { runs, missing } = await replay("deno-2026-11-17.json");
    expect(missing).toEqual([]);
    expect(runs).toHaveLength(94);
  });

  it("has two runs of one workflow on one commit, one failed and one passed", async () => {
    const { runs } = await replay("deno-2026-11-17.json");
    const pair = runs.filter((r) => r.headSha.startsWith("b686fb3") && r.name === "pr");
    expect(pair.map((r) => r.conclusion).sort()).toEqual(["failure", "success"]);
    expect(new Set(pair.map((r) => `${r.workflowId} ${r.event}`)).size).toBe(1);
  });

  it("has the jobs of both attempts for those runs", async () => {
    const { fixture, runs } = await replay("deno-2026-11-17.json");
    for (const run of runs.filter((r) => r.headSha.startsWith("b686fb3") && r.name === "pr")) {
      const jobs = jobsOf(fixture, run.id);
      expect(new Set(jobs.map((j) => j.run_attempt))).toEqual(new Set([1, 2]));
    }
  });

  it("has a run with more than 50 jobs, recorded in several pages", async () => {
    const { fixture, runs } = await replay("deno-2026-11-17.json");
    const big = runs.find((r) => r.headSha.startsWith("b686fb3") && r.name === "ci")!;
    const pages = Object.keys(fixture.responses).filter((k) => k.includes(`/runs/${big.id}/jobs`));
    expect(pages.length).toBeGreaterThan(1);
    expect(jobsOf(fixture, big.id)).toHaveLength((fixture.responses[pages[0]!] as { total_count: number }).total_count);
  });
});
