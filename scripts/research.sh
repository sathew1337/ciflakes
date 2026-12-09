#!/usr/bin/env bash
# Runs `ciflakes --json --days 30` on every repository in <dir>/repos.csv and
# keeps one JSON file per repository. Repositories that already have a file
# are skipped, so the script can be stopped and started again. Before each
# repository it checks the rate limit and waits for the reset when fewer
# than MIN_REMAINING requests are left.
#
#   npm run build && scripts/research.sh research/2026-12
#   node scripts/research-csv.mjs research/2026-12 > research/2026-12/summary.csv
set -u
dir=${1:?usage: scripts/research.sh <dir>}
days=${DAYS:-30}
min_remaining=${MIN_REMAINING:-2000}
cli="$(cd "$(dirname "$0")/.." && pwd)/dist/cli.js"
mkdir -p "$dir/logs"
[ -f "$dir/runs.tsv" ] || printf 'repo\trequests\tseconds\texit\tfetched_at\n' > "$dir/runs.tsv"

wait_for_limit() {
  local remaining reset now
  read -r remaining reset < <(gh api rate_limit --jq '.resources.core | "\(.remaining) \(.reset)"')
  if [ "$remaining" -lt "$min_remaining" ]; then
    now=$(date +%s)
    echo "$(date -u +%H:%M) $remaining requests left, waiting $(( (reset - now + 30) / 60 )) min for the reset"
    sleep $(( reset - now + 30 ))
  fi
}

tail -n +2 "$dir/repos.csv" | while IFS=, read -r repo _language; do
  name=${repo/\//__}
  [ -s "$dir/$name.json" ] && continue
  wait_for_limit
  start=$(date +%s)
  node "$cli" "$repo" --days "$days" --json --verbose > "$dir/$name.json.tmp" 2> "$dir/logs/$name.log" < /dev/null
  code=$?
  seconds=$(( $(date +%s) - start ))
  requests=$(grep -o '^requests: [0-9]*' "$dir/logs/$name.log" | grep -o '[0-9]*$')
  if [ "$code" -eq 0 ]; then mv "$dir/$name.json.tmp" "$dir/$name.json"; else rm -f "$dir/$name.json.tmp"; fi
  printf '%s\t%s\t%s\t%s\t%s\n' "$repo" "${requests:-}" "$seconds" "$code" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$dir/runs.tsv"
  echo "$(date -u +%H:%M) $repo: exit $code, ${requests:-?} requests, ${seconds}s"
  sleep 5
done
