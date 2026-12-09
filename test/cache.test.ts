import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cacheDir, createCachedFetch, entryPath, prepareRuns } from "../src/cache.js";
import { capture, tempCacheDir } from "./helpers.js";

interface Seen {
  url: string;
  ifNoneMatch: string | null;
}

/** A server that answers 304 when If-None-Match matches the current ETag. */
function etagServer(state: { body: unknown; etag: string }, seen: Seen[] = []) {
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const inm = req.headers.get("if-none-match");
    seen.push({ url: req.url, ifNoneMatch: inm });
    if (inm === state.etag) return new Response(null, { status: 304, headers: { etag: state.etag } });
    return new Response(JSON.stringify(state.body), {
      status: 200,
      headers: { "content-type": "application/json", etag: state.etag },
    });
  };
  return { fetch, seen };
}

const run = (id: number, created: string, status = "completed") => ({
  id,
  name: "CI",
  workflow_id: 1,
  event: "push",
  head_sha: "abc",
  head_branch: "main",
  run_attempt: 1,
  status,
  conclusion: status === "completed" ? "success" : null,
  created_at: created,
  updated_at: created,
  html_url: `https://github.com/o/r/actions/runs/${id}`,
  repository: { full_name: "o/r", description: "x".repeat(2000) },
  head_repository: { full_name: "fork/r", owner: { login: "fork" } },
  head_commit: { message: "m".repeat(2000) },
});

const OLD_DAY = "https://api.github.com/repos/o/r/actions/runs?created=2026-11-01T00%3A00%3A00Z..2026-11-01T23%3A59%3A59Z&per_page=100&page=1";
const TODAY = "https://api.github.com/repos/o/r/actions/runs?created=2026-12-09T00%3A00%3A00Z..2026-12-09T23%3A59%3A59Z&per_page=100&page=1";
const now = () => new Date("2026-12-09T12:00:00Z");

describe("cacheDir", () => {
  it("prefers CIFLAKES_CACHE_DIR, then XDG_CACHE_HOME, then ~/.cache", () => {
    const home = () => "/home/u";
    expect(cacheDir({ CIFLAKES_CACHE_DIR: "/c", XDG_CACHE_HOME: "/x" }, home)).toBe("/c");
    expect(cacheDir({ XDG_CACHE_HOME: "/x" }, home)).toBe(join("/x", "ciflakes"));
    expect(cacheDir({}, home)).toBe(join("/home/u", ".cache", "ciflakes"));
  });
});

describe("entryPath", () => {
  it("stores repository URLs per repository and skips the rest", () => {
    expect(entryPath("/c", new URL("https://api.github.com/rate_limit"))).toBeUndefined();
    const p = entryPath("/c", new URL(TODAY))!;
    expect(p.startsWith(join("/c", "o", "r"))).toBe(true);
    expect(p.endsWith(".json.gz")).toBe(true);
  });

  it("gives different URLs different files", () => {
    expect(entryPath("/c", new URL(TODAY))).not.toBe(entryPath("/c", new URL(OLD_DAY)));
  });
});

describe("prepareRuns", () => {
  it("drops the large fields and keeps what ciflakes reads", () => {
    const text = JSON.stringify({ total_count: 1, workflow_runs: [run(1, "2026-11-01T10:00:00Z")] });
    const { body } = prepareRuns(new URL(OLD_DAY), text);
    const r = JSON.parse(body).workflow_runs[0];
    expect(r.repository).toBeUndefined();
    expect(r.head_commit).toBeUndefined();
    expect(r.head_repository).toEqual({ full_name: "fork/r" });
    expect(r.head_sha).toBe("abc");
    expect(body.length).toBeLessThan(text.length / 5);
  });

  it("is final a week after the window ends, only if every run is completed", () => {
    const done = JSON.stringify({ total_count: 1, workflow_runs: [run(1, "2026-11-01T10:00:00Z")] });
    const busy = JSON.stringify({ total_count: 1, workflow_runs: [run(1, "2026-11-01T10:00:00Z", "in_progress")] });
    expect(prepareRuns(new URL(OLD_DAY), done).finalAfter).toBe(Date.parse("2026-11-08T23:59:59Z"));
    expect(prepareRuns(new URL(OLD_DAY), busy).finalAfter).toBeNull();
  });
});

