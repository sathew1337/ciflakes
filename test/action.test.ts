import { describe, expect, it } from "vitest";
import { getInput, REPORT_MARKER, runAction, type ActionDeps } from "../src/action.js";
import { fixtureFetch, loadFixture } from "./fixture.js";

interface FakeIssue {
  number: number;
  title: string;
  body: string;
  labels: { name: string }[];
  state: "open" | "closed";
  html_url: string;
  pull_request?: object;
}

/** Issues and labels kept in memory; everything else answered from the sandbox fixture. */
function fakeGitHub(opts: { issuesStatus?: number; issues?: FakeIssue[] } = {}) {
  const fixture = loadFixture("sandbox.json");
  const issues: FakeIssue[] = opts.issues ?? [];
  const labels = new Set<string>();
  const calls: string[] = [];
  const recorded = fixtureFetch(fixture);
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const path = url.pathname.replace(`/repos/${fixture.repo}`, "");
    if (!/^\/(issues|labels)/.test(path)) return recorded(input, init);
    calls.push(`${req.method} ${path}`);
    if (opts.issuesStatus) return json({ message: "Resource not accessible by integration" }, opts.issuesStatus);
    const body = req.method === "GET" ? undefined : await req.json();
    if (req.method === "GET" && path === "/issues") {
      const label = url.searchParams.get("labels");
      return json(issues.filter((i) => i.state === "open" && i.labels.some((l) => l.name === label)));
    }
    if (req.method === "POST" && path === "/labels") {
      if (labels.has(body.name)) return json({ message: "Validation Failed" }, 422);
      labels.add(body.name);
      return json({ name: body.name }, 201);
    }
    if (req.method === "POST" && path === "/issues") {
      const number = issues.length + 1;
      const issue: FakeIssue = {
        number,
        title: body.title,
        body: body.body,
        labels: body.labels.map((name: string) => ({ name })),
        state: "open",
        html_url: `https://github.com/${fixture.repo}/issues/${number}`,
      };
      issues.push(issue);
      return json(issue, 201);
    }
    const edit = /^\/issues\/(\d+)$/.exec(path);
    if (req.method === "PATCH" && edit) {
      const issue = issues.find((i) => i.number === Number(edit[1]))!;
      Object.assign(issue, body);
      return json(issue);
    }
    return json({ message: "Not handled" }, 500);
  };
  return { fixture, issues, labels, calls, fetch };
}

async function act(gh: ReturnType<typeof fakeGitHub>, inputs: Record<string, string> = {}) {
  const lines: string[] = [];
  const files = new Map<string, string>();
  const env: ActionDeps["env"] = {
    GITHUB_REPOSITORY: gh.fixture.repo,
    GITHUB_SERVER_URL: "https://github.com",
    GITHUB_RUN_ID: "123",
    GITHUB_STEP_SUMMARY: "/summary",
    GITHUB_OUTPUT: "/output",
    INPUT_TOKEN: "t",
    INPUT_DAYS: "1",
  };
  for (const [k, v] of Object.entries(inputs)) env[`INPUT_${k.toUpperCase()}`] = v;
  const code = await runAction({
    env,
    fetch: gh.fetch,
    now: () => new Date(gh.fixture.until),
    log: (l) => lines.push(l),
    appendFile: async (path, data) => void files.set(path, (files.get(path) ?? "") + data),
    retryDelayMs: 0,
    spaceWrites: false,
  });
  return { code, lines, files };
}

describe("getInput", () => {
  it("reads inputs the way the runner passes them", () => {
    expect(getInput({ "INPUT_MIN-RERUNS": " 2 " }, "min-reruns")).toBe("2");
    expect(getInput({}, "days")).toBe("");
  });
});

describe("report mode", () => {
  it("opens one issue and edits it on the next run", async () => {
    const gh = fakeGitHub();
    const first = await act(gh);
    expect(first.code).toBe(0);
    expect(gh.issues).toHaveLength(1);
    expect(gh.labels).toEqual(new Set(["ciflakes"]));
    expect(first.lines.at(-1)).toBe(`Opened issue #1: https://github.com/${gh.fixture.repo}/issues/1`);

    const second = await act(gh);
    expect(second.code).toBe(0);
    expect(gh.issues).toHaveLength(1);
    expect(second.lines.at(-1)).toBe(`Updated issue #1: https://github.com/${gh.fixture.repo}/issues/1`);
    expect(gh.calls.filter((c) => c === "POST /issues")).toHaveLength(1);
    expect(gh.calls).toContain("PATCH /issues/1");
  });

  it("writes the report to the issue, the job summary and the outputs", async () => {
    const gh = fakeGitHub();
    const { files } = await act(gh);
    const issue = gh.issues[0]!;
    expect(issue.title).toBe("Flaky CI report");
    expect(issue.body).toContain("4 flaky failures in 2 jobs");
    expect(issue.body).toContain("in [this workflow run](https://github.com/sathew1337/ciflakes-sandbox/actions/runs/123)");
    expect(issue.body.trimEnd().endsWith(REPORT_MARKER)).toBe(true);
    expect(files.get("/summary")).toBe(issue.body);
    expect(files.get("/output")).toBe(
      `issue-number=1\nissue-url=https://github.com/${gh.fixture.repo}/issues/1\nflaky-failures=4\nwasted-seconds=81\n`,
    );
  });

  it("leaves issues it did not write alone, and pull requests too", async () => {
    const other: FakeIssue = {
      number: 1,
      title: "Flaky test in parser",
      body: "Someone wrote this by hand.",
      labels: [{ name: "ciflakes" }],
      state: "open",
      html_url: "",
    };
    const gh = fakeGitHub({ issues: [other, { ...other, number: 2, body: REPORT_MARKER, pull_request: {} }] });
    await act(gh);
    expect(gh.issues).toHaveLength(3);
    expect(other.body).toBe("Someone wrote this by hand.");
  });

  it("opens a new issue when the old one was closed", async () => {
    const gh = fakeGitHub();
    await act(gh);
    gh.issues[0]!.state = "closed";
    await act(gh);
    expect(gh.issues.map((i) => i.state)).toEqual(["closed", "open"]);
  });

  it("uses the label input", async () => {
    const gh = fakeGitHub();
    await act(gh, { label: "ci-health" });
    expect(gh.issues[0]!.labels).toEqual([{ name: "ci-health" }]);
  });

  it("says which permission is missing when it can't write the issue", async () => {
    const gh = fakeGitHub({ issuesStatus: 403 });
    const r = await act(gh);
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toMatch(/^::error::Could not write the report issue \(403\)\. Add "issues: write"/);
    // The report still reached the job summary.
    expect(r.files.get("/summary")).toContain("4 flaky failures");
  });
});

describe("inputs", () => {
  it.each([
    [{ mode: "nope" }, 'The mode input must be "report" or "annotate", not "nope".'],
    [{ mode: "annotate" }, "The annotate mode is not available yet. Use mode: report."],
    [{ days: "0" }, 'The days input must be a whole number from 1 to 400, not "0".'],
    [{ days: "7d" }, 'The days input must be a whole number from 1 to 400, not "7d".'],
  ])("%o is refused", async (inputs, message) => {
    const gh = fakeGitHub();
    const r = await act(gh, inputs);
    expect(r.code).toBe(1);
    expect(r.lines).toEqual([`::error::${message}`]);
    expect(gh.calls).toEqual([]);
  });

  it("needs a token", async () => {
    const r = await runAction({ env: { GITHUB_REPOSITORY: "o/r" }, log: () => {} });
    expect(r).toBe(1);
  });
});
