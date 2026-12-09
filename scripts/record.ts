/**
 * Records GitHub API responses into test/fixtures/, so tests can replay them
 * without the network.
 *
 *   npm run record
 *
 * Needs a token (GITHUB_TOKEN, GH_TOKEN or `gh auth login`). Responses are
 * trimmed to the fields ciflakes reads.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prepareRuns, withUrl } from "../src/cache.js";
import { createClient, type Client } from "../src/github.js";
import type { Repo } from "../src/repo.js";
import { fetchRuns, type WorkflowRun } from "../src/runs.js";
import { resolveToken, tokenFromGhCli } from "../src/token.js";
import { fixtureKey, type Fixture } from "../test/fixture.js";

interface Target {
  file: string;
  repo: Repo;
  since: string;
  until: string;
  /** Record jobs only for runs that matter to the detector. */
  selectRuns: (runs: WorkflowRun[]) => WorkflowRun[];
}

const TARGETS: Target[] = [
  {
    file: "sandbox.json",
    repo: { owner: "sathew1337", repo: "ciflakes-sandbox" },
    since: "2026-12-09T00:00:00Z",
    until: "2026-12-10T00:00:00Z",
    selectRuns: (runs) => runs,
  },
  {
    // Two "pr" runs on commit b686fb3, both re-run once: one ends in failure,
    // the other in success.
    file: "deno-2026-11-17.json",
    repo: { owner: "denoland", repo: "deno" },
    since: "2026-11-17T00:00:00Z",
    until: "2026-11-18T00:00:00Z",
    // 65 of 94 runs were re-run that day, so keep the files small: the
    // failure/success pair and the first four other re-run runs.
    selectRuns: (runs) => {
      const pair = runs.filter((r) => r.headSha.startsWith("b686fb3"));
      const others = interesting(runs)
        .filter((r) => !pair.includes(r) && r.runAttempt > 1)
        .slice(0, 4);
      return [...pair, ...others];
    },
  },
];

/** Re-run runs, and groups on one commit, workflow and event with different results. */
function interesting(runs: WorkflowRun[]): WorkflowRun[] {
  const groups = new Map<string, WorkflowRun[]>();
  for (const r of runs) {
    const key = `${r.workflowId} ${r.event} ${r.headSha}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const picked = new Set<WorkflowRun>(runs.filter((r) => r.runAttempt > 1));
  for (const g of groups.values()) {
    if (new Set(g.map((r) => r.conclusion)).size > 1) g.forEach((r) => picked.add(r));
  }
  return [...picked];
}

const JOBS_PER_PAGE = 50;

const JOB_FIELDS = [
  "id",
  "run_id",
  "run_attempt",
  "workflow_name",
  "head_sha",
  "head_branch",
  "name",
  "status",
  "conclusion",
  "created_at",
  "started_at",
  "completed_at",
  "html_url",
];
const STEP_FIELDS = ["number", "name", "status", "conclusion", "started_at", "completed_at"];
const ANNOTATION_FIELDS = ["annotation_level", "message", "title", "path", "start_line"];

type Json = Record<string, unknown>;
const pick = (o: Json, fields: string[]) => Object.fromEntries(fields.filter((f) => f in o).map((f) => [f, o[f]]));

function slim(url: URL, text: string): unknown {
  if (/\/actions\/runs$/.test(url.pathname)) return JSON.parse(prepareRuns(url, text).body);
  const data = JSON.parse(text) as Json;
  if (/\/jobs$/.test(url.pathname)) {
    const jobs = (data.jobs as Json[]).map((j) => ({
      ...pick(j, JOB_FIELDS),
      // Steps only where something went wrong, to keep the files small.
      ...(j.conclusion === "success" || j.conclusion === "skipped"
        ? {}
        : { steps: ((j.steps as Json[] | undefined) ?? []).map((s) => pick(s, STEP_FIELDS)) }),
    }));
    return { total_count: data.total_count, jobs };
  }
  if (/\/annotations$/.test(url.pathname)) return (data as unknown as Json[]).map((a) => pick(a, ANNOTATION_FIELDS));
  return data;
}

async function record(target: Target, token: string | undefined): Promise<void> {
  const responses: Record<string, unknown> = {};
  const recordingFetch: typeof globalThis.fetch = async (input, init) => {
    const response = await globalThis.fetch(input, init);
    const url = new URL(new Request(input, init).url);
    if (response.status !== 200) return response;
    const text = await response.text();
    responses[fixtureKey(url)] = slim(url, text);
    return withUrl(new Response(text, { status: 200, headers: response.headers }), response.url);
  };
  const client: Client = createClient({ token, fetch: recordingFetch, warn: console.error });

  const { runs } = await fetchRuns(client, target.repo, {
    since: new Date(target.since),
    until: new Date(target.until),
  });
  const selected = target.selectRuns(runs);
  for (const run of selected) {
    // Pages of 50: for runs with hundreds of jobs GitHub answers 502 to
    // page 2 and later when per_page is 100 (seen on denoland/deno, 12.2026).
    const jobs: { id: number | bigint; conclusion: string | null }[] = [];
    for (let page = 1, pages = 1; page <= pages; page++) {
      const { data } = await client.request("GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs", {
        ...target.repo,
        run_id: run.id,
        filter: "all",
        per_page: JOBS_PER_PAGE,
        page,
      });
      jobs.push(...data.jobs);
      pages = Math.ceil(data.total_count / JOBS_PER_PAGE);
    }
    // Annotations tell a timeout apart from a manual cancel (task 8).
    for (const job of jobs) {
      if (job.conclusion === "cancelled" || job.conclusion === "failure") {
        await client.request("GET /repos/{owner}/{repo}/check-runs/{check_run_id}/annotations", {
          ...target.repo,
          check_run_id: Number(job.id),
        });
      }
    }
  }

  const fixture: Fixture = {
    repo: `${target.repo.owner}/${target.repo.repo}`,
    since: target.since,
    until: target.until,
    recordedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    responses,
  };
  const dir = join(process.cwd(), "test", "fixtures");
  mkdirSync(dir, { recursive: true });
  // One response per line keeps the file small and its diffs readable.
  const { responses: all, ...meta } = fixture;
  const lines = Object.keys(all)
    .sort()
    .map((k) => `  ${JSON.stringify(k)}: ${JSON.stringify(all[k])}`);
  const head = JSON.stringify(meta).slice(0, -1);
  writeFileSync(join(dir, target.file), `${head},\n"responses": {\n${lines.join(",\n")}\n}}\n`);
  console.log(
    `${target.file}: ${runs.length} runs, jobs for ${selected.length}, ${Object.keys(responses).length} responses`,
  );
}

const token = resolveToken({ env: process.env, ghToken: tokenFromGhCli }).token;
if (!token) {
  console.error("Recording needs a token: set GITHUB_TOKEN or run `gh auth login`.");
  process.exit(1);
}
for (const target of TARGETS) await record(target, token);
