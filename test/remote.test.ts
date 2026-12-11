import { describe, expect, it } from "vitest";
import { parseRemoteUrl, pickRemote } from "../src/remote.js";
import { capture } from "./helpers.js";
import { fixtureFetch, loadFixture } from "./fixture.js";

const hello = { owner: "octo", repo: "hello" };

describe("parseRemoteUrl", () => {
  it.each([
    ["https://github.com/octo/hello.git", hello],
    ["https://github.com/octo/hello", hello],
    ["https://github.com/octo/hello/", hello],
    ["https://user:secret@github.com/octo/hello.git", hello],
    ["git@github.com:octo/hello.git", hello],
    ["git@github.com:octo/hello", hello],
    ["github.com:octo/hello.git", hello],
    ["ssh://git@github.com/octo/hello.git", hello],
    ["ssh://git@ssh.github.com:443/octo/hello.git", hello],
    ["git://github.com/octo/hello.git", hello],
    ["git@GitHub.com:octo/hello.git", hello],
    ["  git@github.com:octo/hello.git\n", hello],
    ["https://gitlab.com/octo/hello.git", undefined],
    ["git@github.example.com:octo/hello.git", undefined],
    ["https://github.com.evil.example/octo/hello.git", undefined],
    ["https://github.com/octo", undefined],
    ["https://github.com/octo/hello/extra", undefined],
    ["/srv/git/hello.git", undefined],
    ["C:\\repos\\hello", undefined],
    ["", undefined],
  ])("%j", (url, expected) => {
    expect(parseRemoteUrl(url)).toEqual(expected);
  });
});

describe("pickRemote", () => {
  const line = (name: string, url: string) => `${name}\t${url} (fetch)\n${name}\t${url} (push)\n`;

  it("prefers origin", () => {
    const listing = line("fork", "git@github.com:me/hello.git") + line("origin", "https://github.com/octo/hello.git");
    expect(pickRemote(listing)).toEqual({ repo: hello, remote: "origin" });
  });

  it("falls back to upstream when origin is not on GitHub", () => {
    const listing = line("origin", "https://gitlab.com/me/hello.git") + line("upstream", "git@github.com:octo/hello.git");
    expect(pickRemote(listing)).toEqual({ repo: hello, remote: "upstream" });
  });

  it("takes the first GitHub remote when neither is there", () => {
    const listing = line("backup", "/srv/git/hello.git") + line("gh", "git@github.com:octo/hello.git");
    expect(pickRemote(listing)).toEqual({ repo: hello, remote: "gh" });
  });

  it("reads the fetch URL, not the push URL", () => {
    const listing = "origin\tgit@github.com:octo/hello.git (fetch)\norigin\tgit@github.com:other/push.git (push)\n";
    expect(pickRemote(listing)).toEqual({ repo: hello, remote: "origin" });
  });

  it.each(["", "\n", "origin\thttps://gitlab.com/me/hello.git (fetch)\n"])("finds nothing in %j", (listing) => {
    expect(pickRemote(listing)).toBeUndefined();
  });
});

describe("cli without a repository", () => {
  const fixture = loadFixture("sandbox.json");
  const remotes = () => `origin\tgit@github.com:${fixture.repo}.git (fetch)\norigin\tgit@github.com:${fixture.repo}.git (push)\n`;
  const io = () => ({
    fetch: fixtureFetch(fixture),
    now: () => new Date(fixture.until),
    env: { GITHUB_TOKEN: "t" },
  });

  it("gives the same report as with the repository spelled out", async () => {
    const explicit = await capture([fixture.repo, "--days", "1"], io());
    const detected = await capture(["--days", "1"], { ...io(), gitRemotes: remotes });
    expect(detected.code).toBe(0);
    expect(detected.stdout).toBe(explicit.stdout);
    expect(detected.stderr).toContain(`Using ${fixture.repo} from the "origin" git remote.`);
  });

  it("starts from the remote with no arguments at all", async () => {
    const missing: string[] = [];
    const r = await capture([], { ...io(), fetch: fixtureFetch(fixture, missing), gitRemotes: remotes });
    expect(r.stdout).not.toContain("Usage");
    expect(r.stderr).toContain(`Using ${fixture.repo}`);
  });

  it("never prints credentials kept in the remote URL", async () => {
    const withSecret = () => `origin\thttps://me:hunter2@github.com/${fixture.repo}.git (fetch)\n`;
    const r = await capture(["--days", "1"], { ...io(), gitRemotes: withSecret });
    expect(r.code).toBe(0);
    expect(r.stdout + r.stderr).not.toContain("hunter2");
  });

  it("prints help with no arguments outside a git repository", async () => {
    const r = await capture([]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Usage");
  });

  it("asks for owner/repo when there are only flags and no GitHub remote", async () => {
    const r = await capture(["--days", "7"], { gitRemotes: () => "origin\thttps://gitlab.com/me/x.git (fetch)\n" });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("Pass owner/repo");
  });

  it("prefers the argument over the remote", async () => {
    const r = await capture(["not a repo"], { gitRemotes: remotes });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("is not a repository");
  });
});
