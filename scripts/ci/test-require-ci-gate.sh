#!/usr/bin/env bash
# Tests require-ci-gate.sh with a stand-in gh, so that no case reaches GitHub (#417). Run 47 is the pull request's own,
# and run 470, which begins with the same digits, that of a push to its branch: a pull request from feature/* has both.
#   (1) the pull request's CI Gate passed: the merge may run;
#   (2) only the push's CI Gate has reported, while the pull request's run goes on: refused, as on PR #416;
#   (3) no CI Gate at all: refused;
#   (4) both passed: the merge may run;
#   (5) the push's failed and the pull request's passed: refused;
#   (6) the pull request's CI Gate failed: refused;
#   (7) no run of the pull request, the push's CI Gate passed: refused, naming the script that waits for one;
#   (8) the runs cannot be read: refused;
#   (9) the command names another head: refused;
#   (10) a base ci.yml does not run on: the merge may run;
#   (11) a command that merges nothing: it may run, and GitHub is not read.
# quality.sh runs it after the steps --quick stops at. Each case prints ok, or × with what it saw; the script exits 1
# when one failed.
#
#   scripts/ci/test-require-ci-gate.sh
#
# REQUIRE_CI_GATE_UNDER_TEST=<path> tests that copy of require-ci-gate.sh instead.
set -euo pipefail
cd "$(dirname "$0")/../.."

script=${REQUIRE_CI_GATE_UNDER_TEST:-scripts/ci/require-ci-gate.sh}
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
mkdir -p "$tmp/bin"

# The stand-in gh prints $STAND_IN/pr for the pull request and $STAND_IN/runs for its runs on the head; with no such
# file the read fails.
export STAND_IN=$tmp
cat >"$tmp/bin/gh" <<'EOF'
#!/bin/sh
case "$*" in
  'pr view 1 '*) kind=pr ;;
  "run list "*"--commit 0123456789abcdef0123456789abcdef01234567 --event pull_request "*) kind=runs ;;
  *) echo "stand-in gh: unexpected call: $*" >&2; exit 1 ;;
esac
cat "$STAND_IN/$kind" 2>/dev/null || { echo "stand-in gh: HTTP 502 for $kind" >&2; exit 1; }
EOF
chmod +x "$tmp/bin/gh"
export PATH=$tmp/bin:$PATH

note() { echo "${0##*/}: $*"; }

head=0123456789abcdef0123456789abcdef01234567
merge="gh pr merge 1 --repo 9GotStory/s2-assets --merge --match-head-commit $head"
# check_run <name> <status> <conclusion> <run>: one check of the rollup, as gh pr view --json statusCheckRollup prints it.
check_run() {
  printf '{"name":"%s","status":"%s","conclusion":"%s","detailsUrl":"https://github.com/9GotStory/s2-assets/actions/runs/%s/job/9"}' "$@"
}
# pull_request <base> <check>...: what gh answers for the pull request.
pull_request() {
  local base=$1 IFS=,
  shift
  printf '{"headRefOid":"%s","baseRefName":"%s","statusCheckRollup":[%s]}\n' "$head" "$base" "$*" >"$tmp/pr"
}
own_passed=$(check_run 'CI Gate' COMPLETED SUCCESS 47)
own_failed=$(check_run 'CI Gate' COMPLETED FAILURE 47)
own_running=$(check_run 'Playwright E2E Tests' IN_PROGRESS '' 47)
push_passed=$(check_run 'CI Gate' COMPLETED SUCCESS 470)
push_failed=$(check_run 'CI Gate' COMPLETED FAILURE 470)

failures=0
# check <name> <exit> <command> <text>: gives the hook that command and expects that exit and the text in what it
# printed; an empty text expects nothing printed. It then forgets what gh answers.
check() {
  local name=$1 want=$2 command=$3 text=$4 status=0 out problem=''
  out=$(jq -n --arg command "$command" '{tool_input: {command: $command}}' | "$script" 2>&1) || status=$?
  rm -f -- "$tmp"/{pr,runs}
  ((status == want)) || problem="exit $status, not $want"
  if [[ -z $text ]]; then
    [[ -z $out ]] || problem="${problem:+$problem; }it printed something"
  else
    [[ $out == *"$text"* ]] || problem="${problem:+$problem; }no \"$text\""
  fi
  if [[ -n $problem ]]; then
    echo "× ${0##*/}: $name: $problem"
    sed 's/^/    /' <<<"$out"
    failures=$((failures + 1))
  else
    note "ok: $name"
  fi
}

pull_request main "$own_passed"
echo 47 >"$tmp/runs"
check '(1) the CI Gate of the pull request passed' 0 "$merge" ''

pull_request main "$own_running" "$push_passed"
echo 47 >"$tmp/runs"
check "(2) a push's CI Gate does not stand for the pull request's (#417)" 2 "$merge" \
  "run 47 of the pull request has not finished, or ended with no CI Gate, on $head: Playwright E2E Tests=IN_PROGRESS, CI Gate=SUCCESS"

pull_request feature/014-material-stocktake "$own_running"
echo 47 >"$tmp/runs"
check '(3) no CI Gate has reported' 2 "$merge" "run 47 of the pull request has not finished, or ended with no CI Gate, on $head"

pull_request main "$own_passed" "$push_passed"
echo 47 >"$tmp/runs"
check '(4) the CI Gates of both runs passed' 0 "$merge" ''

pull_request main "$own_passed" "$push_failed"
echo 47 >"$tmp/runs"
check "(5) a push's CI Gate that failed refuses" 2 "$merge" "CI Gate has not passed on $head: CI Gate=SUCCESS, CI Gate=FAILURE"

pull_request main "$own_failed"
echo 47 >"$tmp/runs"
check "(6) the pull request's CI Gate that failed refuses" 2 "$merge" "CI Gate has not passed on $head: CI Gate=FAILURE"

pull_request main "$push_passed"
: >"$tmp/runs"
check '(7) no run of the pull request' 2 "$merge" "no CI run of the pull request on $head: scripts/dev/await-ci.sh 1 waits for one"

pull_request main "$own_passed"
check '(8) the runs cannot be read' 2 "$merge" "cannot read the CI runs of $head from GitHub"

pull_request main "$own_passed"
echo 47 >"$tmp/runs"
check '(9) the command names another head' 2 "${merge/$head/fedcba9876543210fedcba9876543210fedcba98}" "the head of #1 is $head"

pull_request fix/other
check '(10) a base with no CI' 0 "$merge" ''

check '(11) a command that merges nothing' 0 'gh pr view 1' ''

((failures == 0)) || { note "$failures case(s) failed"; exit 1; }
note passed
