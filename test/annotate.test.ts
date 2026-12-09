import { describe, expect, it } from "vitest";
import { runAction, type ActionDeps } from "../src/action.js";
import { annotateMarker, REPORT_MARKER } from "../src/markers.js";
import { fixtureFetch, loadFixture } from "./fixture.js";

const FLAKY = 446246583;
const RUN = 99;

interface Comment {
  id: number;
  body: string;
  html_url: string;
}

/** A failed run on pull request 7: comments, pulls and the run's jobs kept in memory, history from the fixture. */
function fakeGitHub(opts: { failed?: string[]; commentStatus?: number; reportIssue?: boolean; issuesStatus?: number } = {}) {
  const fixture = loadFixture("sandbox.json");
  const comments = new Map<number, Comment[]>([[7, [{ id: 1, body: "Looks good to me.", html_url: "c1" }]]]);
  const calls: string[] = [];
  const recorded = fixtureFetch(fixture);
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  let nextId = 100;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const path = url.pathname.replace(`/repos/${fixture.repo}`, "");
    if (path === `/actions/runs/${RUN}/attempts/1/jobs`) {
      const names = ["test (random)", "test (stable)", "test (slow)"];
      return json({
        total_count: 3,
        jobs: names.map((name, i) => ({ id: i + 1, name, conclusion: opts.failed?.includes(name) ? "failure" : "success" })),
      });
    }
    if (!/^\/(issues|pulls)/.test(path)) return recorded(input, init);
    calls.push(`${req.method} ${path}`);
    if (path === "/pulls") {
      return json([{ number: 7, head: { sha: "abc" } }, { number: 8, head: { sha: "other" } }]);
    }
    if (path === "/issues") {
      if (opts.issuesStatus) return json({ message: "Resource not accessible by integration" }, opts.issuesStatus);
      return json(
        opts.reportIssue
          ? [{ number: 1, body: `report\n${REPORT_MARKER}`, html_url: `https://github.com/${fixture.repo}/issues/1` }]
          : [],
      );
    }
    if (opts.commentStatus && req.method !== "GET") return json({ message: "Resource not accessible by integration" }, opts.commentStatus);
    const list = /^\/issues\/(\d+)\/comments$/.exec(path);
    if (list && req.method === "GET") return json(comments.get(Number(list[1])) ?? []);
    if (list && req.method === "POST") {
      const body = (await req.json()) as { body: string };
      const c = { id: nextId, body: body.body, html_url: `https://github.com/${fixture.repo}/pull/${list[1]}#issuecomment-${nextId++}` };
      comments.set(Number(list[1]), [...(comments.get(Number(list[1])) ?? []), c]);
      return json(c, 201);
    }
    const edit = /^\/issues\/comments\/(\d+)$/.exec(path);
    if (edit && req.method === "PATCH") {
      const c = [...comments.values()].flat().find((x) => x.id === Number(edit[1]))!;
      c.body = ((await req.json()) as { body: string }).body;
      return json(c);
    }
    return json({ message: "Not handled" }, 500);
  };
  return { fixture, comments, calls, fetch };
}

function event(over: Record<string, unknown> = {}) {
  return {
    workflow_run: {
      id: RUN,
      run_attempt: 1,
      conclusion: "failure",
      head_sha: "abc",
      workflow_id: FLAKY,
      path: ".github/workflows/flaky.yml",
      name: "Flaky",
      html_url: `https://github.com/sathew1337/ciflakes-sandbox/actions/runs/${RUN}`,
      pull_requests: [{ number: 7 }],
      ...over,
    },
  };
}

async function act(gh: ReturnType<typeof fakeGitHub>, ev: object = event(), eventName = "workflow_run") {
  const lines: string[] = [];
  const files = new Map<string, string>();
  const env: ActionDeps["env"] = {
    GITHUB_REPOSITORY: gh.fixture.repo,
    GITHUB_EVENT_NAME: eventName,
    GITHUB_EVENT_PATH: "/event.json",
    GITHUB_OUTPUT: "/output",
    INPUT_TOKEN: "t",
    INPUT_MODE: "annotate",
    INPUT_DAYS: "1",
  };
  const code = await runAction({
    env,
    fetch: gh.fetch,
    now: () => new Date(gh.fixture.until),
    log: (l) => lines.push(l),
    appendFile: async (path, data) => void files.set(path, (files.get(path) ?? "") + data),
    readFile: async () => JSON.stringify(ev),
    retryDelayMs: 0,
    spaceWrites: false,
  });
  return { code, lines, files };
}

