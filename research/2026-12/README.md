# 50 repositories, 30 days (December 2026)

![CI hours lost to flaky failures in 30 days, top 15 of 50 repositories](../../docs/flaky-hours-2026-12.png)

A one-page summary of the method is in [METHOD.md](METHOD.md). The chart is drawn by `node scripts/research-chart.mjs research/2026-12 > docs/flaky-hours-2026-12.svg` and turned into PNG on a Mac by `swift scripts/svg2png.swift docs/flaky-hours-2026-12.svg docs/flaky-hours-2026-12.png 1200 675 1`.

On 9 December 2026, ciflakes 0.1.0 ran against 50 popular public repositories with `--days 30 --json`. Each repository got its own 30-day window ending at the moment its run started, between 15:54 and 20:29 UTC, so the windows differ by up to 5 hours.

## Files

| File | What it holds |
|---|---|
| `repos.csv` | the 50 repositories and the main language GitHub reports for each |
| `<owner>__<repo>.json` | the full `--json` output for one repository |
| `summary.csv` | one row per repository, built from the JSON files |
| `runs.tsv` | requests, seconds and exit code of every ciflakes run, including the two that failed and were run again |

To repeat it, with a token in `GITHUB_TOKEN` or `gh` logged in:

```sh
npm run build
scripts/research.sh research/2026-12
node scripts/research-csv.mjs research/2026-12 > research/2026-12/summary.csv
```

The script skips repositories that already have a JSON file and waits for the rate limit to reset when fewer than 2,000 requests are left.

## How the 50 were chosen

Well-known projects across languages (12 Rust, 11 JavaScript or TypeScript, 8 Python, 8 Go, 3 PHP and 8 others), each with GitHub Actions runs in the 30 days before 9 December. Five candidates were left out: ziglang/zig had no runs in that window, pallets/flask had 31, and grafana/grafana, babel/babel and webpack/webpack were dropped to keep the run inside two rate-limit windows. The list is a convenience sample of large projects, not a random one.

## Totals

| | |
|---|---:|
| Workflow runs | 407,482 |
| Flaky failures | 2,549 |
| of which timeouts | 181 |
| Time spent in failed attempts that were flaky | 394.0 h |
| Repositories with no flaky failure | 5 |
| Median per repository | 1.3 h |
| API requests | 17,060 |
| Wall time | 3 h 22 min, including two waits for the rate limit |

facebook/react and tokio-rs/tokio stopped on a 504 and a 502 from GitHub on the first pass and were run again a few minutes later. `runs.tsv` keeps both attempts.

## Columns of summary.csv

`flaky_failures`, `reruns`, `wasted_hours` and `median_wait_minutes` are the report totals. `flaky_jobs` counts every job with at least one flaky failure, including the ones the text report hides. `top_job` is the job with the most wasted time. `summary_jobs_left_out` and `pr_checks_left_out` count jobs ciflakes does not score: aggregate "all green" jobs and checks that only mirror other jobs. `wasted_hours` is the run time of the failed attempts, not the time people spent waiting.

## Checked by hand

Three repositories were recounted by a separate script that reads the runs and jobs straight from the GitHub API with `gh api` and shares no code with ciflakes. It applies the same two rules: a job that failed and then passed in a later attempt of the same run, and a job that failed in one run and passed in a later run of the same workflow, event and commit (push, schedule and merge_group only).

| Repository | ciflakes | Separate count | Result |
|---|---|---|---|
| BurntSushi/ripgrep | 1 failure, 0.07 h | 1 failure, 0.07 h, same job | match |
| gohugoio/hugo | 6 failures in 2 jobs, 1.04 h | 6 failures in the same 2 jobs, 1.04 h | match |
| pytest-dev/pytest | 5 failures in 3 jobs, 0.18 h | 7 failures, 0.18 h | match once `test / check` is set aside |

The two extra failures in pytest belong to `test / check`, which runs `re-actors/alls-green` and only reports whether the jobs it needs passed. ciflakes lists it under `summaryJobs` with those same 2 failures and leaves it out of the totals, because counting it would count each underlying failure twice.

## Limits

- Logs were not read, so a job that failed for an infrastructure reason and a job that failed on a flaky test count the same.
- A failure that was never re-run, or was fixed by a new commit, is not counted, so the numbers are a floor.
- Runs still in progress at the end of the window are left out.
