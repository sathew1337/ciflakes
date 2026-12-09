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
import { prepareJobs, prepareRuns, stripHints, withUrl } from "../src/cache.js";
import { createClient, type Client } from "../src/github.js";
import type { Repo } from "../src/repo.js";
import { fetchJobs, selectRuns } from "../src/jobs.js";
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
      const others = selectRuns(runs)
        .filter((r) => !pair.includes(r) && r.runAttempt > 1)
        .slice(0, 4);
      return [...pair, ...others];
    },
  },
];

const ANNOTATION_FIELDS = ["annotation_level", "message", "title", "path", "start_line"];

type Json = Record<string, unknown>;
const pick = (o: Json, fields: string[]) => Object.fromEntries(fields.filter((f) => f in o).map((f) => [f, o[f]]));

function slim(url: URL, text: string): unknown {
  if (/\/actions\/runs$/.test(url.pathname)) return JSON.parse(prepareRuns(url, text).body);
  const data = JSON.parse(text) as Json;
  if (/\/jobs$/.test(url.pathname)) return JSON.parse(prepareJobs(text).body);
  if (/\/annotations$/.test(url.pathname)) return (data as unknown as Json[]).map((a) => pick(a, ANNOTATION_FIELDS));
  return data;
}

async function record(target: Target, token: string | undefined): Promise<void> {
  const responses: Record<string, unknown> = {};
  const recordingFetch: typeof globalThis.fetch = async (input, init) => {
    const response = await stripHints(globalThis.fetch)(input, init);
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
  const { jobs } = await fetchJobs(client, target.repo, selected, { concurrency: 1 });
  // Annotations tell a timeout apart from a manual cancel (task 8).
  for (const job of [...jobs.values()].flat()) {
    if (job.conclusion === "cancelled" || job.conclusion === "failure") {
      await client.request("GET /repos/{owner}/{repo}/check-runs/{check_run_id}/annotations", {
        ...target.repo,
        check_run_id: job.id,
      });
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
