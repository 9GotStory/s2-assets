#!/usr/bin/env bash
# Waits for the CI run on a pull request's head, then prints each check and the head to merge with, and,
# when CI Gate passed, the merge-pr.sh line for that head.
# CLAUDE.md (Checks): when GitHub has created no run for the head 5 minutes after the pull request
# opened, close and reopen it; this script says so and exits 3.
#
# It waits on the pull request's statusCheckRollup, the field require-ci-gate.sh reads before merge-pr.sh merges, not on
# the run's jobs endpoint that `gh run watch` and `gh run view --json jobs` read: on PR #301 that endpoint answered
# HTTP 502 to 13 of 16 reads while the run and the rollup answered every one (#293 retro, decision 7397505937). A read
# that fails is tried again; when READ_TRIES reads in a row fail, the script stops with exit 4, since the run's state is
# then unknown, not failed. The rollup belongs to the pull request's current head, so the wait stops when the head moves
# from the one it began on, and, while the rollup holds no CI Gate of the run, when the run has ended without one (review
# decision 7398043501). scripts/dev/test-await-ci.sh tests it.
#
#   scripts/dev/await-ci.sh <pull request number>
#
# Exits 0 when CI Gate passed; 1 when it did not, the head moved, or the run ended with no CI Gate; 2 for a usage error;
# 3 when no run appeared; 4 when GitHub could not be read.
set -euo pipefail

REPO=9GotStory/s2-assets
# How long a pull request may go without a run before it is closed and reopened.
NO_RUN_LIMIT_S=300
# Seconds between two reads of the rollup, and between a failed read and its next try.
POLL_S=30
# Failed reads in a row before the script gives up on GitHub: ten reads, with nine waits of POLL_S between them.
READ_TRIES=10

note() { echo "${0##*/}: $*" >&2; }

# read_github <gh arguments...>: prints what gh prints. A read that fails is tried again after POLL_S, and after
# READ_TRIES failures in a row the script exits 4 with gh's last error: set -e ends the script when x=$(read_github …)
# does.
read_github() {
  local tries=0 out
  until out=$(gh "$@" 2>"$errors"); do
    tries=$((tries + 1))
    if ((tries >= READ_TRIES)); then
      note "GitHub could not be read: $READ_TRIES reads of gh $1 $2 in a row failed, the last with: $(tail -n 1 "$errors")"
      note "the run's state is unknown, not failed: run await-ci.sh again, or read CI Gate on #$number"
      exit 4
    fi
    sleep "$POLL_S"
  done
  printf '%s\n' "$out"
}

[[ ${1:-} =~ ^[0-9]+$ ]] || { note 'usage: await-ci.sh <pull request number>'; exit 2; }
number=$1
errors=$(mktemp)
trap 'rm -f -- "$errors"' EXIT

pull_request=$(read_github pr view "$number" --repo "$REPO" --json headRefOid,createdAt)
head=$(jq -r .headRefOid <<<"$pull_request")
deadline=$(( $(date -d "$(jq -r .createdAt <<<"$pull_request")" +%s) + NO_RUN_LIMIT_S ))

run_id=
while :; do
  run_id=$(read_github run list --repo "$REPO" --commit "$head" --event pull_request --json databaseId --jq '.[0].databaseId // empty')
  [[ -n $run_id ]] && break
  if (( $(date +%s) >= deadline )); then
    note "no CI run for $head ${NO_RUN_LIMIT_S}s after #$number opened: close and reopen it (CLAUDE.md, Checks)"
    exit 3
  fi
  sleep 10
done

note "watching run $run_id on $head"
# Each CI Gate the rollup holds, one for each event that ran ci.yml, and those of the run this script waits for, as
# require-ci-gate.sh reads them. A run's CI Gate is there only once the jobs it needs have ended, so until then a push's
# may stand there alone (#417, PR #416).
gates='[(.statusCheckRollup // [])[] | select(.name == "CI Gate")]'
own_gates="$gates | map(select(.detailsUrl | contains(\"/runs/$run_id/\")))"
while :; do
  rollup=$(read_github pr view "$number" --repo "$REPO" --json headRefOid,statusCheckRollup)
  rollup_head=$(jq -r .headRefOid <<<"$rollup")
  if [[ $rollup_head != "$head" ]]; then
    note "the head of #$number moved from $head to $rollup_head while the script waited: run await-ci.sh again"
    exit 1
  fi
  if jq -e "$own_gates | length > 0" <<<"$rollup" >/dev/null; then
    jq -e "$gates | all(.status == \"COMPLETED\")" <<<"$rollup" >/dev/null && break
  else
    # jq adds a null conclusion as nothing, so a run still going reads "in_progress ".
    run=$(read_github api "repos/$REPO/actions/runs/$run_id" --jq '.status + " " + .conclusion')
    if [[ $run == 'completed '* ]]; then
      note "run $run_id ended (${run#completed }) with no CI Gate on #$number"
      exit 1
    fi
  fi
  sleep "$POLL_S"
done

jq -r "\"CI Gate: \" + ($gates | map(.conclusion) | join(\", \")), (.statusCheckRollup[] | \"  \(.name): \(.conclusion)\")" \
  <<<"$rollup"
echo "headRefOid: $head"
if jq -e "$gates | all(.conclusion == \"SUCCESS\")" <<<"$rollup" >/dev/null; then
  # The whole line to copy once the Product Owner has said to merge (CLAUDE.md, Merges): in #212 a head
  # typed by hand lost a digit, and merge-pr.sh refused it as a usage error.
  echo "merge with: scripts/dev/merge-pr.sh $number $head"
  exit 0
fi
note "scripts/dev/ci-failure.sh $run_id shows the failed tests and their traces"
exit 1