describe("createCachedFetch", () => {
  it("revalidates with If-None-Match and uses the stored body on 304", async () => {
    const state = { body: { total_count: 1, workflow_runs: [run(1, "2026-12-09T10:00:00Z")] }, etag: '"v1"' };
    const server = etagServer(state);
    const dir = tempCacheDir();
    const first = createCachedFetch({ dir, fetch: server.fetch, now });
    await (await first.fetch(TODAY)).json();
    const second = createCachedFetch({ dir, fetch: server.fetch, now });
    const data = await (await second.fetch(TODAY)).json();

    expect(server.seen.map((s) => s.ifNoneMatch)).toEqual([null, '"v1"']);
    expect(data.workflow_runs[0].id).toBe(1);
    expect(first.stats).toEqual({ fresh: 0, revalidated: 0, downloaded: 1, missed: 0 });
    expect(second.stats).toEqual({ fresh: 0, revalidated: 1, downloaded: 0, missed: 0 });
  });

  it("gives cached responses their URL, which Octokit's paginate reads", async () => {
    const server = etagServer({ body: { total_count: 0, workflow_runs: [] }, etag: '"v1"' });
    const dir = tempCacheDir();
    expect((await createCachedFetch({ dir, fetch: server.fetch, now }).fetch(TODAY)).url).toBe(TODAY);
    expect((await createCachedFetch({ dir, fetch: server.fetch, now }).fetch(TODAY)).url).toBe(TODAY);
  });

  it("downloads and stores the new body when the ETag changes", async () => {
    const state = { body: { total_count: 1, workflow_runs: [run(1, "2026-12-09T10:00:00Z")] }, etag: '"v1"' };
    const server = etagServer(state);
    const dir = tempCacheDir();
    await createCachedFetch({ dir, fetch: server.fetch, now }).fetch(TODAY);
    state.body = { total_count: 2, workflow_runs: [run(2, "2026-12-09T11:00:00Z"), run(1, "2026-12-09T10:00:00Z")] };
    state.etag = '"v2"';
    const second = createCachedFetch({ dir, fetch: server.fetch, now });
    expect((await (await second.fetch(TODAY)).json()).total_count).toBe(2);
    const third = createCachedFetch({ dir, fetch: server.fetch, now });
    expect((await (await third.fetch(TODAY)).json()).total_count).toBe(2);
    expect(third.stats.revalidated).toBe(1);
  });

  it("does not ask GitHub again for a final window", async () => {
    const state = { body: { total_count: 1, workflow_runs: [run(1, "2026-11-01T10:00:00Z")] }, etag: '"v1"' };
    const server = etagServer(state);
    const dir = tempCacheDir();
    await createCachedFetch({ dir, fetch: server.fetch, now }).fetch(OLD_DAY);
    const second = createCachedFetch({ dir, fetch: server.fetch, now });
    const data = await (await second.fetch(OLD_DAY)).json();
    expect(server.seen).toHaveLength(1);
    expect(second.stats.fresh).toBe(1);
    expect(data.workflow_runs[0].id).toBe(1);
  });

  it("keeps asking about an old window that still has a running run", async () => {
    const state = { body: { total_count: 1, workflow_runs: [run(1, "2026-11-01T10:00:00Z", "in_progress")] }, etag: '"v1"' };
    const server = etagServer(state);
    const dir = tempCacheDir();
    await createCachedFetch({ dir, fetch: server.fetch, now }).fetch(OLD_DAY);
    await createCachedFetch({ dir, fetch: server.fetch, now }).fetch(OLD_DAY);
    expect(server.seen).toHaveLength(2);
  });

  it("does not cache other URLs, other methods or responses without an ETag", async () => {
    const server = etagServer({ body: {}, etag: '"v1"' });
    const dir = tempCacheDir();
    const c = createCachedFetch({ dir, fetch: server.fetch, now });
    await c.fetch("https://api.github.com/rate_limit");
    await c.fetch("https://api.github.com/rate_limit");
    await c.fetch(TODAY, { method: "POST", body: "{}" });
    expect(server.seen.every((s) => s.ifNoneMatch === null)).toBe(true);
    expect(readdirSync(dir)).toEqual([]);

    const noEtag: typeof globalThis.fetch = async () => new Response("{}", { status: 200 });
    const d2 = tempCacheDir();
    await createCachedFetch({ dir: d2, fetch: noEtag, now }).fetch(TODAY);
    expect(readdirSync(d2)).toEqual([]);
  });

  it("treats a damaged file as not cached", async () => {
    const state = { body: { total_count: 0, workflow_runs: [] }, etag: '"v1"' };
    const server = etagServer(state);
    const dir = tempCacheDir();
    writeFileSync(join(dir, "x"), ""); // unrelated file is fine
    await createCachedFetch({ dir, fetch: server.fetch, now }).fetch(TODAY);
    writeFileSync(entryPath(dir, new URL(TODAY))!, "not gzip");
    const c = createCachedFetch({ dir, fetch: server.fetch, now });
    expect((await c.fetch(TODAY)).status).toBe(200);
    expect(c.stats.downloaded).toBe(1);
  });
});

