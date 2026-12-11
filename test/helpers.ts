import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, type Io } from "../src/main.js";

/** A fresh, empty cache directory, so tests never touch the real one. */
export function tempCacheDir(): string {
  return mkdtempSync(join(tmpdir(), "ciflakes-test-"));
}

export interface Captured {
  code: number;
  stdout: string;
  stderr: string;
}

export async function capture(argv: string[], io: Partial<Io> = {}): Promise<Captured> {
  let stdout = "";
  let stderr = "";
  const code = await run(argv, {
    env: {},
    homedir: tempCacheDir,
    ghToken: () => undefined,
    gitRemotes: () => undefined,
    retryDelayMs: 0,
    ...io,
    stdout: (t) => (stdout += t),
    stderr: (t) => (stderr += t),
  });
  return { code, stdout, stderr };
}

export interface FakeCall {
  url: string;
  authorization: string | null;
}

/** A fetch that answers every request with the given status, body and headers. */
export function fakeFetch(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
  calls: FakeCall[] = [],
): typeof globalThis.fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    calls.push({ url: request.url, authorization: request.headers.get("authorization") });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
  };
}

export interface FakeRun {
  id: number;
  created_at: string;
  status?: string;
}

/**
 * A fake runs endpoint that honours `created=a..b`, `per_page` and `page`, and
 * like GitHub returns nothing past the first 1,000 results of a query.
 */
export function fakeRunsApi(runs: FakeRun[], stats = { requests: 0, active: 0, maxActive: 0 }) {
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(new Request(input, init).url);
    stats.requests++;
    stats.active++;
    stats.maxActive = Math.max(stats.maxActive, stats.active);
    await new Promise((r) => setTimeout(r, 10));
    stats.active--;

    const [from, to] = (url.searchParams.get("created") ?? "").split("..") as [string, string];
    const perPage = Number(url.searchParams.get("per_page") ?? 30);
    const page = Number(url.searchParams.get("page") ?? 1);
    const matching = runs
      .filter((r) => r.created_at >= from && r.created_at <= to)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    const offset = (page - 1) * perPage;
    const slice = offset >= 1000 ? [] : matching.slice(offset, Math.min(offset + perPage, 1000));
    const body = {
      total_count: slice.length === 0 && offset >= 1000 ? 0 : matching.length,
      workflow_runs: slice.map((r) => ({
        id: r.id,
        name: "CI",
        workflow_id: 1,
        path: ".github/workflows/ci.yml",
        event: "push",
        head_sha: "abc",
        head_branch: "main",
        run_attempt: 1,
        status: r.status ?? "completed",
        conclusion: "success",
        created_at: r.created_at,
        updated_at: r.created_at,
        html_url: `https://github.com/o/r/actions/runs/${r.id}`,
      })),
    };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch, stats };
}

/** `count` runs spread evenly from `start` with `stepMs` between them. */
export function makeRuns(start: string, count: number, stepMs: number, firstId = 1): FakeRun[] {
  const t0 = new Date(start).getTime();
  return Array.from({ length: count }, (_, i) => ({
    id: firstId + i,
    created_at: new Date(t0 + i * stepMs).toISOString().replace(/\.\d{3}Z$/, "Z"),
  }));
}
