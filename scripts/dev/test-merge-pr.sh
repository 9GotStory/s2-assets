#!/usr/bin/env bash
# Tests merge-pr.sh's first step, the CI job lock check (#312 retro item 3, decision 7506835146), with a stand-in gh
# that notes each call and fails, so that no case reaches GitHub, and a lock directory of its own:
#   (1) with no lock file, it goes on to gh: the stand-in's first call is the pull request's read;
#   (2) while another process holds the lock, it exits 1 before any gh call and names the holder's line;
#   (3) with the lock free once more, the same as (1).
# quality.sh runs it after the steps --quick stops at. Each case prints ok, or × with what it saw; the script exits 1
# when one failed.
#
#   scripts/dev/test-merge-pr.sh
#
# MERGE_PR_UNDER_TEST=<path> tests that copy of merge-pr.sh instead.
set -euo pipefail
cd "$(dirname "$0")/../.."

script=${MERGE_PR_UNDER_TEST:-scripts/dev/merge-pr.sh}
tmp=$(mktemp -d)
holder=
trap '[[ -z $holder ]] || kill "$holder" 2>/dev/null || true; rm -rf -- "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/run"
cat >"$tmp/bin/gh" <<'GH'
#!/bin/sh
echo "$*" >>"$STAND_IN/gh-calls"
echo "stand-in gh: no GitHub here" >&2
exit 1
GH
chmod +x "$tmp/bin/gh"
export STAND_IN=$tmp PATH=$tmp/bin:$PATH XDG_RUNTIME_DIR=$tmp/run
lock=$tmp/run/s2-assets-ci.lock
oid=0123456789abcdef0123456789abcdef01234567
failures=0

note() { echo "${0##*/}: $*"; }
# case <name> <want exit> <want gh call: yes or no> <text the output must hold>
case_of() {
  local name=$1 want=$2 called=$3 text=$4 status=0 seen problem=''
  rm -f "$tmp/gh-calls"
  seen=$("$script" 328 "$oid" 2>&1) || status=$?
  ((status == want)) || problem="exit $status, not $want"
  [[ $seen == *"$text"* ]] || problem="${problem:+$problem; }no \"$text\""
  if [[ $called == yes ]]; then
    grep -q '^pr view 328' "$tmp/gh-calls" 2>/dev/null || problem="${problem:+$problem; }no gh pr view"
  else
    [[ ! -e $tmp/gh-calls ]] || problem="${problem:+$problem; }gh was called: $(head -n 1 "$tmp/gh-calls")"
  fi
  if [[ -n $problem ]]; then
    echo "× ${0##*/}: $name: $problem"
    sed 's/^/    /' <<<"$seen"
    failures=$((failures + 1))
  else
    note "ok: $name"
  fi
}

case_of 'no lock file: it goes on to gh' 1 yes 'stand-in gh: no GitHub here'

printf 'e2e.sh, pid 4242, since 05:00:00 UTC, in /somewhere\n' >"$lock"
# --no-fork: the sleep itself holds the lock, so killing it frees the lock.
flock --no-fork "$lock" sleep 60 &
holder=$!
for _ in $(seq 50); do ! flock --nonblock "$lock" true || { sleep 0.1; continue; }; break; done
case_of 'a job holds the lock: it stops before gh and names the holder' 1 no 'e2e.sh, pid 4242, since 05:00:00 UTC, in /somewhere'
kill "$holder"; wait "$holder" 2>/dev/null || true; holder=

case_of 'the lock is free: it goes on to gh' 1 yes 'stand-in gh: no GitHub here'

((failures == 0)) || { note "$failures case(s) failed"; exit 1; }
note passed
