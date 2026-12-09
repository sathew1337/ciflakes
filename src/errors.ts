import { RequestError } from "@octokit/request-error";
import type { TokenSource } from "./token.js";

function header(err: RequestError, name: string): string | undefined {
  const value = err.response?.headers?.[name];
  return value === undefined ? undefined : String(value);
}

function resetTime(err: RequestError): string {
  const reset = Number(header(err, "x-ratelimit-reset"));
  if (!Number.isFinite(reset) || reset <= 0) return "later";
  return `at ${new Date(reset * 1000).toLocaleTimeString()}`;
}

const NETWORK_CODES = new Set(["ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN"]);

/** Octokit wraps a failed fetch as RequestError(500) whose cause is the TypeError from fetch. */
function networkCode(err: unknown): string | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && NETWORK_CODES.has(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** Turns any error into one or two plain sentences. Never includes the token. */
export function describeError(err: unknown, source: TokenSource): string {
  const code = networkCode(err);
  if (code) {
    return `Could not reach api.github.com (${code}). Check your network connection.`;
  }

  if (err instanceof RequestError) {
    const tokenHint =
      source === "none" ? "" : ` The token came from ${source}.`;

    if (err.status === 401) {
      return `GitHub rejected the token (401 Bad credentials).${tokenHint} Check it, or unset it to run without a token.`;
    }
    if ((err.status === 403 || err.status === 429) && header(err, "x-ratelimit-remaining") === "0") {
      const fix =
        source === "none"
          ? " Without a token the limit is 60 requests per hour. Set GITHUB_TOKEN or log in with `gh auth login`."
          : "";
      return `GitHub rate limit reached. It resets ${resetTime(err)}.${fix}`;
    }
    if (err.status === 403) {
      return `GitHub refused the request (403).${tokenHint} The token may lack access to this repository's Actions.`;
    }
    if (err.status === 404) {
      return `Not found (404). Check the repository name. Private repositories also return 404 when the token can't see them.`;
    }
    if (err.status >= 500) {
      return `GitHub returned ${err.status}. Try again in a minute.`;
    }
    return `GitHub request failed (${err.status}).`;
  }

  return err instanceof Error ? err.message : String(err);
}
