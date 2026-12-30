#!/usr/bin/env bash
# Tests await-ci.sh with a stand-in gh, which answers each kind of read from a queue, and a stand-in sleep, which notes
# how long it was asked to wait, so that no case waits or reaches GitHub (decision 7397505937 on #293). Each case also
# checks the waits between the reads, and that the script left no temporary file:
#   (1) a run whose CI Gate passes prints each check, the head and the merge-pr.sh line, and exits 0;
#   (2) a read GitHub answers with HTTP 502 is read again, and the run is then reported as in (1) (#293, PR #301);
#   (3) reads that keep failing stop it with exit 4, which says GitHub could not be read and the run's state is unknown;
#   (4) a run whose CI Gate fails exits 1 and names ci-failure.sh, with no merge line;
#   (5) a rollup that holds no check, then no CI Gate, is read again, with the run still going, until it holds one; the
#       first read of the run's status is answered with HTTP 502 and read again;
#   (6) no run 5 minutes after the pull request opened exits 3;
#   (7) a head that moves during the wait stops it with exit 1 and no merge line (review decision 7398043501);
#   (8) a run that ended while the rollup holds no CI Gate stops it with exit 1 and the run's conclusion (the same);
#   (9) two CI Gates, of a push and of the pull request, are waited for until both complete;
#   (10) two CI Gates of which one failed exit 1;
#   (11) a push's CI Gate that passed is not the pull request's: the wait goes on until the pull request's own run has
#        one (#417, PR #416);
#   (12) a run that ended with no CI Gate exits 1 as in (8), also while the rollup holds a push's;
#   (13) a push's CI Gate that has not completed is waited for after the pull request's passed.
# A read a case does not expect, such as the run's status while the rollup holds its CI Gate, fails as gh does.
# quality.sh runs it after the steps --quick stops at. Each case prints ok, or × with what it saw; the script exits 1
# when one failed.
#
#   scripts/dev/test-await-ci.sh
#
# AWAIT_CI_UNDER_TEST=<path> tests that copy of await-ci.sh instead.
set -euo pipefail
cd "$(dirname "$0")/../.."

script=${AWAIT_CI_UNDER_TEST:-scripts/dev/await-ci.sh}
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
mkdir -p "$tmp/bin"

# The stand-in gh answers each kind of read, pr, runs, rollup or run, with the next line of $STAND_IN/<kind>, and with
# the last line again once they run out; a kind with no such file is a read the case does not expect. A line that
# starts with HTTP is an error, which it prints as gh does, exiting 1.
export STAND_IN=$tmp
cat >"$tmp/bin/gh" <<'EOF'
#!/bin/sh
case "$1 $2" in
  'pr view') case "$*" in *statusCheckRollup*) kind=rollup ;; *) kind=pr ;; esac ;;
  # A push's run is not the one to wait for (#417).
  'run list') case "$*" in *' --event pull_request '*) kind=runs ;; *) kind=runs-of-any-event ;; esac ;;
  'api '*) kind=run ;;
  *) echo "stand-in gh: unexpected call: $*" >&2; exit 1 ;;
esac
[ -e "$STAND_IN/$kind" ] || { echo "stand-in gh: a $kind read the case does not expect: $*" >&2; exit 1; }
count=$(( $(cat "$STAND_IN/$kind.count" 2>/dev/null || echo 0) + 1 ))
echo "$count" >"$STAND_IN/$kind.count"
lines=$(wc -l <"$STAND_IN/$kind")
[ "$count" -le "$lines" ] || count=$lines
answer=$(sed -n "${count}p" "$STAND_IN/$kind")
case $answer in
  HTTP*) echo "$answer" >&2; exit 1 ;;
esac
printf '%s\n' "$answer"
EOF
printf '#!/bin/sh\necho "$1" >>"$STAND_IN/slept"\n' >"$tmp/bin/sleep"
chmod +x "$tmp/bin/gh" "$tmp/bin/sleep"
export PATH=$tmp/bin:$PATH
# Where await-ci.sh's mktemp makes its files.
export TMPDIR=$tmp/tmpdir
mkdir "$TMPDIR"

note() { echo "${0##*/}: $*"; }
# answers <kind> <line>...: the queue of that kind of read, pr, runs, rollup or run, read from its first line.
answers() {
  local kind=$1
  shift
  printf '%s\n' "$@" >"$tmp/$kind"
  rm -f -- "$tmp/$kind.count"
}

