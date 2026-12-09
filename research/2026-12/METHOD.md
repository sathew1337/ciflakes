# Method

This note goes with the chart [docs/flaky-hours-2026-12.png](../../docs/flaky-hours-2026-12.png) (top 15 of 50 repositories by hours).

**Data.** ciflakes 0.1.0 read the GitHub Actions API for 50 popular public repositories on 9 December 2026. Each repository covers the 30 days before its own run, so the windows run from 9 November to 9 December 2026 and differ by up to 5 hours. Only completed workflow runs are included.

**What counts as a flaky failure.** A job attempt that failed and was followed by a passing attempt of the same job on the same commit: either a re-run inside the same workflow run, or, for push, merge_group and schedule events, a later run of the same workflow. A job stopped by `timeout-minutes` counts as failed.

**What the hours are.** The run time of those failed attempts, from the job's start to its end. It is runner time, not the time people waited, and it does not include queueing.

**What is not counted.**
- Manual cancels, skipped jobs and startup failures.
- Failures that were never re-run, or that were fixed by a new commit, so the totals are a floor.
- Aggregate "all green" jobs, which only repeat the result of the jobs they wait for.
- A failed pull request run followed by a separate passing run on the same commit, because each pull request run tests a fresh merge with the base branch. Re-runs inside one pull request run do count.

**What cannot be told apart.** Logs were not read. A runner that lost its network, a rate-limited download and a test with a race all look the same: failed, then passed on retry.

**How to read the chart.** The hours grow with the number of runs and the length of each job. A repository with long test suites collects hours faster than one with short jobs and the same failure rate, so the chart shows where retry time goes, not how well a project is run.

**Checks.** Three repositories were recounted by hand from the API with a separate script and matched. Details, the full table and the scripts to repeat the run are in [README.md](README.md).
