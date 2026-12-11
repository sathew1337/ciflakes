# Changelog

## 0.2.0 (2026-12-11)

- Inside a clone of a GitHub repository, `ciflakes` works without `owner/repo`. It reads the repository from `git remote`: `origin` first, then `upstream`, then any other remote on github.com, and prints which one it used. HTTPS, SSH and `git://` URLs are understood. Remotes on other hosts are skipped.
- With no arguments and no GitHub remote, `ciflakes` still prints the help. With flags only, it asks for `owner/repo` and exits with code 2.
- The README is also available in Simplified Chinese.

## 0.1.0 (2026-12-09)

First release.

### CLI

- `ciflakes owner/repo` reports the jobs that failed and then passed on the same commit in the last 30 days. For each job it shows the wasted runner time, the flaky failures, the executions and the rate, plus the number of retries and the median wait before one.
- Two rules: a re-run of the same workflow run (rule A), and two runs of the same workflow on the same commit for `push`, `merge_group` and `schedule` (rule B).
- Jobs that time out are counted from GitHub's annotation. Summary jobs and pull request title or label checks are left out and listed under the report.
- `--days`, `--workflow` (file name, path or name, repeatable), `--branch` (repeatable), `--min-reruns`.
- `--json` and `--markdown` output.
- `--trend` compares wasted time with the previous period. Without the flag, the comparison is shown when the cache already has the whole previous period.
- `--badge <file>` writes an SVG badge with the share of job executions that were flaky failures.
- A disk cache with ETags under `~/.cache/ciflakes`. Completed runs older than 7 days are never asked about again.
- The token comes from `--token`, `GITHUB_TOKEN`, `GH_TOKEN` or `gh auth token`.

### GitHub Action

- `mode: report` keeps one issue labelled `ciflakes` up to date and writes the report to the job summary.
- `mode: annotate` runs on `workflow_run` and comments on a pull request when a failed job has been flaky. It stays silent when the failure looks real.
