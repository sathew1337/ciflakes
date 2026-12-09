import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { withUrl } from "../src/cache.js";

/** Recorded API responses, written by scripts/record.ts. */
export interface Fixture {
  repo: string;
  since: string;
  until: string;
  recordedAt: string;
  /** Response bodies keyed by path and sorted query. */
  responses: Record<string, unknown>;
}

/** Path plus query with sorted parameters, so parameter order doesn't matter. */
export function fixtureKey(url: URL): string {
  const params = [...url.searchParams].sort(([a], [b]) => a.localeCompare(b));
  const query = new URLSearchParams(params).toString();
  return query ? `${url.pathname}?${query}` : url.pathname;
}

export function loadFixture(file: string): Fixture {
  return JSON.parse(readFileSync(fileURLToPath(new URL(`fixtures/${file}`, import.meta.url)), "utf8")) as Fixture;
}

/**
 * A fetch that answers only from the fixture. A request that was not
 * recorded fails the test instead of reaching the network.
 */
export function fixtureFetch(fixture: Fixture, missing: string[] = []): typeof globalThis.fetch {
  return async (input, init) => {
    const key = fixtureKey(new URL(new Request(input, init).url));
    if (!(key in fixture.responses)) {
      missing.push(key);
      return new Response(JSON.stringify({ message: `Not recorded: ${key}` }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }
    const body = fixture.responses[key];
    const headers: Record<string, string> = { "content-type": "application/json" };
    // Paginated endpoints: point to the next page like GitHub's Link header does.
    const url = new URL(new Request(input, init).url);
    const total = (body as { total_count?: number }).total_count;
    const perPage = Number(url.searchParams.get("per_page") ?? 30);
    const page = Number(url.searchParams.get("page") ?? 1);
    if (typeof total === "number" && page * perPage < total) {
      url.searchParams.set("page", String(page + 1));
      headers.link = `<${url.href}>; rel="next"`;
    }
    return withUrl(new Response(JSON.stringify(body), { status: 200, headers }), new Request(input, init).url);
  };
}
