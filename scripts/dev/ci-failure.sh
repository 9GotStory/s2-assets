#!/usr/bin/env bash
# Shows why a CI run failed, in one call: each failed job, the failing tests with their errors, and the last
# lines of each Playwright trace's timeline from scripts/dev/trace-timeline.sh: the test's calls and the API
# requests, with their session and CSRF values cut to 6 characters (#203, #241 retros).
#
#   scripts/dev/ci-failure.sh <run id> [<attempt>]
#
# The run's playwright-results artifact is kept in ~/.cache/s2-assets-ci-failures/<head>-<run>-<attempt>,
# apart from scripts/ci/e2e.sh's local failures, which it rotates.
# Exits 0 when it printed a failed run, 1 when the run did not fail, 2 for a usage error.
set -euo pipefail

REPO=9GotStory/s2-assets
KEPT=${XDG_CACHE_HOME:-$HOME/.cache}/s2-assets-ci-failures
# Lines of the failed jobs' log worth reading: Playwright's failures and errors, Vitest's FAIL and ×.
FAILURE_LINES='✘|^ +[0-9]+\) \[|Error:|Expected|Received|^ +> +[0-9]+ \||(^| )FAIL |(^| )× '

note() { echo "${0##*/}: $*" >&2; }

[[ ${1:-} =~ ^[0-9]+$ && ${2:-1} =~ ^[0-9]+$ ]] || { note 'usage: ci-failure.sh <run id> [<attempt>]'; exit 2; }
run=$1
attempt=${2:-$(gh run view "$run" --repo "$REPO" --json attempt --jq .attempt)}

conclusion=$(gh run view "$run" --repo "$REPO" --attempt "$attempt" --json conclusion --jq .conclusion)
if [[ $conclusion != failure ]]; then
  note "run $run attempt $attempt: $conclusion"
  exit 1
fi
gh run view "$run" --repo "$REPO" --attempt "$attempt" --json jobs \
  --jq '.jobs[] | select(.conclusion == "failure") | "failed job: \(.name)"'

# Each log line is "<job>\t<step>\t<timestamp> <text>": keep the text.
gh run view "$run" --repo "$REPO" --attempt "$attempt" --log-failed \
  | cut -f3- | cut -d' ' -f2- | grep -E "$FAILURE_LINES" | head -n 80 || true

head=$(gh run view "$run" --repo "$REPO" --json headSha --jq '.headSha[0:7]')
dir="$KEPT/$head-$run-$attempt"
if [[ ! -d $dir ]]; then
  mkdir -p "$dir"
  gh run download "$run" --repo "$REPO" --name playwright-results -D "$dir/playwright-results" 2>/dev/null \
    || { note "run $run has no playwright-results artifact"; rmdir "$dir"; exit 0; }
fi
note "artifact kept in $dir"

# The failing step is at the end of its trace.
find "$dir/playwright-results" -name trace.zip -print0 | while IFS= read -r -d '' trace; do
  echo "== ${trace#"$dir/playwright-results/"} (all of it: scripts/dev/trace-timeline.sh $trace)"
  "$(dirname "$0")/trace-timeline.sh" "$trace" --last 60 || note "no timeline for this trace; the next one follows"
done
