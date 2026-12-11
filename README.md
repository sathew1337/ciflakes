<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sathew1337/ciflakes/main/docs/banner-dark.png">
  <img alt="ciflakes: find the GitHub Actions jobs that fail, pass on re-run, and waste CI hours" src="https://raw.githubusercontent.com/sathew1337/ciflakes/main/docs/banner-light.png" width="100%">
</picture>

# ciflakes

[![npm](https://img.shields.io/npm/v/ciflakes)](https://www.npmjs.com/package/ciflakes)
[![CI](https://github.com/sathew1337/ciflakes/actions/workflows/ci.yml/badge.svg)](https://github.com/sathew1337/ciflakes/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

English | [简体中文](README.zh-CN.md)

Find the GitHub Actions jobs that fail, get re-run, and pass on the same commit, and see how much CI time they cost.

ciflakes reads the run history your repository already has. You don't need to add config, create an account or change your workflows.

```sh
npx ciflakes owner/repo
```

![ciflakes running on vitejs/vite](https://raw.githubusercontent.com/sathew1337/ciflakes/main/docs/demo.gif)

This is the real report for [vitejs/vite](https://github.com/vitejs/vite) on 9 December 2026:

```
vitejs/vite · last 30 days · 5,328 runs

101 flaky failures in 8 jobs wasted 3h 48m of runner time and took 86 retries.
Median wait before a retry: 6m 56s.

WASTED  FAILED   RUNS   RATE  JOB
2h 35m      62  1,011   6.1%  CI / Build&Test: node-26, windows-latest
   25m       8    948   0.8%  CI / Build&Test: node-26, macos-latest
   19m       9    949   0.9%  CI / Build&Test: node-20, ubuntu-latest
   12m       9    948   0.9%  CI / Build&Test: node-22, ubuntu-latest
 8m 7s       6    946   0.6%  CI / Build&Test: node-26, ubuntu-latest
 7m 6s       4    943   0.4%  CI / Build&Test: node-24, ubuntu-latest
   28s       2    319   0.6%  ecosystem-ci trigger / trigger
   20s       1      9  11.1%  Prepare Release / Prepare release PR

Left out 1 pull request check of the title or labels, which pass on a re-run
once the pull request is fixed: Semantic Pull Request / Semantic Pull Request.
```

One Windows job, `node-26, windows-latest`, accounts for 62 of the 101 flaky failures and 2h 35m of the 3h 48m. That is the job to look at first.

## Contents

- [Why](#why)
- [Install](#install)
- [Quick start](#quick-start)
- [How ciflakes decides a job is flaky](#how-ciflakes-decides-a-job-is-flaky)
- [Examples](#examples)
- [GitHub Action](#github-action)
- [Configuration](#configuration)
- [Rate limits and caching](#rate-limits-and-caching)
- [What ciflakes does not do](#what-ciflakes-does-not-do)
- [FAQ](#faq)
- [Contributing](#contributing)
- [License](#license)

## Why

When CI goes red, someone has to answer one question: is this a real failure or did it just fail again? Most teams answer it by clicking "Re-run failed jobs" and waiting. The Actions tab won't show you how often that happens, which jobs cause it, or how many runner hours it eats.

ciflakes answers that from data you already have:

- which jobs failed and then passed without any change to the code
- how often each of them does it
- how many runner minutes the failed attempts took
- how long people waited before re-running

## Install

You need Node.js 22 or newer.

Run it without installing:

```sh
npx ciflakes owner/repo
```

Or install it globally:

```sh
npm install -g ciflakes
```

ciflakes needs a GitHub token to get a usable rate limit. If you have the [GitHub CLI](https://cli.github.com) and you're logged in, ciflakes picks up its token automatically. Otherwise, set `GITHUB_TOKEN`:

```sh
export GITHUB_TOKEN=ghp_...   # a classic token with no scopes works for public repositories
```

For private repositories, the token needs read access to Actions on that repository. A fine-grained token with "Actions: Read-only" is enough.

Without a token ciflakes still runs, but GitHub allows 60 requests per hour, which covers only a small repository or a short period.

## Quick start

```sh
# Last 30 days of your repository
npx ciflakes my-org/my-repo

# Only the main CI workflow, last 14 days
npx ciflakes my-org/my-repo --workflow ci.yml --days 14

# Any public repository works, for example
npx ciflakes vitejs/vite
```

`owner/repo` is the part of the repository's GitHub URL after `github.com/`.

Inside a clone of a GitHub repository you can leave it out:

```sh
cd my-repo
npx ciflakes
```

ciflakes then reads the repository from `git remote`: `origin` first, then `upstream`, then any other remote on github.com. It prints which one it used.

The first run on a busy repository can take a minute or two. Later runs read most responses from the local cache and finish in seconds.

## How ciflakes decides a job is flaky

A job counts as flaky when it fails and then passes **on the same commit**. ciflakes looks for two patterns:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sathew1337/ciflakes/main/docs/how-it-works-dark.png">
  <img alt="Three cases. Re-run of the same run: attempt 1 fails, attempt 2 passes, counted as flaky. Another run on the same commit: run 1 fails, run 2 passes, counted as flaky. The job fails in every attempt: a real failure, not counted." src="https://raw.githubusercontent.com/sathew1337/ciflakes/main/docs/how-it-works-light.png" width="100%">
</picture>

1. **Re-run of the same workflow run.** Attempt 1 of a job ends in `failure` or `timed_out`, and a later attempt of the same run ends in `success`. This is what happens when someone clicks "Re-run failed jobs".
2. **Another run on the same commit.** Two runs of the same workflow, triggered by the same event, on the same `head_sha`. The earlier one has a failed job, and the later one has the same job passing. This is what happens when someone re-triggers a workflow manually or pushes the same commit again. It applies to `push`, `merge_group` and `schedule` runs only: a `pull_request` run tests a merge with the base branch and can depend on the title or labels, so a later pass can have a real reason.

An event is counted once even when it matches both patterns.

What is not counted:

- `cancelled`, `skipped` and `startup_failure` results
- jobs that failed in every attempt, which are real failures
- a push run and a pull request run on the same commit, because they are different events and can legitimately behave differently
- a job that started only after another job of the same attempt had failed, such as an "all checks passed" job (these are listed under the report)
- pull request checks of the title or labels, which pass on a re-run once someone fixes the pull request (also listed)

A job stopped by `timeout-minutes` ends as `cancelled`. ciflakes reads GitHub's annotation on such jobs and counts the ones that timed out.

Jobs are matched by their full name, including matrix values, so `test (node 20)` and `test (node 22)` are reported separately.

The numbers in the report:

| Column | Meaning |
|---|---|
| `WASTED` | Total duration of the failed attempts that later passed |
| `FAILED` | Flaky failures of this job: failed attempts followed by a passing one |
| `RUNS` | Executions of this job in the period. Skipped jobs and the copies GitHub makes of passed jobs on "Re-run failed jobs" don't count |
| `RATE` | `FAILED` divided by `RUNS`. Red from 5% |

Above the table, "retries" counts the re-runs that followed a flaky failure, and "median wait before a retry" is the median time between the end of a failed attempt and the start of the next one. A job is listed once per workflow, sorted by wasted time. Past 20 jobs, the rest are summed up in one line.

ciflakes can't tell a flaky test from a flaky runner, network or third-party service. All of them show up as flaky jobs, and in each case the time is still wasted.

## Examples

Machine-readable output:

```sh
npx ciflakes sathew1337/ciflakes-sandbox --days 7 --json
```

For [ciflakes-sandbox](https://github.com/sathew1337/ciflakes-sandbox), on 9 December 2026:

```json
{
  "repo": "sathew1337/ciflakes-sandbox",
  "since": "2026-12-02T14:48:00.195Z",
  "until": "2026-12-09T14:48:00.195Z",
  "runs": 36,
  "jobs": [
    {
      "name": "test (slow)",
      "workflow": "Flaky",
      "executions": 13,
      "flakyFailures": 2,
      "flakyRate": 0.153846,
      "timeouts": 2,
      "wastedSeconds": 145,
      "lastFailureAt": "2026-12-09T14:13:43Z",
      "lastFailureUrl": "https://github.com/sathew1337/ciflakes-sandbox/actions/runs/48321035100/job/148363295336"
    },
    {
      "name": "test (random)",
      "workflow": "Flaky",
      "executions": 15,
      "flakyFailures": 3,
      "flakyRate": 0.2,
      "timeouts": 0,
      "wastedSeconds": 9,
      "lastFailureAt": "2026-12-09T00:53:53Z",
      "lastFailureUrl": "https://github.com/sathew1337/ciflakes-sandbox/actions/runs/48200089565/job/147949893841"
    }
  ],
  "hiddenJobs": 0,
  "summaryJobs": [],
  "prCheckJobs": [],
  "previous": null,
  "totals": {
    "flakyFailures": 5,
    "reruns": 5,
    "wastedSeconds": 154,
    "medianWaitSeconds": 17
  }
}
```

`jobs` leaves out jobs hidden by `--min-reruns` (counted in `hiddenJobs`), while `totals` cover all jobs. `summaryJobs` and `prCheckJobs` list the jobs left out of both. `previous` is `null` unless the previous period was fetched with `--trend` or found whole in the cache, and `wastedChangePercent` is `null` when that period had no wasted time.

Markdown, for pasting into an issue or a team chat:

```sh
npx ciflakes my-org/my-repo --markdown | pbcopy    # macOS; on Linux use xclip or wl-copy
```

Compare wasted time with the previous period of the same length:

```sh
npx ciflakes my-org/my-repo --trend
```

Without `--trend`, the comparison still shows up when the local cache already has the whole previous period, for example after a run with twice the `--days`. Nothing is fetched for it then, and if any part is missing the comparison is left out.

A badge for your README:

```sh
npx ciflakes my-org/my-repo --badge flaky.svg
```

![flaky CI badge of ciflakes-sandbox](https://raw.githubusercontent.com/sathew1337/ciflakes-sandbox/main/flaky.svg)

The badge shows the share of job executions that were flaky failures. Below 1% it's green, up to 5% it's yellow, and above 5% it's red. When rounding to one decimal would cross a threshold, it shows two: 0.95% stays 0.95% on a green badge. It draws its own background, so it looks the same in GitHub's light and dark themes. See it in [ciflakes-sandbox](https://github.com/sathew1337/ciflakes-sandbox).

Jobs are fetched only for runs with re-runs or mixed results, so for the rest the badge counts a typical run of each workflow, taken from the fetched runs or from one recent run. Runs whose jobs were all skipped count as none. This costs one extra request per workflow that had no re-runs.

Only show jobs that were re-run at least 3 times:

```sh
npx ciflakes my-org/my-repo --min-reruns 3
```

## GitHub Action

The same package runs as an Action in two modes.

### `report`: a weekly issue

Creates an issue labelled `ciflakes` with the report, and writes the same report to the job summary. Later runs edit that issue instead of opening a new one. ciflakes finds it by the label and a hidden marker in the body, so it never edits an issue someone else wrote. Close the issue and the next run opens a fresh one.

See it in [ciflakes-sandbox](https://github.com/sathew1337/ciflakes-sandbox/issues?q=label%3Aciflakes).

```yaml
# .github/workflows/ciflakes-report.yml
name: Flaky CI report
on:
  schedule:
    - cron: "0 7 * * 1"   # Mondays 07:00 UTC
  workflow_dispatch:

permissions:
  actions: read
  issues: write

jobs:
  report:
    runs-on: ubuntu-latest
    steps:
      - uses: sathew1337/ciflakes@v1
        with:
          mode: report
          days: 7
```

### `annotate`: a note on pull requests

When a workflow fails on a pull request and the failed job has been flaky in the last 30 days, ciflakes leaves one comment on the pull request:

> `e2e (chromium, shard 2/4)` failed here. It failed and then passed on the same commit 12 times in the last 30 days, so this may not be caused by your change. [Latest flaky failure](#).

If the failed job has no flaky history, ciflakes stays silent. If a later run of the workflow fails again, ciflakes edits its comment instead of adding a new one, so a pull request gets at most one comment per watched workflow. Summary jobs and pull request title checks never count as flaky. When the report issue exists and the token may read issues, the comment links to it.

```yaml
# .github/workflows/ciflakes-annotate.yml
name: Flaky CI note
on:
  workflow_run:
    workflows: ["CI"]        # the name of the workflow to watch
    types: [completed]

permissions:
  actions: read
  pull-requests: write
  issues: read               # optional, for the link to the report issue

jobs:
  annotate:
    if: github.event.workflow_run.conclusion == 'failure'
    runs-on: ubuntu-latest
    steps:
      - uses: sathew1337/ciflakes@v1
        with:
          mode: annotate
```

ciflakes never checks out or runs code from the pull request. It only reads run metadata through the API, so it is safe to use with `workflow_run` on pull requests from forks.

### Action inputs

| Input | Default | Description |
|---|---|---|
| `mode` | `report` | `report` or `annotate` |
| `days` | `30` | Length of the period to analyse |
| `workflow` | all | Limit to one workflow file name, for example `ci.yml` |
| `min-reruns` | `1` | Hide jobs re-run fewer times than this |
| `label` | `ciflakes` | Label of the report issue (`report` mode) |
| `token` | `${{ github.token }}` | Token used for API calls |

### Action outputs

| Output | Description |
|---|---|
| `issue-number` | Number of the report issue |
| `issue-url` | Link to the report issue |
| `flaky-failures` | Flaky failures in the period |
| `wasted-seconds` | Runner time they cost, in seconds |
| `flaky-jobs` | `annotate`: the failed jobs that have been flaky |
| `comment-url` | `annotate`: link to the comment, when one was written |

The default `GITHUB_TOKEN` allows 1,000 API requests per hour per repository. That is enough for a weekly report on most repositories. For very busy repositories, use `days: 7` or pass a token with a higher limit.

## Configuration

ciflakes has no config file. Everything is set by flags or environment variables.

| Flag | Default | Description |
|---|---|---|
| `owner/repo` | from `git remote` | Repository to analyse. Needed only outside a clone of a GitHub repository |
| `--days <n>` | `30` | Length of the period, counted back from now |
| `--workflow <file>` | all | Only this workflow: file name (`ci.yml`, which also finds `ci.yaml`), path or name. Repeat for more |
| `--branch <name>` | all | Only runs on this branch. Repeat for more |
| `--min-reruns <n>` | `1` | Hide jobs re-run fewer times than this |
| `--trend` | off | Also fetch the previous period and show the change in wasted time. Without it, the change is shown only when the cache has the whole previous period |
| `--json` | off | Print JSON instead of the table |
| `--markdown` | off | Print a Markdown table |
| `--badge <file>` | off | Write an SVG badge to this file |
| `--token <token>` | see below | GitHub token |
| `--no-cache` | off | Ignore and don't write the local cache |
| `--verbose` | off | Print request counts and cache hits to stderr |

The token is taken from the first of these that is set: `--token`, `GITHUB_TOKEN`, `GH_TOKEN`, or `gh auth token`.

| Variable | Description |
|---|---|
| `GITHUB_TOKEN`, `GH_TOKEN` | GitHub token |
| `CIFLAKES_CACHE_DIR` | Cache location, default `~/.cache/ciflakes` |
| `NO_COLOR` | Disable colours |
| `FORCE_COLOR` | Use colours even when the output is not a terminal |

## Rate limits and caching

To keep the number of requests low, ciflakes:

- lists workflow runs one day at a time (the API returns at most 1,000 runs per filtered query)
- fetches job details only for runs that were re-run or that share a commit with a run that had a different result
- caches every response under `~/.cache/ciflakes` and sends conditional requests with `If-None-Match`. GitHub doesn't count `304 Not Modified` responses to authenticated requests against your rate limit.
- never asks again about completed runs older than 7 days

Run with `--verbose` to see how many requests were made and how many came from the cache.

## What ciflakes does not do

- It doesn't find flaky **tests** inside a job, only flaky **jobs**. Test-level detection needs JUnit reports or log parsing and is planned.
- It doesn't count a job as flaky when the later pass came from another pull request run on the same commit, because the title, labels or base branch may have changed in between.
- `RUNS` is exact only for runs that had a re-run or a mixed result. Every other completed run of the workflow is assumed to have run the job once, so for a job that runs only sometimes, `RUNS` can be too high and `RATE` a little low.
- It doesn't work with GitHub Enterprise Server.
- It supports GitHub Actions only.
- It doesn't re-run, skip or quarantine anything. It only reads and reports.
- It doesn't calculate costs in money. Runner prices differ by runner type and plan, so the report shows time.
- It doesn't send data anywhere except `api.github.com`. There is no telemetry.

## FAQ

**Does it work on repositories I don't own?**
Yes, on any public repository. Run history of public repositories is public. For private repositories you need a token with read access to Actions.

**Why does my number differ from what I see in the Actions tab?**
Runs that were still in progress when ciflakes fetched data are skipped. Cancelled runs are ignored. Push and pull request runs on the same commit aren't compared with each other. Run with `--verbose` and `--json` to see what was counted.

**A job failed because of a GitHub outage. Is that flaky?**
ciflakes counts it, because the job failed and then passed on the same commit. It can't tell why the job failed. If an outage dominates one week, shorten the period with `--days`.

**Does it slow down my CI?**
No. The CLI runs on your machine. The Action runs as a separate workflow after your CI finishes and only makes API calls.

**Is it safe to run `annotate` on pull requests from forks?**
The Action reads run metadata through the API and doesn't check out or execute any code from the pull request. Keep the permissions from the example above, and don't add a checkout step to that workflow.

**Can I use it with GitHub Enterprise Server?**
Not yet.

**How long does the first run take?**
It depends on how many runs the repository has. A repository with a few hundred runs a month finishes in seconds. One with thousands of runs can take a few minutes the first time. Later runs mostly read from the cache.

**Where is the cache and how do I clear it?**
In `~/.cache/ciflakes` (or `CIFLAKES_CACHE_DIR`). Delete the folder to clear it. To skip it for one run, use `--no-cache`.

## Contributing

Issues and pull requests are welcome. If ciflakes marks a job as flaky when it isn't, or misses one, please open an issue with the repository, the run URL and what you expected. Those reports make the detection rules better.

```sh
git clone https://github.com/sathew1337/ciflakes
cd ciflakes
npm install
npm test          # runs against recorded API responses, no network needed
npm run build
node dist/cli.js owner/repo
```

## License

[MIT](LICENSE)
