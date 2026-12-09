import { describe, expect, it } from "vitest";
import { capture, fakeRunsApi, makeRuns } from "./helpers.js";

const now = () => new Date("2026-12-04T00:00:00Z");

describe("debug runs", () => {
  it("prints the run count for the period", async () => {
    const runs = makeRuns("2026-12-01T00:00:00Z", 72, 3_600_000);
    runs[71]!.status = "in_progress";
    const api = fakeRunsApi(runs);
    const r = await capture(["debug", "runs", "o/r", "--days", "3"], { fetch: api.fetch, now, env: { GITHUB_TOKEN: "t" } });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("repo: o/r\n");
    expect(r.stdout).toContain("period: 2026-12-01T00:00:00.000Z .. 2026-12-04T00:00:00.000Z\n");
    expect(r.stdout).toContain("runs: 72 (1 not completed)\n");
    expect(r.stdout).toContain("runs with re-runs or mixed results: 0\n");
    expect(r.stdout).toContain("requests: 3 for runs, 0 for jobs (0% of the run count), 0 for annotations\n");
    expect(r.stdout).toContain("flakes: 0 in 0 runs (0 re-run in the same run, 0 in a later run), 0 of them timeouts\n");
    expect(r.stdout).toContain(
      "counted: 0 flakes, 0 flaky failures, 0 retries, 0.0 min wasted, median wait before a retry -\n" +
        "left out as summary jobs: 0\n" +
        "left out as pull request checks: 0\n",
    );
    expect(r.stderr).toBe("");
  });

  it("draws progress on stderr only for a terminal", async () => {
    const api = fakeRunsApi(makeRuns("2026-12-03T00:00:00Z", 5, 60_000));
    const r = await capture(["debug", "runs", "o/r", "--days", "1"], {
      fetch: api.fetch,
      now,
      env: { GITHUB_TOKEN: "t" },
      isTTY: true,
    });
    expect(r.stderr).toContain("Fetching runs: 1/1 periods, 5 runs");
  });

  it.each(["0", "401", "abc", "1.5", "-3"])("rejects --days %s", async (days) => {
    const r = await capture(["debug", "runs", "o/r", `--days=${days}`], { env: { GITHUB_TOKEN: "t" } });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--days must be a whole number from 1 to 400.");
  });

  it("asks for a repository", async () => {
    const r = await capture(["debug", "runs"], { env: { GITHUB_TOKEN: "t" } });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("Usage: ciflakes debug runs <owner/repo>");
  });
});