const mine = (gh: ReturnType<typeof fakeGitHub>) =>
  (gh.comments.get(7) ?? []).filter((c) => c.body.includes(annotateMarker(FLAKY)));

describe("annotate mode", () => {
  it("comments once when a job with flaky history fails, and edits the comment next time", async () => {
    const gh = fakeGitHub({ failed: ["test (random)"] });
    const first = await act(gh);
    expect(first.code).toBe(0);
    expect(mine(gh)).toHaveLength(1);
    expect(mine(gh)[0]!.body).toContain(
      "`test (random)` failed here. It failed and then passed on the same commit 3 times in the last day, so this may not be caused by your change.",
    );
    expect(mine(gh)[0]!.body).toContain(`[Flaky, attempt 1](https://github.com/sathew1337/ciflakes-sandbox/actions/runs/${RUN})`);
    expect(first.files.get("/output")).toMatch(/^flaky-jobs=test \(random\)\ncomment-url=https:\/\/github.com\/.+#issuecomment-100\n$/);

    const second = await act(gh, event({ run_attempt: 1 }));
    expect(second.code).toBe(0);
    expect(mine(gh)).toHaveLength(1);
    expect(gh.calls.filter((c) => c.startsWith("POST"))).toHaveLength(1);
    expect(second.lines.at(-1)).toMatch(/^Updated the comment on #7:/);
    // The comment someone else wrote is still there and unchanged.
    expect(gh.comments.get(7)![0]!.body).toBe("Looks good to me.");
  });

  it("says nothing when the failed job has no flaky history", async () => {
    const gh = fakeGitHub({ failed: ["test (stable)"] });
    const r = await act(gh);
    expect(r.code).toBe(0);
    expect(mine(gh)).toHaveLength(0);
    expect(gh.calls.filter((c) => !c.startsWith("GET"))).toEqual([]);
    expect(r.lines.at(-1)).toMatch(/looks like a real failure\. No comment\.$/);
  });

  it("names only the flaky jobs when a real failure comes with a flaky one", async () => {
    const gh = fakeGitHub({ failed: ["test (stable)", "test (slow)"] });
    await act(gh);
    const body = mine(gh)[0]!.body;
    expect(body).toContain("`test (slow)` failed here. It failed and then passed on the same commit once");
    expect(body).not.toContain("test (stable)");
  });

  it("links the report issue when there is one", async () => {
    const gh = fakeGitHub({ failed: ["test (random)"], reportIssue: true });
    await act(gh);
    expect(mine(gh)[0]!.body).toContain("[Flaky CI report](https://github.com/sathew1337/ciflakes-sandbox/issues/1)");
  });

  it("comments without the link when the token can't read issues", async () => {
    const gh = fakeGitHub({ failed: ["test (random)"], issuesStatus: 403 });
    expect((await act(gh)).code).toBe(0);
    expect(mine(gh)[0]!.body).not.toContain("Flaky CI report");
  });

  it("finds the pull request of a run from a fork by its head commit", async () => {
    const gh = fakeGitHub({ failed: ["test (random)"] });
    await act(gh, event({ pull_requests: [] }));
    expect(gh.calls).toContain("GET /pulls");
    expect(mine(gh)).toHaveLength(1);
  });

  it("does nothing for a run that is not for an open pull request", async () => {
    const gh = fakeGitHub({ failed: ["test (random)"] });
    const r = await act(gh, event({ pull_requests: [], head_sha: "nope" }));
    expect(r.code).toBe(0);
    expect(r.lines.at(-1)).toBe("Flaky did not run for an open pull request, so there is nowhere to comment.");
  });

  it("does nothing when the run did not fail", async () => {
    const gh = fakeGitHub();
    const r = await act(gh, event({ conclusion: "success" }));
    expect(r.code).toBe(0);
    expect(r.lines).toContain("Flaky ended with success, so there is nothing to check.");
    expect(gh.calls).toEqual([]);
  });

  it("says which permission is missing when it can't comment", async () => {
    const gh = fakeGitHub({ failed: ["test (random)"], commentStatus: 403 });
    const r = await act(gh);
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe(
      '::error::Could not comment on pull request #7 (403). Add "pull-requests: write" to the job\'s permissions.',
    );
  });

  it("refuses other events", async () => {
    const r = await act(fakeGitHub(), {}, "pull_request");
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toMatch(/^::error::The annotate mode runs on workflow_run events, not pull_request\./);
  });
});
