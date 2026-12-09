import { parseArgs } from "node:util";
import pkg from "../package.json" with { type: "json" };
import { describeError } from "./errors.js";
import { createClient, getRateLimit } from "./github.js";
import { resolveToken, type ResolvedToken } from "./token.js";

export interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: Record<string, string | undefined>;
  /** Injected in tests. */
  fetch?: typeof globalThis.fetch;
  /** Injected in tests. */
  ghToken?: () => string | undefined;
  now?: () => Date;
  /** Injected in tests to skip retry waits. */
  retryDelayMs?: number;
}

export const HELP = `ciflakes ${pkg.version}

Find GitHub Actions jobs that fail and then pass on the same commit.

Usage
  ciflakes [owner/repo] [options]

Options
  --token <token>  GitHub token (default: GITHUB_TOKEN, GH_TOKEN or \`gh auth token\`)
  -h, --help       Show this help
  -v, --version    Show the version
`;

const NO_TOKEN_WARNING =
  "No GitHub token found, so GitHub allows only 60 requests per hour. Set GITHUB_TOKEN or log in with `gh auth login`.\n";

export async function run(argv: string[], io: Io): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
        token: { type: "string" },
      },
    });
  } catch (err) {
    io.stderr(`${(err as Error).message}\nRun "ciflakes --help" for usage.\n`);
    return 2;
  }

  const { values, positionals } = parsed;

  if (values.version) {
    io.stdout(`${pkg.version}\n`);
    return 0;
  }

  if (values.help || positionals.length === 0) {
    io.stdout(HELP);
    return 0;
  }

  const token = resolveToken({ flag: values.token, env: io.env, ghToken: io.ghToken });
  if (token.source === "none") io.stderr(NO_TOKEN_WARNING);

  // Hidden helper for checking the token and the remaining rate limit.
  if (positionals[0] === "debug" && positionals[1] === "rate") {
    return debugRate(token, io);
  }

  io.stderr("Analysis is not implemented yet. This is a placeholder release.\n");
  return 1;
}

async function debugRate(token: ResolvedToken, io: Io): Promise<number> {
  const client = createClient({
    token: token.token,
    fetch: io.fetch,
    warn: (m) => io.stderr(`${m}\n`),
    retryDelayMs: io.retryDelayMs,
  });
  try {
    const rate = await getRateLimit(client);
    const now = io.now?.() ?? new Date();
    const minutes = Math.max(0, Math.ceil((rate.reset * 1000 - now.getTime()) / 60000));
    io.stdout(
      `token: ${token.source}\n` +
        `rate limit: ${rate.remaining}/${rate.limit} remaining, resets in ${minutes} min\n`,
    );
    return 0;
  } catch (err) {
    io.stderr(`${describeError(err, token.source)}\n`);
    return 1;
  }
}
