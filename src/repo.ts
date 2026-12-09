export interface Repo {
  owner: string;
  repo: string;
}

const NAME = /^[A-Za-z0-9_.-]+$/;

/** Accepts `owner/repo` or a github.com URL. Returns undefined for anything else. */
export function parseRepo(input: string): Repo | undefined {
  const trimmed = input
    .trim()
    .replace(/^https?:\/\/(www\.)?github\.com\//i, "")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
  const parts = trimmed.split("/");
  if (parts.length !== 2) return undefined;
  const [owner, repo] = parts as [string, string];
  if (!NAME.test(owner) || !NAME.test(repo)) return undefined;
  return { owner, repo };
}

export function formatRepo(r: Repo): string {
  return `${r.owner}/${r.repo}`;
}
