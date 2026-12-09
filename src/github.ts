import { Octokit } from "@octokit/core";
import { paginateRest } from "@octokit/plugin-paginate-rest";
import { retry } from "@octokit/plugin-retry";
import { throttling } from "@octokit/plugin-throttling";
import pkg from "../package.json" with { type: "json" };
import { withUrl } from "./cache.js";

const ClientClass = Octokit.plugin(throttling, retry, paginateRest);
export type Client = InstanceType<typeof ClientClass>;

/** Longest wait for a rate limit reset that we sit through instead of failing. */
const MAX_WAIT_SECONDS = 60;

export interface ClientOptions {
  token?: string;
  /** Injected in tests. */
  fetch?: typeof globalThis.fetch;
  warn: (message: string) => void;
  /** Base delay between retries of failed requests. Waits are 1x, then 4x. Tests set 0. */
  retryDelayMs?: number;
  /** GitHub's client waits a second between writes. Tests turn this off. */
  spaceWrites?: boolean;
}

/**
 * GitHub now and then answers 200 with an empty body (seen on the jobs
 * endpoint of astral-sh/ruff, December 2026). Turn that, and any body that is
 * not JSON, into a 502, so the request is retried instead of passing an empty
 * value on.
 */
export function checkedFetch(base: typeof globalThis.fetch): typeof globalThis.fetch {
  return async (input, init) => {
    const response = await base(input, init);
    if (response.status !== 200 || !response.headers.get("content-type")?.includes("json")) return response;
    const text = await response.text();
    let ok = text.trim() !== "";
    if (ok) {
      try {
        JSON.parse(text);
      } catch {
        ok = false;
      }
    }
    const url = response.url || new Request(input, init).url;
    if (!ok) {
      return withUrl(
        new Response(JSON.stringify({ message: "GitHub sent an empty or broken response" }), {
          status: 502,
          headers: { "content-type": "application/json" },
        }),
        url,
      );
    }
    return withUrl(new Response(text, { status: 200, statusText: response.statusText, headers: response.headers }), url);
  };
}

const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

export function createClient(opts: ClientOptions): Client {
  return new ClientClass({
    auth: opts.token,
    userAgent: `ciflakes/${pkg.version}`,
    // The request layer has its own logger and falls back to console, which
    // would print deprecation notices for endpoints into the report.
    request: { fetch: checkedFetch(opts.fetch ?? globalThis.fetch), log: quiet },
    log: quiet,
    throttle: {
      enabled: opts.spaceWrites ?? true,
      onRateLimit: (retryAfter, _options, _octokit, retryCount) => {
        if (retryCount > 0 || retryAfter > MAX_WAIT_SECONDS) return false;
        opts.warn(`GitHub rate limit reached, waiting ${retryAfter}s.`);
        return true;
      },
      onSecondaryRateLimit: (retryAfter, _options, _octokit, retryCount) => {
        if (retryCount > 1 || retryAfter > MAX_WAIT_SECONDS) return false;
        opts.warn(`GitHub asked to slow down, waiting ${retryAfter}s.`);
        return true;
      },
    },
    // Network errors and 5xx are retried twice (after 1 s and 4 s), then reported.
    retry: {
      retries: 2,
      retryAfterBaseValue: opts.retryDelayMs ?? 1000,
      doNotRetry: [400, 401, 403, 404, 410, 422, 451],
    },
  });
}

export interface RateLimit {
  limit: number;
  remaining: number;
  /** Unix time in seconds. */
  reset: number;
}

/** Core API rate limit. GitHub doesn't count this request against the limit. */
export async function getRateLimit(client: Client): Promise<RateLimit> {
  const { data } = await client.request("GET /rate_limit");
  const { limit, remaining, reset } = data.resources.core;
  return { limit, remaining, reset };
}
