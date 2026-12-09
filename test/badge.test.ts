import { describe, expect, it } from "vitest";
import { badgeColor, badgeValue, renderBadge, textWidth } from "../src/badge.js";
import { sampleRuns, totalExecutions } from "../src/executions.js";
import type { Job } from "../src/jobs.js";
import type { WorkflowRun } from "../src/runs.js";
import { capture, tempCacheDir } from "./helpers.js";
import { fixtureFetch, loadFixture } from "./fixture.js";

function run(id: number, workflowId: number, over: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id,
    name: `W${workflowId}`,
    workflowId,
    path: `.github/workflows/w${workflowId}.yml`,
    event: "push",
    headSha: `s${id}`,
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

let nextId = 1;
function job(runId: number, name: string, attempt = 1, conclusion = "success", start = `${nextId}`): Job {
  return {
    id: nextId++,
    runId,
    runAttempt: attempt,
    name,
    workflowName: "W",
    headSha: "s",
    status: "completed",
    conclusion,
    startedAt: `2026-12-01T00:00:${start.padStart(2, "0")}Z`,
    completedAt: `2026-12-01T00:01:${start.padStart(2, "0")}Z`,
    htmlUrl: null,
  };
}

describe("badgeColor", () => {
  it.each([
    [0, "#4c1"],
    [0.0099, "#4c1"],
    [0.01, "#dfb317"],
    [0.05, "#dfb317"],
    [0.0501, "#e05d44"],
    [null, "#9f9f9f"],
  ])("%s gives %s", (rate, color) => {
    expect(badgeColor(rate)).toBe(color);
  });
});

describe("badgeValue", () => {
  it.each([
    [0.004, "0.4%"],
    [0.00953, "0.95%"],
    [0.0101, "1.0%"],
    [0.0503, "5.03%"],
    [0.04996, "5.0%"],
    [0.0002, "<0.1%"],
    [0, "0%"],
    [null, "no data"],
  ])("%s shows as %s", (rate, value) => {
    expect(badgeValue(rate)).toBe(value);
  });
});

describe("renderBadge", () => {
  it("draws a label and a coloured value that screen readers can read", () => {
    const svg = renderBadge({ rate: 0.004 });
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="\d+" height="20" role="img" aria-label="flaky CI: 0\.4%">/);
    expect(svg).toContain("<title>flaky CI: 0.4%</title>");
    expect(svg).toContain('fill="#4c1"');
    expect(svg.match(/>flaky CI</g)).toHaveLength(2);
    expect(svg.match(/>0\.4%</g)).toHaveLength(2);
  });

  it("is as wide as its two parts, and wider for longer text", () => {
    const width = (svg: string) => Number(/width="(\d+)"/.exec(svg)![1]);
    expect(width(renderBadge({ rate: 0.25 }))).toBeGreaterThan(width(renderBadge({ rate: 0.004 })) - 1);
    expect(width(renderBadge({ rate: null }))).toBeGreaterThan(width(renderBadge({ rate: 0 })));
    expect(textWidth("0%")).toBeLessThan(textWidth("12.5%"));
  });

  it("says when there is no data, in grey", () => {
    const svg = renderBadge({ rate: null });
    expect(svg).toContain('aria-label="flaky CI: no data"');
    expect(svg).toContain('fill="#9f9f9f"');
  });

  it("escapes the label", () => {
    expect(renderBadge({ rate: 0, label: 'a<b & "c"' })).toContain("a&lt;b &amp; &quot;c&quot;");
  });
});

describe("totalExecutions", () => {
  it("counts fetched runs exactly and other runs as a typical run of their workflow", () => {
    const runs = [run(1, 1, { runAttempt: 2 }), run(2, 1), run(3, 1), run(4, 2), run(5, 2), run(6, 2, { status: "in_progress" })];
    const fetched = new Map([
      [1, [job(1, "a"), job(1, "b"), job(1, "c", 1, "failure"), job(1, "c", 2), job(1, "d", 1, "skipped")]],
    ]);
    // Workflow 2 has no fetched run, so its latest completed run is the sample.
    expect(sampleRuns(runs, fetched).map((r) => r.id)).toEqual([5]);
    const samples = new Map([[5, [job(5, "x"), job(5, "y")]]]);
    // Workflow 1: 4 executions in run 1, and 3 for each of runs 2 and 3.
    // Workflow 2: 2 for each of runs 4 and 5; run 6 has not finished.
    expect(totalExecutions(runs, fetched, samples)).toBe(4 + 2 * 3 + 2 * 2);
  });

  it("does not count copies of passed jobs that a re-run puts in the next attempt", () => {
    const runs = [run(1, 1, { runAttempt: 2 })];
    const a1 = job(1, "a", 1, "success", "10");
    const copy = { ...job(1, "a", 2, "success", "10"), startedAt: a1.startedAt, completedAt: a1.completedAt };
    expect(totalExecutions(runs, new Map([[1, [a1, job(1, "b", 1, "failure"), copy, job(1, "b", 2)]]]), new Map())).toBe(3);
  });

  it("counts runs whose jobs were all skipped as none, and never samples them", () => {
    const runs = [run(1, 1, { conclusion: "skipped" }), run(2, 1), run(3, 1, { conclusion: "skipped" })];
    expect(sampleRuns(runs, new Map()).map((r) => r.id)).toEqual([2]);
    expect(totalExecutions(runs, new Map(), new Map([[2, [job(2, "rerun")]]]))).toBe(1);
  });
});

describe("--badge on the recorded sandbox", () => {
  const fixture = loadFixture("sandbox.json");
  const sandbox = (...args: string[]) => {
    const files = new Map<string, string>();
    const result = capture([fixture.repo, "--days", "1", ...args], {
      fetch: fixtureFetch(fixture),
      homedir: tempCacheDir,
      now: () => new Date(fixture.until),
      env: { GITHUB_TOKEN: "t" },
      writeFile: async (path, data) => void files.set(path, data),
    });
    return result.then((r) => ({ ...r, files }));
  };

  it("writes the badge and still prints the report", async () => {
    const r = await sandbox("--badge", "flaky.svg");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("4 flaky failures in 2 jobs");
    // Flaky: 4 re-run runs with 4 executions each and 3 more runs with 3 jobs.
    // Rerun failed: 4 runs that re-ran something, 7 that skipped their job.
    expect(r.stderr).toBe("Wrote flaky.svg: 13.8% of 29 job executions were flaky failures (red).\n");
    const svg = r.files.get("flaky.svg")!;
    expect(svg).toContain('aria-label="flaky CI: 13.8%"');
    expect(svg).toContain('fill="#e05d44"');
  });

  it("refuses an empty file name", async () => {
    const r = await capture(["o/r", "--badge="], { env: { GITHUB_TOKEN: "t" } });
    expect(r.code).toBe(2);
    expect(r.stderr).toBe("--badge needs a file name.\n");
  });
});
