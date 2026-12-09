import { describe, expect, it } from "vitest";
import { capture, fakeFetch, type FakeCall } from "./helpers.js";

const SECRET = "ghp_THIS_MUST_NEVER_BE_PRINTED";
const now = () => new Date("2026-12-09T12:00:00Z");
const resetIn41Min = Math.floor(now().getTime() / 1000) + 41 * 60;

function rateBody(remaining: number, limit: number) {
  return { resources: { core: { limit, remaining, reset: resetIn41Min, used: limit - remaining } } };
}

describe("ciflakes debug rate", () => {
  it("prints the remaining limit and where the token came from", async () => {
    const calls: FakeCall[] = [];
    const r = await capture(["debug", "rate"], {
      env: { GH_TOKEN: SECRET },
      fetch: fakeFetch(200, rateBody(4987, 5000), {}, calls),
      now,
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("token: GH_TOKEN\nrate limit: 4987/5000 remaining, resets in 41 min\n");
    expect(r.stderr).toBe("");
    expect(calls[0]?.url).toBe("https://api.github.com/rate_limit");
    expect(calls[0]?.authorization).toBe(`token ${SECRET}`);
  });

  it("warns once and sends no auth header without a token", async () => {
    const calls: FakeCall[] = [];
    const r = await capture(["debug", "rate"], {
      fetch: fakeFetch(200, rateBody(58, 60), {}, calls),
      now,
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("token: none");
    expect(r.stdout).toContain("58/60");
    expect(r.stderr.match(/60 requests per hour/g)).toHaveLength(1);
    expect(calls[0]?.authorization).toBeNull();
  });

  it("explains a rejected token without a stack trace or the token", async () => {
    const r = await capture(["debug", "rate"], {
      env: { GH_TOKEN: SECRET },
      fetch: fakeFetch(401, { message: "Bad credentials" }),
      now,
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("GitHub rejected the token (401 Bad credentials)");
    expect(r.stderr).toContain("GH_TOKEN");
    expect(r.stderr).not.toContain(" at ");
    expect(r.stdout + r.stderr).not.toContain(SECRET);
  });

  it("explains an exhausted rate limit", async () => {
    const r = await capture(["debug", "rate"], {
      fetch: fakeFetch(403, { message: "API rate limit exceeded" }, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(resetIn41Min),
      }),
      now,
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("GitHub rate limit reached");
  });

  it("explains a network failure", async () => {
    const failing: typeof fetch = async () => {
      throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
    };
    const r = await capture(["debug", "rate"], { fetch: failing, now });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Could not reach api.github.com (ENOTFOUND)");
  });

  it("retries a 502 and succeeds on the next attempt", async () => {
    let n = 0;
    const flaky: typeof fetch = async () => {
      n++;
      return n === 1
        ? new Response("bad gateway", { status: 502 })
        : new Response(JSON.stringify(rateBody(10, 60)), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
    };
    const r = await capture(["debug", "rate"], { fetch: flaky, now });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("10/60");
    expect(n).toBe(2);
  });

  it("gives up on a network failure after 3 attempts", async () => {
    let n = 0;
    const failing: typeof fetch = async () => {
      n++;
      throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    };
    const r = await capture(["debug", "rate"], { fetch: failing, now });
    expect(r.code).toBe(1);
    expect(n).toBe(3);
  });
});

describe("empty answers from GitHub", () => {
  it("retries a 200 with an empty body", async () => {
    let calls = 0;
    const fetch: typeof globalThis.fetch = async () => {
      calls++;
      const body = calls === 1 ? "" : JSON.stringify({ resources: { core: { limit: 5000, remaining: 4999, reset: 0 } } });
      return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    };
    const r = await capture(["debug", "rate"], { fetch, env: { GITHUB_TOKEN: "t" } });
    expect(r.code).toBe(0);
    expect(calls).toBe(2);
  });

  it("reports it after the retries run out", async () => {
    const fetch: typeof globalThis.fetch = async () =>
      new Response("", { status: 200, headers: { "content-type": "application/json" } });
    const r = await capture(["debug", "rate"], { fetch, env: { GITHUB_TOKEN: "t" } });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("GitHub returned 502");
  });
});
