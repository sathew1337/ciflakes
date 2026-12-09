import { execFileSync } from "node:child_process";

export type TokenSource = "--token" | "GITHUB_TOKEN" | "GH_TOKEN" | "gh auth token" | "none";

export interface ResolvedToken {
  token?: string;
  source: TokenSource;
}

export interface ResolveTokenOptions {
  flag?: string;
  env: Record<string, string | undefined>;
  /** Returns the GitHub CLI's token, or undefined. Injected in tests. */
  ghToken?: () => string | undefined;
}

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Picks a token in this order: --token, GITHUB_TOKEN, GH_TOKEN, `gh auth token`.
 * Empty values are skipped. `gh` is only asked when nothing else is set.
 */
export function resolveToken(opts: ResolveTokenOptions): ResolvedToken {
  const candidates: [TokenSource, () => string | undefined][] = [
    ["--token", () => opts.flag],
    ["GITHUB_TOKEN", () => opts.env.GITHUB_TOKEN],
    ["GH_TOKEN", () => opts.env.GH_TOKEN],
    ["gh auth token", opts.ghToken ?? tokenFromGhCli],
  ];
  for (const [source, read] of candidates) {
    const token = clean(read());
    if (token) return { token, source };
  }
  return { source: "none" };
}

/** Runs `gh auth token`. Returns undefined when gh is missing, logged out or slow. */
export function tokenFromGhCli(): string | undefined {
  try {
    return execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return undefined;
  }
}