head=0123456789abcdef0123456789abcdef01234567
# The host's locale can print a Buddhist-era year.
now=$(LC_ALL=C date -u +%Y-%m-%dT%H:%M:%SZ)
ten_minutes_ago=$(LC_ALL=C date -u -d "@$(($(date +%s) - 600))" +%Y-%m-%dT%H:%M:%SZ)
opened_now="{\"headRefOid\":\"$head\",\"createdAt\":\"$now\"}"
bad_gateway='HTTP 502: Server Error (https://api.github.com/graphql)'
# check_run <name> <status> <conclusion> [<run>]: one check of the rollup, as gh pr view --json statusCheckRollup prints
# it, of the run 47 that the cases watch unless another is named.
check_run() {
  printf '{"__typename":"CheckRun","name":"%s","status":"%s","conclusion":"%s","detailsUrl":"https://github.com/9GotStory/s2-assets/actions/runs/%s/job/9"}' \
    "$1" "$2" "$3" "${4:-47}"
}
# rollup <check>...: the pull request's head and its rollup.
rollup() {
  local IFS=,
  printf '{"headRefOid":"%s","statusCheckRollup":[%s]}' "$head" "$*"
}
running=$(rollup "$(check_run 'Quality & Build' IN_PROGRESS '')" "$(check_run 'CI Gate' QUEUED '')")
passed=$(rollup "$(check_run 'Quality & Build' COMPLETED SUCCESS)" "$(check_run 'CI Gate' COMPLETED SUCCESS)")
failed=$(rollup "$(check_run 'Quality & Build' COMPLETED FAILURE)" "$(check_run 'CI Gate' COMPLETED FAILURE)")
no_gate=$(rollup "$(check_run 'Quality & Build' IN_PROGRESS '')")
# A rollup with no check at all yet.
no_check="{\"headRefOid\":\"$head\",\"statusCheckRollup\":null}"
moved=${passed//$head/fedcba9876543210fedcba9876543210fedcba98}
# Two CI Gates: one of a push to the branch, run 470, which begins with the same digits, and one of the pull request.
push_passed=$(check_run 'CI Gate' COMPLETED SUCCESS 470)
push_alone=$(rollup "$push_passed" "$(check_run 'Playwright E2E Tests' IN_PROGRESS '')")
one_of_two=$(rollup "$push_passed" "$(check_run 'CI Gate' IN_PROGRESS '')")
own_first=$(rollup "$(check_run 'CI Gate' IN_PROGRESS '' 470)" "$(check_run 'CI Gate' COMPLETED SUCCESS)")
both_passed=$(rollup "$push_passed" "$(check_run 'CI Gate' COMPLETED SUCCESS)")
one_failed=$(rollup "$(check_run 'CI Gate' COMPLETED FAILURE 470)" "$(check_run 'CI Gate' COMPLETED SUCCESS)")
# CI Gate's own line, on a line of its own after the note that the run is watched, unlike CI Gate among the checks.
gate_passed=$'\nCI Gate: SUCCESS\n'
gate_failed=$'\nCI Gate: FAILURE\n'

failures=0
# check <name> <exit> <waits> <text>...: runs await-ci.sh 1 and expects that exit, those waits in seconds between its
# reads (as "30 30"), no file left in TMPDIR, and each text in what it printed; a text that starts with ! must be
# absent. A run that waits forever is stopped after 20 seconds.
check() {
  local name=$1 want=$2 waits=$3 status=0 out problem='' text slept
  shift 3
  : >"$tmp/slept"
  out=$(timeout 20 "$script" 1 2>&1) || status=$?
  ((status == want)) || problem="exit $status, not $want"
  slept=$(tr '\n' ' ' <"$tmp/slept")
  [[ ${slept% } == "$waits" ]] || problem="${problem:+$problem; }waited \"${slept% }\", not \"$waits\""
  [[ -z $(ls -A "$TMPDIR") ]] || problem="${problem:+$problem; }left $(ls -A "$TMPDIR" | tr '\n' ' ')in TMPDIR"
  rm -rf -- "${TMPDIR:?}"/*
  rm -f -- "$tmp"/{pr,runs,rollup,run}{,.count}
  for text in "$@"; do
    if [[ $text == '!'* ]]; then
      [[ $out != *"${text#!}"* ]] || problem="${problem:+$problem; }\"${text#!}\" is there"
    else
      [[ $out == *"$text"* ]] || problem="${problem:+$problem; }no \"$text\""
    fi
  done
  if [[ -n $problem ]]; then
    echo "× ${0##*/}: $name: $problem"
    sed 's/^/    /' <<<"$out"
    failures=$((failures + 1))
  else
    note "ok: $name"
  fi
}

