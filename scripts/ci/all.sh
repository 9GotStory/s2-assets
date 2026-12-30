#!/usr/bin/env bash
# Runs the four jobs that CI Gate requires locally, in parts, and reports them for a pull request's Evidence.
# Two steps of CI's browser job stay in CI, because only CI starts their Compose stack: auth.spec.ts
# (e2e.sh --auth) and the HTTP smoke test.
#
#   scripts/ci/all.sh [--base <rev>]
#
#   --base <rev>  passed to quality.sh, for `git diff --check` and the glossary check against <rev>.
#
# Run it as a foreground call with a timeout of 10 minutes, then the command it prints, until it prints the table. A
# call starts no part that may end more than 9 minutes after the call began, its first part aside: past 10 minutes
# Claude Code moves the call to the background, where its low-memory reaper stopped four full runs from 2026-12-22 to
# 2026-12-26, #370's at journey 247 of 255 with no table (#370 retro 1, decision 8089819825). ALL_SH_MINUTES sets
# another limit, 0 none.
#
# The parts: security-scan.sh, quality.sh, integration.sh in quarters, and e2e.sh by whole spec files, since a spec's
# journeys continue one another. Each part's result is kept in $XDG_STATE_HOME/s2-assets-ci/all (~/.local/state by
# default) for the HEAD, tree and base it ran on, so a call takes up where the last one ended or was stopped. A second
# call for them while one runs exits 4: in #393 two calls sent together ran the same part (#393 retro). A new
# commit or an edit starts over. Once the table is out, the next call runs the failed parts again, and the
# table keeps the failure beside the pass.
#
# security-scan.sh runs first (#272 retro 2). Its result changes with the advisory databases as well
# as with the code, and it takes about a minute. When it fails, the other jobs are not run, because its
# fix changes the tree they would test: a lockfile, a Containerfile or an exception. Once it passes,
# every other part runs, so one failure does not hide another. Each part's log goes in a new
# temporary directory. The exit status is 0 when every part passed, 1 when one failed, 2 for a usage error, 3 when
# parts are left and 4 when another call runs them. Each job takes the host's job lock itself (common.sh), so this
# script sources nothing from there: holding the lock here would leave the first job waiting for it.
#
# Leave the tree as it is while a call runs: e2e.sh copies the tree when its job starts. When HEAD or the tree
# at a part's end differs from the call's start, or git cannot tell, the part is void and the call fails
# (#100). It compares the two ends only: an edit undone before the part ends goes unseen.
set -euo pipefail
cd "$(dirname "$0")/../.."

base=
again=scripts/ci/all.sh
while (($#)); do
  case $1 in
    --base) base=${2:?--base needs a revision}; again+=" --base $2"; shift 2 ;;
    *) echo "all.sh: unknown argument: $1" >&2; exit 2 ;;
  esac
