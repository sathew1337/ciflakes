# Method

Notes for the chart [docs/flaky-hours-2026-12.png](../../docs/flaky-hours-2026-12.png).

**Data.** ciflakes 0.1.0, GitHub Actions API, 50 popular public repositories, completed runs from 9 November to 9 December 2026, collected on 9 December 2026.

**Counted.** A job attempt that failed, or hit `timeout-minutes`, and then passed on the same commit: in a re-run of the same workflow run, or for push, merge_group and schedule events in a later run. The hours are the run time of those failed attempts, not time spent waiting.

**Not counted.** Manual cancels and skipped jobs. Failures never re-run or fixed by a new commit, so the totals are a floor. Aggregate "all green" jobs. Separate pull request runs, which each test a fresh merge with the base branch.

**Cannot be told apart.** Logs were not read, so a lost runner or a failed download counts the same as a flaky test.

**Reading it.** Hours grow with the number of runs and the length of each job. The chart shows where retry time goes, not how well a project is run.

Three repositories were recounted by hand and matched. Full table, checks and scripts: [README.md](README.md).
