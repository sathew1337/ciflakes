import { execFileSync } from "node:child_process";
import { parseRepo, type Repo } from "./repo.js";

export interface DetectedRepo {
  repo: Repo;
  /** Name of the git remote the repository was read from. */
  remote: string;
}

const GITHUB_HOSTS = new Set(["github.com", "www.github.com", "ssh.github.com"]);

/**
 * Reads owner/repo from a git remote URL that points at github.com:
 * https, ssh://, git:// and the scp form git@github.com:owner/repo.git.
 * Any other host returns undefined.
 */
export function parseRemoteUrl(url: string): Repo | undefined {
  const trimmed = url.trim();
  let host: string;
  let path: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      host = parsed.hostname;
      path = parsed.pathname;
    } catch {
      return undefined;
    }
  } else {
    const scp = /^(?:[^@\s/]+@)?([^:\s/]+):(.+)$/.exec(trimmed);
    if (!scp) return undefined;
    [, host, path] = scp as unknown as [string, string, string];
  }
  if (!GITHUB_HOSTS.has(host.toLowerCase())) return undefined;
  return parseRepo(path.replace(/^\/+/, ""));
}

/**
 * Picks the repository from the output of `git remote -v`: `origin` when it
 * is on GitHub, then `upstream`, then the first GitHub remote listed.
 */
export function pickRemote(listing: string): DetectedRepo | undefined {
  const found = new Map<string, Repo>();
  for (const line of listing.split("\n")) {
    const match = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(line.trim());
    if (!match) continue;
    const [, name, url] = match as unknown as [string, string, string];
    const repo = parseRemoteUrl(url);
    if (repo && !found.has(name)) found.set(name, repo);
  }
  for (const name of ["origin", "upstream"]) {
    const repo = found.get(name);
    if (repo) return { repo, remote: name };
  }
  const first = found.entries().next().value;
  return first ? { repo: first[1], remote: first[0] } : undefined;
}

/** Runs `git remote -v` here. Returns undefined outside a git repository or without git. */
export function gitRemotes(): string | undefined {
  try {
    return execFileSync("git", ["remote", "-v"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return undefined;
  }
}
