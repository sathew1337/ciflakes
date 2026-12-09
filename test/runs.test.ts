import { describe, expect, it } from "vitest";
import { createClient } from "../src/github.js";
import { createdFilter, dayWindows, fetchRuns } from "../src/runs.js";
import { fakeRunsApi, makeRuns } from "./helpers.js";

const repo = { owner: "o", repo: "r" };
const client = (fetch: typeof globalThis.fetch) =>
  createClient({ token: "t", fetch, warn: () => {}, retryDelayMs: 0 });

describe("dayWindows", () => {
  it("splits at UTC midnight and keeps partial first and last days", () => {
    const w = dayWindows(new Date("2026-12-01T18:00:00Z"), new Date("2026-12-03T06:00:00Z"));
    expect(w.map(([a, b]) => [new Date(a).toISOString(), new Date(b).toISOString()])).toEqual([
      ["2026-12-01T18:00:00.000Z", "2026-12-02T00:00:00.000Z"],
      ["2026-12-02T00:00:00.000Z", "2026-12-03T00:00:00.000Z"],
      ["2026-12-03T00:00:00.000Z", "2026-12-03T06:00:00.000Z"],
    ]);
  });

  it("returns nothing for an empty period", () => {
    const d = new Date("2026-12-01T00:00:00Z");
    expect(dayWindows(d, d)).toEqual([]);
  });
});

describe("createdFilter", () => {
  it("ends one second before the window end, so windows do not overlap", () => {
    const a = Date.parse("2026-12-01T00:00:00Z");
    const b = Date.parse("2026-12-02T00:00:00Z");
    expect(createdFilter(a, b)).toBe("2026-12-01T00:00:00Z..2026-12-01T23:59:59Z");
  });
});

describe("fetchRuns", () => {
  it("fetches every run over several days, oldest first, without duplicates", async () => {
    // 3 days, one run every 10 minutes: 432 runs, 144 a day (2 pages per day).
    const runs = makeRuns("2026-12-01T00:00:00Z", 432, 600_000);
    const api = fakeRunsApi(runs);
    const result = await fetchRuns(client(api.fetch), repo, {
      since: new Date("2026-12-01T00:00:00Z"),
      until: new Date("2026-12-04T00:00:00Z"),
    });
    expect(result.runs).toHaveLength(432);
    expect(result.runs.map((r) => r.id)).toEqual(runs.map((r) => r.id));
    expect(result.truncated).toBe(false);
    expect(result.requests).toBe(6);
    expect(api.stats.requests).toBe(6);
  });

  it("leaves out runs outside the period", async () => {
    const runs = [
      { id: 1, created_at: "2026-11-30T23:59:59Z" },
      { id: 2, created_at: "2026-12-01T00:00:00Z" },
      { id: 3, created_at: "2026-12-01T11:59:59Z" },
      { id: 4, created_at: "2026-12-01T12:00:00Z" },
    ];
    const api = fakeRunsApi(runs);
    const result = await fetchRuns(client(api.fetch), repo, {
      since: new Date("2026-12-01T00:00:00Z"),
      until: new Date("2026-12-01T12:00:00Z"),
    });
    expect(result.runs.map((r) => r.id)).toEqual([2, 3]);
  });

  it("splits a day with more than 1,000 runs until each part fits", async () => {
    // 2,880 runs in one day, one every 30 s.
    const runs = makeRuns("2026-12-01T00:00:00Z", 2880, 30_000);
    const api = fakeRunsApi(runs);
    const result = await fetchRuns(client(api.fetch), repo, {
      since: new Date("2026-12-01T00:00:00Z"),
      until: new Date("2026-12-02T00:00:00Z"),
    });
    expect(result.runs).toHaveLength(2880);
    expect(new Set(result.runs.map((r) => r.id)).size).toBe(2880);
    expect(result.truncated).toBe(false);
  });

  it("reports truncation when one minute alone has more than 1,000 runs", async () => {
    const runs = makeRuns("2026-12-01T00:00:00Z", 1200, 1); // all in the same second
    const api = fakeRunsApi(runs);
    const result = await fetchRuns(client(api.fetch), repo, {
      since: new Date("2026-12-01T00:00:00Z"),
      until: new Date("2026-12-01T00:01:00Z"),
    });
    expect(result.truncated).toBe(true);
    expect(result.runs).toHaveLength(1000);
  });

  it("never has more than 4 requests in flight", async () => {
    const runs = makeRuns("2026-11-01T00:00:00Z", 3000, 900_000);
    const api = fakeRunsApi(runs);
    await fetchRuns(client(api.fetch), repo, {
      since: new Date("2026-11-01T00:00:00Z"),
      until: new Date("2026-12-01T00:00:00Z"),
    });
    expect(api.stats.maxActive).toBeLessThanOrEqual(4);
    expect(api.stats.maxActive).toBeGreaterThan(1);
  });

  it("reports progress up to the last window", async () => {
    const api = fakeRunsApi(makeRuns("2026-12-01T00:00:00Z", 30, 7_200_000));
    const seen: string[] = [];
    await fetchRuns(client(api.fetch), repo, {
      since: new Date("2026-12-01T00:00:00Z"),
      until: new Date("2026-12-03T12:00:00Z"),
      onProgress: (p) => seen.push(`${p.windowsDone}/${p.windowsTotal}:${p.runs}`),
    });
    expect(seen[0]).toBe("0/3:0");
    expect(seen.at(-1)).toBe("3/3:30");
  });
});
