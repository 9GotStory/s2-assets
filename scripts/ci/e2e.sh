#!/usr/bin/env bash
# Runs the Playwright journeys as the CI `browser-e2e` job does, in CI and locally.
#
#   scripts/ci/e2e.sh [--auth] [spec...]     for example: scripts/ci/e2e.sh tests/e2e/assignment.spec.ts
#
# Without a spec it runs every spec except auth.spec.ts. Each of those starts its own Testcontainers
# PostgreSQL, API and Vite server, on the host network and the rootless Podman socket.
#   --auth  also run auth.spec.ts, against the Compose stack that E2E_BASE_URL, E2E_USERNAME and
#           E2E_PASSWORD name. Only CI starts that stack.
#
# Locally, eslint first checks the files changed from HEAD. A failure exits 1 before the journeys start.
# E2E_LINT=off skips that check. The journeys then wait until the host's load is below 6, for 10 minutes at most, or
# for E2E_QUIET_MINUTES: a whole number, 0 to start at once. A run that starts at a load of 6 or more says so.
#
# The run happens in a copy of the tree at E2E_WORKSPACE (default ~/.cache/s2-assets-e2e), because the
# repository's node_modules hold the tooling image's Alpine builds and the browser runner is glibc.
# The copy keeps its root node_modules between runs, so the install is quick. Each run empties the
# rest of it, but for the later runs of a batch of breaks (common.sh, already_prepared), so the results of a failed run
# are copied to ~/.cache/s2-assets-e2e-failures/<commit>-<UTC>, which keeps the last three. A failed run also names the containers
# of other projects that started during it. A run in which no journey ran,
# such as one whose -g names none, exits 4 (common.sh, ran_no_test).
#
# Runs take turns: common.sh takes the host's job lock before the socket, the copy and any container,
# because each run empties the one workspace, removes the test containers created since it started and,
# on the first to end, the shared socket. A run started meanwhile says it is waiting and names the job that
# holds the lock, and starts when that job's last process ends, its runner container included. Its exit
# cleanup removes the runner (s2-assets-e2e-<pid>) first, which a Ctrl-C would otherwise leave running (#247).
set -euo pipefail
cd "$(dirname "$0")/../.."
# shellcheck source=scripts/ci/common.sh
. scripts/ci/common.sh
# When the run took the job lock, in Unix seconds.
run_started=$(date +%s)

IMAGE=s2-assets-browser:ci
WORKSPACE=${E2E_WORKSPACE:-${XDG_CACHE_HOME:-$HOME/.cache}/s2-assets-e2e}
FAILED_RUNS=${XDG_CACHE_HOME:-$HOME/.cache}/s2-assets-e2e-failures

auth=false
if [[ ${1:-} == --auth ]]; then
  auth=true
  shift
fi
if (($# == 0)); then
  for spec in apps/web/tests/e2e/*.spec.ts; do
    [[ $spec == */auth.spec.ts ]] || set -- "$@" "tests/e2e/${spec##*/}"
  done
fi

use_podman_socket

copy_tree() {
  note "copying the tree to $WORKSPACE"
  tar -cf - --exclude=.git --exclude=node_modules --exclude=test-results --exclude=dist . | tar -xf - -C "$WORKSPACE"
}
# Emptying the workspace takes the stamp with it. A later run of a batch copies the tree over the last run's: a break
# edits files and removes none.
prepared=$WORKSPACE/.s2-assets-e2e-prepared
if already_prepared "$prepared" "$IMAGE"; then
  copy_tree
else
  note "building $IMAGE"
  podman build --quiet -f deploy/podman/browser.Containerfile -t "$IMAGE" deploy/podman >/dev/null

  mkdir -p "$WORKSPACE"
  find "$WORKSPACE" -mindepth 1 -maxdepth 1 ! -name node_modules -exec rm -rf {} +
  copy_tree
  test ! -d "$WORKSPACE/.git"
  test ! -d "$WORKSPACE/apps/web/node_modules"

  note "asserting the runner's versions, and installing the frozen lockfile in it"
  podman run --rm --security-opt label=disable -v "$WORKSPACE:/work" -w /work "$IMAGE" bash -c '
    set -euo pipefail
    test "$(node -v)" = "v24.21.0"
    test "$(pnpm -v)" = "12.9.1"
    LOCK_BEFORE=$(sha256sum pnpm-lock.yaml)
    pnpm install --frozen-lockfile
    test "$LOCK_BEFORE" = "$(sha256sum pnpm-lock.yaml)"
    pnpm --filter web exec playwright --version | grep -Eq "1\.63\.0"
  '
  record_prepared "$prepared" "$IMAGE"