describe("--verbose and --no-cache", () => {
  const days = (n: number) =>
    Array.from({ length: n }, (_, i) => run(i + 1, `2026-11-${String(i + 1).padStart(2, "0")}T10:00:00Z`));

  function runsServer(seen: Seen[]) {
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const inm = req.headers.get("if-none-match");
      seen.push({ url: req.url, ifNoneMatch: inm });
      const [a, b] = (url.searchParams.get("created") ?? "").split("..") as [string, string];
      const runs = days(30).filter((r) => r.created_at >= a && r.created_at <= b);
      const etag = `"${a}"`;
      if (inm === etag) return new Response(null, { status: 304 });
      return new Response(JSON.stringify({ total_count: runs.length, workflow_runs: runs }), {
        headers: { "content-type": "application/json", etag },
      });
    };
    return fetch;
  }

  it("answers a repeated run from the cache", async () => {
    const seen: Seen[] = [];
    const env = { GITHUB_TOKEN: "t", CIFLAKES_CACHE_DIR: tempCacheDir() };
    const io = { fetch: runsServer(seen), env, now };
    const argv = ["debug", "runs", "o/r", "--days", "30", "--verbose"];
    const first = await capture(argv, io);
    expect(first.stderr).toContain("requests: 31, 0 from cache (0%)");
    const second = await capture(argv, io);
    expect(second.stdout).toBe(first.stdout);
    // 23 days are a week old and final, 8 recent days come back as 304.
    expect(second.stderr).toContain("requests: 31, 31 from cache (100%): 23 not sent, 8 not modified, 0 downloaded");
    expect(seen).toHaveLength(31 + 8);
  });

  it("--no-cache neither reads nor writes", async () => {
    const seen: Seen[] = [];
    const dir = tempCacheDir();
    const io = { fetch: runsServer(seen), env: { GITHUB_TOKEN: "t", CIFLAKES_CACHE_DIR: dir }, now };
    const r = await capture(["debug", "runs", "o/r", "--days", "3", "--no-cache", "--verbose"], io);
    expect(r.stderr).toContain("requests: 4, cache off");
    expect(seen.every((s) => s.ifNoneMatch === null)).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("annotations", () => {
  it("are kept for good once stored", async () => {
    const url = "https://api.github.com/repos/o/r/check-runs/5/annotations";
    const server = etagServer({ body: [{ message: "x" }], etag: '"a"' });
    const dir = tempCacheDir();
    await createCachedFetch({ dir, fetch: server.fetch, now }).fetch(url);
    await createCachedFetch({ dir, fetch: server.fetch, now }).fetch(url);
    expect(server.seen).toHaveLength(1);
  });
});

describe("broken responses", () => {
  it("does not store a 200 with an empty body, and ignores such an entry on disk", async () => {
    const empty: typeof globalThis.fetch = async () =>
      new Response("", { status: 200, headers: { "content-type": "application/json", etag: '"e"' } });
    const dir = tempCacheDir();
    await createCachedFetch({ dir, fetch: empty, now }).fetch(TODAY);
    expect(readdirSync(dir)).toEqual([]);

    // An entry written by an older version with an empty body.
    const server = etagServer({ body: { total_count: 0, workflow_runs: [] }, etag: '"e"' });
    const good = createCachedFetch({ dir, fetch: server.fetch, now });
    await good.fetch(TODAY);
    const file = entryPath(dir, new URL(TODAY))!;
    const { gzipSync } = await import("node:zlib");
    writeFileSync(file, gzipSync(JSON.stringify({ url: TODAY, etag: '"e"', headers: {}, body: "", finalAfter: null })));
    const again = createCachedFetch({ dir, fetch: server.fetch, now });
    expect(await (await again.fetch(TODAY)).json()).toEqual({ total_count: 0, workflow_runs: [] });
    expect(server.seen.at(-1)!.ifNoneMatch).toBeNull();
  });
});

describe("jobs of a completed run", () => {
  const JOBS = "https://api.github.com/repos/o/r/actions/runs/7/jobs?filter=all&per_page=50&page=1";
  const jobsBody = (status = "completed") => ({
    total_count: 1,
    jobs: [{ id: 1, run_id: 7, run_attempt: 1, name: "test", status, conclusion: status === "completed" ? "success" : null, completed_at: "2026-12-09T10:00:00Z" }],
  });
  const get = (c: ReturnType<typeof createCachedFetch>, state: string) =>
    c.fetch(JOBS, { headers: { "x-ciflakes-run-state": state } });

  it("are taken from disk while the run state stays the same", async () => {
    const server = etagServer({ body: jobsBody(), etag: '"j1"' });
    const dir = tempCacheDir();
    await get(createCachedFetch({ dir, fetch: server.fetch, now }), "1:2026-12-09T10:01:00Z:completed");
    const second = createCachedFetch({ dir, fetch: server.fetch, now });
    await get(second, "1:2026-12-09T10:01:00Z:completed");
    expect(server.seen).toHaveLength(1);
    expect(second.stats.fresh).toBe(1);
  });

  it("are asked about again after a re-run changes the state", async () => {
    const server = etagServer({ body: jobsBody(), etag: '"j1"' });
    const dir = tempCacheDir();
    await get(createCachedFetch({ dir, fetch: server.fetch, now }), "1:2026-12-09T10:01:00Z:completed");
    await get(createCachedFetch({ dir, fetch: server.fetch, now }), "2:2026-12-09T11:00:00Z:completed");
    expect(server.seen.map((s) => s.ifNoneMatch)).toEqual([null, '"j1"']);
    // The 304 stored the new state, so the third call stays on disk.
    await get(createCachedFetch({ dir, fetch: server.fetch, now }), "2:2026-12-09T11:00:00Z:completed");
    expect(server.seen).toHaveLength(2);
  });

  it("are not kept by state while a job or the run is still running", async () => {
    const server = etagServer({ body: jobsBody("in_progress"), etag: '"j1"' });
    const dir = tempCacheDir();
    await get(createCachedFetch({ dir, fetch: server.fetch, now }), "1:2026-12-09T10:01:00Z:completed");
    await get(createCachedFetch({ dir, fetch: server.fetch, now }), "1:2026-12-09T10:01:00Z:completed");
    const done = etagServer({ body: jobsBody(), etag: '"j2"' });
    const d2 = tempCacheDir();
    await get(createCachedFetch({ dir: d2, fetch: done.fetch, now }), "1:2026-12-09T10:01:00Z:in_progress");
    await get(createCachedFetch({ dir: d2, fetch: done.fetch, now }), "1:2026-12-09T10:01:00Z:in_progress");
    expect(server.seen).toHaveLength(2);
    expect(done.seen).toHaveLength(2);
  });

  it("never sends the state header to GitHub", async () => {
    const sent: (string | null)[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      sent.push(new Request(input, init).headers.get("x-ciflakes-run-state"));
      return new Response(JSON.stringify(jobsBody()), { headers: { "content-type": "application/json", etag: '"x"' } });
    };
    await get(createCachedFetch({ dir: tempCacheDir(), fetch, now }), "1:a:completed");
    const { stripHints } = await import("../src/cache.js");
    await stripHints(fetch)(JOBS, { headers: { "x-ciflakes-run-state": "1:a:completed" } });
    expect(sent).toEqual([null, null]);
  });
});
