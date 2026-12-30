#!/usr/bin/env bash
# Tests e2e.sh's wait_for_quiet_host against a stand-in load file and a sleep that takes no time (#339 retro 2).
# quality.sh runs it after the steps --quick stops at. Each case prints ok, or × with what it saw; the script exits 1
# when one failed.
#
#   scripts/ci/test-quiet-host.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
unset E2E_QUIET_MINUTES

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
note() { echo "${0##*/}: $*"; }

# wait_for_quiet_host as e2e.sh defines it.
function_source=$(sed -n '/^wait_for_quiet_host() {/,/^}/p' scripts/ci/e2e.sh)
[[ -n $function_source ]] || { echo "× ${0##*/}: scripts/ci/e2e.sh defines no wait_for_quiet_host"; exit 1; }

failures=0
# check <case> <expected> <load>...: the waits and notes of a run whose host has each load in turn, the last one kept.
check() {
  local name=$1 expected=$2 out
  shift 2
  printf '%s\n' "$@" >"$tmp/loads"
  out=$(LOADAVG=$tmp/load TMP=$tmp bash -euo pipefail -c '
    next() { sed -n 1p "$TMP/loads" >"$LOADAVG"; [[ $(wc -l <"$TMP/loads") == 1 ]] || sed -i 1d "$TMP/loads"; }
    note() { echo "$*"; }
    sleeps=0
    sleep() { sleeps=$((sleeps + 1)); next; }
    next
    '"$function_source"'
    wait_for_quiet_host
    echo "slept $sleeps"' 2>&1) || out="$out (exit $?)"
  if [[ $out == "$expected" ]]; then
    note "ok: $name"
  else
    echo "× ${0##*/}: $name:"
    sed 's/^/    /' <<<"$out"
    failures=$((failures + 1))
  fi
}

check 'a load below 6 starts at once' 'slept 0' '5.99 9.00 9.00 1/900 1'
check 'a load of 6 waits, and starts once it is below, saying how long it waited (#398 retro)' \
  $'the host\'s load is 6.00; waiting for it to fall below 6\nthe host\'s load fell to 4.10 after 20 seconds\nslept 2' '6.00 1 1 1/9 1' '12.40 1 1 1/9 1' '4.10 1 1 1/9 1'
# A line a minute for the ten minutes, then the start.
waiting=$(for _ in {1..10}; do echo "the host's load is 14.20; waiting for it to fall below 6"; done)
check 'a load that stays starts after 10 minutes, saying so' \
  "$waiting"$'\nthe host\'s load is still 14.20 after 10 minutes; starting, so a journey may run past its timeout\nslept 60' '14.20 1 1 1/9 1'
# E2E_QUIET_MINUTES (#341 retro).
export E2E_QUIET_MINUTES=2
check 'E2E_QUIET_MINUTES=2 starts after 2 minutes, saying so' \
  "$(head -2 <<<"$waiting")"$'\nthe host\'s load is still 14.20 after 2 minutes; starting, so a journey may run past its timeout\nslept 12' '14.20 1 1 1/9 1'
E2E_QUIET_MINUTES=0
check 'E2E_QUIET_MINUTES=0 starts at once, saying the load' \
  $'the host\'s load is still 14.20 after 0 minutes; starting, so a journey may run past its timeout\nslept 0' '14.20 1 1 1/9 1'
E2E_QUIET_MINUTES=off
check 'an E2E_QUIET_MINUTES that is no number is refused' \
  'E2E_QUIET_MINUTES is a whole number of minutes, not "off" (exit 2)' '1.00 1 1 1/9 1'

((failures == 0)) || { note "$failures case(s) failed"; exit 1; }
note passed
