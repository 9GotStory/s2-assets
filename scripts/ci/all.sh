#!/usr/bin/env bash
# Runs the four jobs that CI Gate requires locally, and reports them for a pull request's Evidence.
# Two steps of CI's browser job stay in CI, because only CI starts their Compose stack: auth.spec.ts
# (e2e.sh --auth) and the HTTP smoke test.
#
#   scripts/ci/all.sh [--base <rev>]
#
#   --base <rev>  passed to quality.sh, for `git diff --check` and the glossary check against <rev>.
#
# security-scan.sh runs first (#272 retro 2). Its result changes with the advisory databases as well
# as with the code, and it takes about a minute. When it fails, the other jobs are not run, because its
# fix changes the tree they would test: a lockfile, a Containerfile or an exception. Once it passes,
# every other job runs, so one failure does not hide another. Each job's log goes in a new
# temporary directory. The output ends with a Markdown table of the results, and the exit status is non-zero
# when any job failed. Each job takes the host's job lock itself (common.sh), so this script sources
# nothing from there: holding the lock here would leave the first job waiting for it.
#
# A run takes about 30 minutes, past a 10-minute foreground command limit, so start it in the
# background on its own. Leave the tree as it is until the table prints: e2e.sh copies the tree when
# its job starts, so an edit made meanwhile reaches some jobs and not others. When HEAD or the tree
# at the end differs from the start, or git cannot tell, the run fails and says its results are void
# (#100). It compares the two ends only: an edit undone before the run ends goes unseen.
set -euo pipefail
cd "$(dirname "$0")/../.."

base=
while (($#)); do
  case $1 in
    --base) base=${2:?--base needs a revision}; shift 2 ;;
    *) echo "all.sh: unknown argument: $1" >&2; exit 2 ;;
  esac
done
scripts/dev/memory-note.sh all.sh
# On disk unless TMPDIR says where, as security-scan.sh's archives are (#342 retro item 1).
log_dir=$(mktemp -d -p "${TMPDIR:-/var/tmp}" s2-assets-ci.XXXXXX)

# HEAD, and the tree that `git add -A` would commit on it, staged in a scratch index. Prints nothing
# when a step fails: a command substitution runs without errexit, so each step is chained.
snapshot() {
  local index="$log_dir/index" head tree
  cp -- "$(git rev-parse --git-path index)" "$index" &&
    GIT_INDEX_FILE=$index git add -A &&
    head=$(git rev-parse --short HEAD) &&
    tree=$(GIT_INDEX_FILE=$index git write-tree) &&
    [[ -n $head && -n $tree ]] &&
    echo "HEAD $head, tree ${tree:0:12}"
  rm -f -- "$index"
}
started_on=$(snapshot)

status=0
rows=()
# Set once a job's failure means the ones after it are not run.
skip=

# Runs one job: $1 names it, $2 matches the log lines that state its result, the rest is its command.
# While `skip` holds a reason, it records the job as not run, with that reason.
run_job() {
  local name=$1 pattern=$2 log="$log_dir/$1.log" result=passed detail
  shift 2
  if [[ -n $skip ]]; then
    rows+=("| \`$*\` | not run | $skip |")
    echo "all.sh: $name: not run"
    return
  fi
  echo "all.sh: $name: running, log in $log"
  "$@" >"$log" 2>&1 || { result=failed; status=1; }
  # vitest and Playwright colour their summary lines.
  detail=$(sed -E 's/\x1b\[[0-9;]*m//g' "$log" | grep -E "$pattern" | sed -E 's/^ +//; s/ +/ /g; s/ \| /, /g' | awk 'NR > 1 { printf "; " } { printf "%s", $0 }' || true)
  # #102 retro: a failed job names the signs of a host cause its log shows, so a rerun is not mistaken
  # for a fix; a hook timeout can also be a hang in the code.
  if [[ $result == failed ]]; then
    local causes
    causes=$(grep -ohiE 'disk quota exceeded|no space left on device|hook timed out in [0-9]+ms' "$log" | sort -fu | paste -sd ',' - | sed 's/,/, /g' || true)
    if [[ -n $causes ]]; then
      detail="${detail:+$detail; }log shows: $causes"
    fi
  fi
  rows+=("| \`$*\` | $result | ${detail:-no result line in the log} |")
  echo "all.sh: $name: $result"
}

quality_args=()
[[ -z $base ]] || quality_args=(--base "$base")

run_job security 'no HIGH or CRITICAL finding|findings, or a failed scan|within 14 days' scripts/ci/security-scan.sh
((status == 0)) || skip='security-scan.sh failed first, and its fix changes the tree this would test'
run_job quality '^quality\.sh: diff checks against .* passed|^ *Tests +' scripts/ci/quality.sh "${quality_args[@]}"
run_job integration '^ *(Test Files|Tests) +' scripts/ci/integration.sh
run_job e2e '^ *[0-9]+ (passed|failed|flaky|skipped|did not run)' scripts/ci/e2e.sh

# Each job logs the commit it tested as its first line.
tested=$(sed -n 's/^security-scan\.sh: testing //p' "$log_dir/security.log" | head -1)
ended_on=$(snapshot)

echo
if [[ -z $started_on || $ended_on != "$started_on" ]]; then
  status=1
  echo "all.sh: VOID: the run started on ${started_on:-a tree git could not read} and ended on" \
    "${ended_on:-a tree git could not read}, so the jobs below may"
  echo 'have tested different code. Run it again and leave the tree alone until the table prints.'
  echo
fi
echo "Results at ${tested:-an unknown commit}:"
echo
echo '| Job | Result | Detail |'
echo '|---|---|---|'
printf '%s\n' "${rows[@]}"
echo
echo 'Not run here: auth.spec.ts and the HTTP smoke test, which only CI runs.'
echo "Logs: $log_dir"
exit "$status"