fi

# Lints the files changed from HEAD before any journey, so that a rule speaks at the first run rather than at the
# commit: #76's placeholderData rule spoke only at #241's commit, after five pages had changed (#241 retro).
# This runs locally only: CI's quality job lints the whole tree. expect-red.sh sets E2E_LINT=off, because a break
# may break a rule as well.
if [[ ${E2E_LINT:-on} != off && ${GITHUB_ACTIONS:-} != true ]]; then
  mapfile -t changed < <({ git diff --name-only --diff-filter=d HEAD; git ls-files --others --exclude-standard; } \
    | grep -E '\.(ts|tsx|js|mjs|cjs)$' | sort -u)
  if ((${#changed[@]} > 0)); then
    note "linting what changed from HEAD: ${#changed[@]} file(s)"
    podman run --rm --security-opt label=disable -v "$WORKSPACE:/work" -w /work "$IMAGE" \
      pnpm exec eslint --max-warnings 0 --no-warn-ignored -- "${changed[@]}" \
      || { note "lint failed on the files changed from HEAD, at $tested_commit; the journeys did not start" >&2; exit 1; }
  fi
fi

# Waits until the host's one-minute load is below 6. Another project's jobs held it at 12 to 16 in #339, where a
# different journey ran past its timeout, 30 s then, in each run. After 10 minutes the journeys start all the same, and say so.
# E2E_QUIET_MINUTES shortens the wait for a run that has 10 minutes in all, as expect-red.sh's batches do; in #341 a
# web break was run with a stand-in LOADAVG instead, and nothing said so (#341 retro, decision 8012877045).
wait_for_quiet_host() {
  local load waited=0 minutes=${E2E_QUIET_MINUTES:-10}
  [[ $minutes =~ ^[0-9]+$ ]] || { note "E2E_QUIET_MINUTES is a whole number of minutes, not \"$minutes\"" >&2; exit 2; }
  while read -r load _ <"${LOADAVG:-/proc/loadavg}" && ((${load%.*} >= 6)); do
    if ((waited >= 10#$minutes * 60)); then
      note "the host's load is still $load after $((10#$minutes)) minutes; starting, so a journey may run past its timeout"
      return
    fi
    ((waited % 60)) || note "the host's load is $load; waiting for it to fall below 6"
    sleep 10
    waited=$((waited + 10))
  done
  # What the wait cost, which nothing said when the load fell in time (#398 retro).
  ((waited == 0)) || note "the host's load fell to $load after $waited seconds"
}
[[ ${GITHUB_ACTIONS:-} == true ]] || wait_for_quiet_host

ensure_postgres_image
before=$(test_containers)
remove_test_containers_on_exit

# Every run happens, and the job fails once with all the results.
status=0
if $auth; then
  : "${E2E_BASE_URL:?--auth needs E2E_BASE_URL}" "${E2E_USERNAME:?--auth needs E2E_USERNAME}" "${E2E_PASSWORD:?--auth needs E2E_PASSWORD}"
  # The browser reaches the Web through its loopback port, as the readiness probes do: joining the
  # Compose network made the Web container's DNS lose `api` (EAI_AGAIN).
  note "running tests/e2e/auth.spec.ts against the Compose stack"
  podman run --rm --network=host --ipc=host --security-opt label=disable \
    -v "$WORKSPACE:/work" -w /work \
    -e E2E_BASE_URL -e E2E_USERNAME -e E2E_PASSWORD -e CI=true -e NO_COLOR=1 \
    "$IMAGE" pnpm --filter web exec playwright test tests/e2e/auth.spec.ts --output test-results/auth \
    || status=1
fi

note "running $*"
run_log=$(mktemp)
podman run --rm --name "$runner" --network=host --ipc=host --security-opt label=disable \
  -v "$WORKSPACE:/work" -v "$socket:$socket" -w /work \
  -e DOCKER_HOST="unix://$socket" \
  -e TESTCONTAINERS_RYUK_DISABLED=true \
  -e TESTCONTAINERS_HOST_OVERRIDE=127.0.0.1 \
  -e CI=true \
  -e NO_COLOR=1 \
  "$IMAGE" pnpm --filter web exec playwright test "$@" --output test-results/journeys 2>&1 | tee "$run_log" \
  || status=1
no_test=false
ran_no_test "$run_log" && no_test=true
rm -f -- "$run_log"

failures=0
remove_new_test_containers "$before"

# Prints the last responses of 400 or more in each kept trace: an unexpected 401 or 403 is the usual
# reason a later step timed out. The query string stays out of the log.
print_failed_responses() {
  local results=$1 trace lines
  while IFS= read -r -d '' trace; do
    lines=$(unzip -p "$trace" '*.network' | jq -r '
      select(.snapshot.response.status >= 400)
      | "  \(.snapshot.response.status) \(.snapshot.request.method) \(.snapshot.request.url | sub("^https?://[^/]+"; "") | sub("\\?.*"; ""))"' \
      | tail -n 8)
    [[ -n $lines ]] || continue
    note "last failed responses in $(basename "$(dirname "$trace")"):" >&2
    echo "$lines" >&2
  done < <(find "$results" -name trace.zip -print0)
}

# Names each journey that ran out of time: its log shows only the assertion that was waiting when the test's
# timeout ended it, which reads as a wrong value (#210 retro, a journey past 30 s).
print_timeouts() {
  local results=$1 context timeout
  while IFS= read -r -d '' context; do
    timeout=$(grep -m 1 -o 'Test timeout of [0-9]*ms exceeded' "$context") || continue
    note "$timeout in $(basename "$(dirname "$context")"): the failed assertion above is the step it was waiting on" >&2
  done < <(find "$results" -name error-context.md -print0)
}

# print_other_containers <since>: names the containers of other projects that started since <since>, in Unix seconds,
# which run on the host outside the job lock. In #247 another project's shellcheck containers ran beside Journey F009-T2.1, which ran out
# of its 30 s at 30.3 s against its usual 21 s. The run's own are named s2-assets-*, run an s2-assets image or carry the
# label org.testcontainers=true, as the cleanup above counts them: Testcontainers has removed them by now, so no
# listing of the run's end holds them (decision 7270739481). It asks podman for times in RFC 3339, which podman 4.9
# (CI) reads as 6.2 (the host) does. podman 6 prints a start's time in Unix seconds, and 4.9 as a date, which is printed
# as it is.
print_other_containers() {
  local since=$1 rfc3339=+%Y-%m-%dT%H:%M:%SZ time testcontainers_label name image found=false
  while IFS='|' read -r time testcontainers_label name image; do
    [[ $name == s2-assets-* || $image == *s2-assets-* || $testcontainers_label == true ]] && continue
    $found || note "containers of other projects that started during the run:" >&2
    found=true
    [[ $time =~ ^[0-9]+$ ]] && time="$(LC_ALL=C date -u -d "@$time" +%T) UTC"
    echo "  $time $name $image" >&2
  done < <(timeout 30 podman events --since "$(LC_ALL=C date -u -d "@$since" "$rfc3339")" --until "$(LC_ALL=C date -u "$rfc3339")" \
    --filter event=start --format '{{.Time}}|{{index .Attributes "org.testcontainers"}}|{{.Name}}|{{.Image}}' 2>/dev/null)
}

# Copies a failed run's results out of the workspace. A run with no results takes no slot.
keep_failed_results() {
  local results="$WORKSPACE/apps/web/test-results" kept
  kept="$FAILED_RUNS/$(git rev-parse --short HEAD)-$(LC_ALL=C date -u +%Y%m%dT%H%M%SZ)"
  [[ -n $(ls -A "$results" 2>/dev/null) ]] && mkdir -p "$kept" && cp -r "$results/." "$kept/" || return 1
  ls -1dt "$FAILED_RUNS"/*/ | tail -n +4 | xargs -r -d '\n' rm -rf --
  note "journeys failed at $tested_commit; results in $kept" >&2
  note "a trace's calls and requests in order: scripts/dev/trace-timeline.sh <its trace.zip> --last 40" >&2
  print_failed_responses "$kept" || true
  print_timeouts "$kept" || true
}

if $no_test; then
  note "no journey ran at $tested_commit: none matches $*" >&2
  exit "$NO_TEST_RAN"
fi
if ((status != 0)); then
  keep_failed_results || note "journeys failed at $tested_commit; no results were kept" >&2
  print_other_containers "$run_started"
  exit "$status"
fi
if ((failures > 0)); then
  note "cleanup failed ($failures)" >&2
  exit 1
fi
record_pass "$@"
note "journeys passed at $tested_commit; no test container left behind"
