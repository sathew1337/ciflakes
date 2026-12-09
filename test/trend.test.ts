import { describe, expect, it } from "vitest";
import type { Metrics } from "../src/metrics.js";
import { renderJson, renderMarkdown, renderReport, wastedChange, type PreviousPeriod } from "../src/report.js";
import { capture, tempCacheDir } from "./helpers.js";
import { fixtureFetch, loadFixture } from "./fixture.js";

const MIN = 60_000;
const prev = (wastedMin: number, runs = 100): PreviousPeriod => ({
  since: new Date("2026-11-01T00:00:00Z"),
  until: new Date("2026-12-01T00:00:00Z"),
  runs,
  flakyFailures: wastedMin > 0 ? 5 : 0,
  wastedMs: wastedMin * MIN,
});

function metrics(wastedMin: number): Metrics {
  const jobs =
    wastedMin > 0
      ? [
          {
            workflowId: 1,
            workflow: "CI",
            job: "test",
            executions: 100,
            flakes: 2,
            flakyFailures: 2,
            rate: 0.02,
            timeouts: 0,
            wastedMs: wastedMin * MIN,
            lastFailureUrl: null,
            lastFailureAt: null,
          },
        ]
      : [];
  return {
    jobs,
    aggregates: [],
    prChecks: [],
    totals: { flakes: jobs.length * 2, flakyFailures: jobs.length * 2, retries: jobs.length * 2, wastedMs: wastedMin * MIN, medianRetryDelayMs: jobs.length ? MIN : null },
  };
}

const report = (nowMin: number, previous: PreviousPeriod | null) =>
  renderReport({ repo: "acme/app", days: 30, runs: 100, metrics: metrics(nowMin), previous }, { color: false });

describe("wastedChange", () => {
  it.each([
    [143, 100, 43],
    [80, 100, -20],
    [0, 100, -100],
    [100.4, 100, 0],
  ])("%d min now, %d min before: %d%%", (now, before, change) => {
    expect(wastedChange(now * MIN, prev(before))).toBe(change);
  });

  it("has nothing to compare with when the previous period wasted nothing or had no runs", () => {
    expect(wastedChange(10 * MIN, prev(0))).toBeNull();
    expect(wastedChange(10 * MIN, prev(5, 0))).toBeNull();
  });
});

describe("the trend sentence", () => {
  it("says how wasted time changed", () => {
    expect(report(143, prev(100))).toContain("Wasted time is up 43% on the previous 30 days (1h 40m).\n");
    expect(report(80, prev(100))).toContain("Wasted time is down 20% on the previous 30 days (1h 40m).\n");
    expect(report(100, prev(100))).toContain("Wasted time is about the same as in the previous 30 days (1h 40m).\n");
  });

  it("does not make up a percentage when there is nothing to compare with", () => {
    expect(report(10, prev(0))).toContain("No flaky failures in the previous 30 days.\n");
    expect(report(10, prev(0, 0))).toContain("No runs in the previous 30 days to compare with.\n");
    expect(report(0, prev(0))).toContain("No wasted time in the previous 30 days either.\n");
    expect(report(0, prev(50))).toContain("Wasted time is down 100% on the previous 30 days (50m).\n");
  });

  it("is left out when the previous period is unknown", () => {
    expect(report(10, null)).not.toMatch(/previous/);
    expect(report(0, null)).not.toMatch(/previous/);
  });

  it("is in the Markdown and the JSON", () => {
    const input = { repo: "acme/app", days: 30, runs: 100, metrics: metrics(143), previous: prev(100), minReruns: 1 };
    expect(renderMarkdown(input)).toContain("Wasted time is **up 43%** on the previous 30 days (1h 40m).");
    const json = JSON.parse(renderJson({ ...input, since: new Date(), until: new Date() }));
    expect(json.previous).toEqual({
      since: "2026-11-01T00:00:00.000Z",
      until: "2026-12-01T00:00:00.000Z",
      runs: 100,
      flakyFailures: 5,
      wastedSeconds: 6000,
      wastedChangePercent: 43,
    });
  });
});

describe("the previous period on the recorded sandbox", () => {
  // The sandbox recording covers 2026-12-09. Asking on 2026-12-11 for one day
  // makes 2026-12-10 the current period, which had no runs, and 2026-12-09
  // the previous one.
  const fixture = loadFixture("sandbox.json");
  const recorded = fixtureFetch(fixture);
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(new Request(input, init).url);
    if (url.pathname.endsWith("/actions/runs") && url.searchParams.get("created")?.startsWith("2026-12-10")) {
      return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), {
        headers: { "content-type": "application/json" },
      });
    }
    return recorded(input, init);
  };
  const ask = (home: string, ...args: string[]) =>
    capture([fixture.repo, "--days", "1", ...args], {
      fetch,
      homedir: () => home,
      env: { GITHUB_TOKEN: "t" },
      now: () => new Date("2026-12-11T00:00:00Z"),
    });

  it("is read from the cache when an earlier run left it there", async () => {
    const home = tempCacheDir();
    // The day before, the same command filled the cache with 2026-12-09.
    await capture([fixture.repo, "--days", "1"], {
      fetch,
      homedir: () => home,
      env: { GITHUB_TOKEN: "t" },
      now: () => new Date("2026-12-10T00:00:00Z"),
    });
    const r = await ask(home);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("No workflow runs in the last 1 day.");
    expect(r.stdout).toContain("Wasted time is down 100% on the previous 1 day (1m 21s).");
  });

  it("is not shown when the cache doesn't have it, and nothing is fetched for it", async () => {
    const sent: string[] = [];
    const counting: typeof globalThis.fetch = (input, init) => {
      sent.push(new Request(input, init).url);
      return fetch(input, init);
    };
    const r = await capture([fixture.repo, "--days", "1"], {
      fetch: counting,
      homedir: tempCacheDir,
      env: { GITHUB_TOKEN: "t" },
      now: () => new Date("2026-12-11T00:00:00Z"),
    });
    expect(r.stdout).not.toMatch(/previous/);
    expect(sent.every((u) => u.includes("created=2026-12-10"))).toBe(true);
  });

  it("is fetched with --trend", async () => {
    const r = await ask(tempCacheDir(), "--trend");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Wasted time is down 100% on the previous 1 day (1m 21s).");
    const json = JSON.parse((await ask(tempCacheDir(), "--trend", "--json")).stdout);
    expect(json.previous).toMatchObject({ runs: 18, flakyFailures: 4, wastedSeconds: 81, wastedChangePercent: -100 });
  });

  it("compares the recorded day with a day that had no runs", async () => {
    const r = await capture([fixture.repo, "--days", "1", "--trend"], {
      fetch: async (input, init) => {
        const url = new URL(new Request(input, init).url);
        if (url.pathname.endsWith("/actions/runs") && url.searchParams.get("created")?.startsWith("2026-12-08")) {
          return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), {
            headers: { "content-type": "application/json" },
          });
        }
        return recorded(input, init);
      },
      homedir: tempCacheDir,
      env: { GITHUB_TOKEN: "t" },
      now: () => new Date(fixture.until),
    });
    expect(r.stdout).toContain("4 flaky failures in 2 jobs");
    expect(r.stdout).toContain("No runs in the previous 1 day to compare with.");
  });
});
