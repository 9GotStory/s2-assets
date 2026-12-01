#!/usr/bin/env bash
# Tests common.sh's record_pass in a throwaway repository. A run that passes with the tree clean, off GitHub Actions,
# records one line of the commit it started at, its job and its arguments. A run records nothing on Actions, with the
# tree dirty at its start or at its end, or with HEAD moved during it. With XDG_STATE_HOME unset, the line goes under
# ~/.local/state. quality.sh runs it after the steps --quick stops at (#271 retro, decision 7300383693). Each case
# prints ok, or × with what it saw; the script exits 1 when one failed.
#
#   scripts/ci/test-record-pass.sh
#
# RECORD_PASS_COMMON=<path> tests that copy of common.sh instead.
set -euo pipefail
cd "$(dirname "$0")/../.."

common=$PWD/${RECORD_PASS_COMMON:-scripts/ci/common.sh}
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
note() { echo "${0##*/}: $*"; }
failures=0

repo=$tmp/repo
mkdir -p "$repo" "$tmp/run"
git -C "$repo" init -q
git -C "$repo" config user.name test-record-pass.sh
git -C "$repo" config user.email test-record-pass@invalid
git -C "$repo" config commit.gpgsign false
echo 'the old line' >"$repo/a.txt"
git -C "$repo" add a.txt
git -C "$repo" commit -q -m base

# job <before> <during>: a job in the repository that sources common.sh after the command <before>, runs <during>,
# and passes, with its own lock folder, so that it does not wait for the job that runs this script.
job() {
  rm -rf "$tmp/state" "$tmp/home"
  mkdir -p "$tmp/home"
  (
    cd "$repo"
    export XDG_RUNTIME_DIR=$tmp/run XDG_STATE_HOME=$tmp/state HOME=$tmp/home
    unset GITHUB_ACTIONS
    eval "$1"
    # shellcheck source=scripts/ci/common.sh
    . "$common" >/dev/null
    eval "$2"
    record_pass tests/a.test.ts tests/b.test.ts
  )
  git -C "$repo" checkout -q -- . && git -C "$repo" clean -qfd
}

# check <case> <file> <want>: the passes file holds exactly <want> (empty: no file at all).
check() {
  local seen
  seen=$(cat "$2" 2>/dev/null || true)
  if [[ $seen == "$3" ]]; then
    note "ok: $1"
  else
    # A failed case starts with ×, as vitest's does, so that expect-red.sh names it.
    echo "× ${0##*/}: $1: saw \"$seen\", not \"$3\""
    failures=$((failures + 1))
  fi
}

line() { printf '%s\t%s\t%s' "$1" "${0##*/}" 'tests/a.test.ts tests/b.test.ts'; }
passes=$tmp/state/s2-assets-ci/passes.tsv

job : :
check 'a clean run off Actions records its commit, job and tests' "$passes" "$(line "$(git -C "$repo" rev-parse HEAD)")"
job : 'export GITHUB_ACTIONS=true'
check 'a run on GitHub Actions records nothing' "$passes" ''
job 'echo changed >a.txt' 'git checkout -q -- a.txt'
check 'a run whose tree was dirty at its start records nothing' "$passes" ''
job : 'echo changed >a.txt'
check 'a run whose tree is dirty at its end records nothing' "$passes" ''
started=$(git -C "$repo" rev-parse HEAD)
job : 'git commit -q --allow-empty -m during'
check 'a run with HEAD moved during it records nothing' "$passes" ''
git -C "$repo" reset -q --hard "$started"
job : 'unset XDG_STATE_HOME'
check 'with XDG_STATE_HOME unset, the line goes under ~/.local/state' "$tmp/home/.local/state/s2-assets-ci/passes.tsv" "$(line "$started")"

((failures == 0)) || { note "$failures case(s) failed"; exit 1; }
note passed
