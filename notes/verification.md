# Verification on public repositories

On 2026-12-09, ciflakes ran against ten public repositories for the last 14 days, plus astral-sh/ruff and denoland/deno for 30 days. Three of the jobs it flagged were checked by hand in the GitHub UI and the API, attempt by attempt.

## Runs

First run with an empty cache, `--days 14`:

| Repository | Runs | Flaky failures | Jobs | Wasted | Requests | Time |
|---|---:|---:|---:|---:|---:|---:|
| vitejs/vite | 2,436 | 22 | 5 | 55m | 53 | 35 s |
| pnpm/pnpm | 29,330 | 47 | 16 | 8h 21m | 502 | 337 s |
| biomejs/biome | 9,426 | 5 | 4 | 23m | 383 | 127 s |
| prettier/prettier | 2,301 | 2 | 2 | 2m 25s | 73 | 28 s |
| fastify/fastify | 776 | 1 | 1 | 4s | 225 | 45 s |
| nodejs/undici | 905 | 6 | 5 | 25m | 78 | 46 s |
| sveltejs/svelte | 2,108 | 0 | 0 | – | 61 | 30 s |
| pydantic/pydantic | 996 | 1 | 1 | 4m 29s | 30 | 20 s |
| tokio-rs/tokio | 764 | 5 | 3 | 6h 32m | 37 | 52 s |
| rust-lang/rust-analyzer | 780 | 1 | 1 | 4m 11s | 17 | 13 s |

All ten runs used 1,466 requests of the hourly limit of 5,000.

## Cases checked by hand

### vitejs/vite: `CI / Build&Test: node-26, windows-latest`

16 flaky failures in 417 executions. In the latest one, run 47987826146 (pull_request, commit 2bcacd4):

- attempt 1 failed at 04:39 in the step "Test serve (bundled dev)"
- attempt 2 of the same run, on the same commit, passed at 04:58

A test step failed and passed again without a code change, so this is a flaky test. **ciflakes is right.**

### tokio-rs/tokio: `CI / FreeBSD x86_64`

3 flaky failures, 6h 29m wasted. In run 47828657558 (push to master, commit feddb7f):

- attempt 1 ran from 13:17 to 19:17 and ended as `cancelled`. Its annotation reads "The job has exceeded the maximum execution time of 6h0m0s".
- attempt 2, the next day, passed in 8 minutes

The job hung until the six-hour limit and then passed on retry. ciflakes counted it as a timeout and the six hours as wasted. **ciflakes is right.**

### fastify/fastify: `pull request title check / pull-request-title-check`

1 flaky failure. In run 46160690275 (pull_request), attempt 1 failed with the annotation:

> Pull Request title "[backport 5.x] docs(ecosystem): add validonce (Backport #7272)" failed to pass match regex

Attempt 2, 44 seconds later, passed. The run's title is now "[Backport 5.x] … (backport #7272)": someone fixed the title and re-ran the job, and the action reads the pull request as it is at the time of the re-run. The code didn't change, but the input did. **ciflakes was wrong.**

denoland/deno had the same pattern in a later run of a PR title check, which is why rule B no longer applies to `pull_request` runs.

## Rule changes from this check

- **Pull request checks of the title or labels are left out.** A job counts as one when its workflow or job name contains "title", "label", "labeling", "semantic" or "conventional", and all its flakes are in `pull_request` or `pull_request_target` runs. These jobs are listed under the report as left out, not dropped silently. With this change, fastify has no flaky jobs left. In ruff, deno, pnpm, biome and vite, no other job was left out by this rule.
- **The summary job rule was checked again.** pnpm's `Rust CI / Dylint` jobs were left out as summary jobs. Their failures take 3 seconds, in the step "Verify change detection", right after "Detect Changes" failed, so leaving them out is right.

## Known limits

- The rate is a lower bound. Jobs are only fetched for runs with re-runs or mixed results, and every other completed run counts as one execution of each job of its workflow, even if that run skipped the job (see vite's `node-26, windows-latest`, which doesn't run on every workflow run).
- When a later run passes a job but fails on a different job, rule B doesn't check that group.
- The pull request check rule depends on job names. A title check with an unusual name still counts as flaky.