done
minutes=${ALL_SH_MINUTES:-9}
[[ $minutes =~ ^[0-9]+$ ]] || { echo "all.sh: ALL_SH_MINUTES is a whole number of minutes, not \"$minutes\"" >&2; exit 2; }
limit=$((10#$minutes * 60))
# e2e.sh waits up to 10 minutes for a quiet host, which is a whole call. On a host at a load of 13 to 18, parts that
# waited 2 minutes ended 12 s short of the 10 (#370 retro 1).
export E2E_QUIET_MINUTES=${E2E_QUIET_MINUTES:-1}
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
[[ -n $started_on ]] || { echo 'all.sh: git could not read the tree' >&2; exit 1; }
tested="$(git rev-parse --short HEAD), tree $([[ -z $(git status --porcelain) ]] && echo clean || echo dirty)"

# The parts: a name, the seconds one may take on a busy host, and the command.
names=()
longest=()
commands=()
part() { names+=("$1"); longest+=("$2"); commands+=("${*:3}"); }
part security 240 scripts/ci/security-scan.sh
part quality 300 scripts/ci/quality.sh ${base:+--base "$base"}
for shard in 1 2 3 4; do
  part "integration-$shard" 420 scripts/ci/integration.sh tests/integration "--shard=$shard/4"
done
# Spec files in the order of their names, 200 KB at most to a part, a longer one alone, as a spec's time grows with its
# length: in #370 the two longest, 265 and 284 KB, took 345 and 245 s, and in #393 a part of 212 KB took 10.7 minutes at
# a load of about 20, past the call's 10 (#393 retro, decision 8143738308).
specs=()
size=0
group=1
add_journeys() {
  ((${#specs[@]})) || return 0
  part "e2e-$group" 480 scripts/ci/e2e.sh "${specs[@]}"
  group=$((group + 1)) specs=() size=0
}
for spec in apps/web/tests/e2e/*.spec.ts; do
  [[ $spec != */auth.spec.ts ]] || continue
  bytes=$(wc -c <"$spec")
  ((size + bytes <= 200 * 1024)) || add_journeys
  specs+=("tests/e2e/${spec##*/}")
  size=$((size + bytes))
done
add_journeys

# <part>: its result on the first line and what its log shows on the second; <part>.failed: what a failure before showed.
base_commit=none
[[ -z $base ]] || base_commit=$(git rev-parse --short "$base^{commit}")
key=${started_on//[^0-9a-zA-Z]/-}
results=${XDG_STATE_HOME:-$HOME/.local/state}/s2-assets-ci/all/$key-base-$base_commit
mkdir -p "$results"
# The parts run without descriptor 8, so that nothing one leaves running holds the lock.
exec 8>"$results/running"
flock --nonblock 8 || { echo "all.sh: another call runs these parts: wait for its end, then run $again" >&2; exit 4; }

# Runs one part: $1 names it, the rest is its command. It keeps its result once the part has ended.
run_part() {
  local name=$1 log="$log_dir/$1.log" result=passed detail pattern causes
  shift
  case $name in
    security) pattern='no HIGH or CRITICAL finding|findings, or a failed scan|within 14 days' ;;
    quality) pattern='^quality\.sh: diff checks against .* passed|^ *Tests +' ;;
    integration-*) pattern='^ *(Test Files|Tests) +' ;;
    e2e-*) pattern='^ *[0-9]+ (passed|failed|flaky|skipped|did not run)' ;;
  esac
  echo "all.sh: $name: running, log in $log"
  "$@" >"$log" 2>&1 8>&- || result=failed
  if [[ $(snapshot) != "$started_on" ]]; then
    echo "all.sh: VOID: HEAD or the tree changed while $name ran, so it may have tested different code. Its result is not" \
      "kept: leave the tree alone and run $again again" >&2
    exit 1
  fi
  # vitest and Playwright colour their summary lines.
  detail=$(sed -E 's/\x1b\[[0-9;]*m//g' "$log" | grep -E "$pattern" | sed -E 's/^ +//; s/ +/ /g; s/ \| /, /g' | awk 'NR > 1 { printf "; " } { printf "%s", $0 }' || true)
  # #102 retro: a failed job names the signs of a host cause its log shows, so a rerun is not mistaken
  # for a fix; a hook timeout can also be a hang in the code. Podman's "disk I/O error" is #370's.
  if [[ $result == failed ]]; then
    causes=$(grep -ohiE 'disk quota exceeded|no space left on device|disk I/O error|hook timed out in [0-9]+ms' "$log" | sort -fu | paste -sd ',' - | sed 's/,/, /g' || true)
    if [[ -n $causes ]]; then
      detail="${detail:+$detail; }log shows: $causes"
    fi
  fi
  printf '%s\n%s\n' "$result" "${detail:-no result line in the log}" >"$results/$name.new"
  mv -- "$results/$name.new" "$results/$name"
  echo "all.sh: $name: $result"
}

result_of() { [[ ! -f $results/$1 ]] || head -n 1 "$results/$1"; }

ran=0
for i in "${!names[@]}"; do
  [[ -z $(result_of "${names[i]}") ]] || continue
  if ((ran && limit && SECONDS + longest[i] > limit)); then
    left=0
    for name in "${names[@]}"; do [[ -n $(result_of "$name") ]] || left=$((left + 1)); done
    echo "all.sh: $left of the ${#names[@]} parts are left. Run them with:"
    echo "$again"
    exit 3
  fi
  read -ra command <<<"${commands[i]}"
  run_part "${names[i]}" "${command[@]}"
  ran=1
  [[ ${names[i]} != security || $(result_of security) == passed ]] || break
done

status=0
echo
echo "Results at $tested:"
echo
echo '| Job | Result | Detail |'
echo '|---|---|---|'
for i in "${!names[@]}"; do
  name=${names[i]}
  result=$(result_of "$name")
  if [[ -z $result ]]; then
    echo "| \`${commands[i]}\` | not run | security-scan.sh failed first, and its fix changes the tree this would test |"
    continue
  fi
  detail=$(sed -n 2p "$results/$name")
  [[ ! -f $results/$name.failed ]] || detail+="; failed before: $(awk 'NR > 1 { printf "; " } { printf "%s", $0 }' "$results/$name.failed")"
  echo "| \`${commands[i]}\` | $result | $detail |"
  if [[ $result == failed ]]; then
    status=1
    # The next call runs it again.
    sed -n 2p "$results/$name" >>"$results/$name.failed"
    rm -- "$results/$name"
  fi
done
echo
echo 'Not run here: auth.spec.ts and the HTTP smoke test, which only CI runs.'
echo "Logs: $log_dir"
exit "$status"