answers pr "$opened_now"
answers runs 47
answers rollup "$running" "$passed"
check '(1) a run whose CI Gate passes prints each check, the head and the merge line' 0 30 "watching run 47 on $head" \
  "$gate_passed" '  Quality & Build: SUCCESS' "headRefOid: $head" "merge with: scripts/dev/merge-pr.sh 1 $head"

# PR #301: GitHub answered 502 to most reads of the run's jobs while the run went on.
answers pr "$bad_gateway" "$opened_now"
answers runs "$bad_gateway" 47
answers rollup "$running" "$bad_gateway" "$passed"
check '(2) a read answered with HTTP 502 is read again (#293)' 0 '30 30 30 30' "$gate_passed" \
  "merge with: scripts/dev/merge-pr.sh 1 $head" '!could not be read'

answers pr "$opened_now"
answers runs 47
answers rollup "$bad_gateway"
# Ten reads in a row fail, with a wait after each but the last.
check '(3) reads that keep failing stop with exit 4: the run is unknown, not failed' 4 \
  '30 30 30 30 30 30 30 30 30' 'GitHub could not be read' \
  "$bad_gateway" "the run's state is unknown, not failed" '!merge with' '!ci-failure.sh'

answers pr "$opened_now"
answers runs 47
answers rollup "$running" "$failed"
check '(4) a run whose CI Gate fails exits 1 and names ci-failure.sh' 1 30 "$gate_failed" \
  '  Quality & Build: FAILURE' "headRefOid: $head" 'scripts/dev/ci-failure.sh 47' '!merge with'

answers pr "$opened_now"
answers runs 47
answers rollup "$no_check" "$no_gate" "$running" "$passed"
answers run "$bad_gateway" 'in_progress '
check '(5) a rollup with no check, then no CI Gate, is read again' 0 '30 30 30 30' "$gate_passed" \
  "merge with: scripts/dev/merge-pr.sh 1 $head" '!Cannot iterate'

answers pr "{\"headRefOid\":\"$head\",\"createdAt\":\"$ten_minutes_ago\"}"
answers runs ''
check '(6) no run 5 minutes after the pull request opened exits 3' 3 '' 'close and reopen it' '!watching run'

answers pr "$opened_now"
answers runs 47
answers rollup "$running" "$moved"
check '(7) a head that moves during the wait exits 1 (review decision 7398043501)' 1 30 \
  "the head of #1 moved from $head to fedcba9876543210fedcba9876543210fedcba98" '!merge with' '!CI Gate: SUCCESS'

answers pr "$opened_now"
answers runs 47
answers rollup "$no_gate"
answers run 'completed startup_failure'
check '(8) a run that ended with no CI Gate exits 1 (review decision 7398043501)' 1 '' \
  'run 47 ended (startup_failure) with no CI Gate on #1' '!merge with'

answers pr "$opened_now"
answers runs 47
answers rollup "$one_of_two" "$both_passed"
check '(9) two CI Gates are waited for until both complete' 0 30 $'\nCI Gate: SUCCESS, SUCCESS\n' \
  "merge with: scripts/dev/merge-pr.sh 1 $head"

answers pr "$opened_now"
answers runs 47
answers rollup "$one_failed"
check '(10) two CI Gates of which one failed exit 1' 1 '' $'\nCI Gate: FAILURE, SUCCESS\n' '!merge with'

answers pr "$opened_now"
answers runs 47
answers rollup "$push_alone" "$both_passed"
answers run 'in_progress '
check "(11) a push's CI Gate does not end the wait for the pull request's (#417)" 0 30 $'\nCI Gate: SUCCESS, SUCCESS\n' \
  "merge with: scripts/dev/merge-pr.sh 1 $head"

answers pr "$opened_now"
answers runs 47
answers rollup "$push_alone"
answers run 'completed cancelled'
check "(12) a run that ended with no CI Gate exits 1 beside a push's CI Gate" 1 '' \
  'run 47 ended (cancelled) with no CI Gate on #1' '!merge with'

answers pr "$opened_now"
answers runs 47
answers rollup "$own_first" "$both_passed"
check "(13) a push's CI Gate is waited for after the pull request's passed" 0 30 $'\nCI Gate: SUCCESS, SUCCESS\n' \
  "merge with: scripts/dev/merge-pr.sh 1 $head"

((failures == 0)) || { note "$failures case(s) failed"; exit 1; }
note passed
