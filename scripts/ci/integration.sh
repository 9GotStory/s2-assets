#!/usr/bin/env bash
# Runs the PostgreSQL integration tests as the CI `integration` job does, in CI and locally.
#
#   scripts/ci/integration.sh [--remove-images] [vitest arguments]
#
# Without vitest arguments it runs tests/integration. The steps:
#   1. build the runner image (deploy/podman/integration.Containerfile) and install the frozen
#      lockfile, once for a batch of breaks (common.sh, already_prepared);
#   2. run vitest in the runner, against the rootless Podman socket that DOCKER_HOST names. When
#      DOCKER_HOST names no unix socket, start a private Podman service for the run and stop it
#      afterwards;
#   3. at exit, however the run ends, remove its runner container, then every Testcontainers container
#      the run left behind, and fail if one remains.
# While the tests run, watch_test_containers stops them once more databases run than the files at work can hold.
# A run in which no test ran, such as one whose -t names no test, exits 4 (common.sh, ran_no_test).
# --remove-images also removes the two runner images afterwards, as CI does.
#
# Runs take turns: common.sh takes the host's job lock before the socket, the container listing and any
# container, because step 3 would remove another run's live PostgreSQL containers and the first run to end
# would remove the shared socket. A run started meanwhile says it is waiting and names the job that holds
# the lock, and starts when that job's last process ends, its runner container included. Step 3 removes
# the runner (s2-assets-integration-<pid>) first, which a Ctrl-C would otherwise leave running (#247).
set -euo pipefail
cd "$(dirname "$0")/../.."
# shellcheck source=scripts/ci/common.sh
. scripts/ci/common.sh

DEV_IMAGE=s2-assets-dev:ci
RUNNER_IMAGE=s2-assets-integration:ci
# Each test file starts its own PostgreSQL container. Eight at once on an 8-core host timed out a
# 60-second beforeAll; four matches the four vCPUs of a CI runner.
MAX_WORKERS=${VITEST_MAX_WORKERS:-4}

remove_images=false
if [[ ${1:-} == --remove-images ]]; then
  remove_images=true
  shift
fi
(($#)) || set -- tests/integration

use_podman_socket

prepared=node_modules/.s2-assets-integration-prepared
if ! already_prepared "$prepared" "$DEV_IMAGE" "$RUNNER_IMAGE"; then
  rm -f -- "$prepared"
  note "building $DEV_IMAGE and $RUNNER_IMAGE"
  podman build --quiet -f deploy/podman/dev.Containerfile -t "$DEV_IMAGE" deploy/podman >/dev/null
  podman build --quiet -f deploy/podman/integration.Containerfile -t "$RUNNER_IMAGE" deploy/podman >/dev/null

  lockfile=$(sha256sum pnpm-lock.yaml)
  # The runner image is USER root, which keep-id maps to a subuid: node_modules would stop being the host user's.
  podman run --rm --userns=keep-id --security-opt label=disable -v "$PWD:/work" -w /work \
    "$DEV_IMAGE" pnpm install --frozen-lockfile
  [[ $(sha256sum pnpm-lock.yaml) == "$lockfile" ]] || { note "pnpm install changed pnpm-lock.yaml" >&2; exit 1; }
  record_prepared "$prepared" "$DEV_IMAGE" "$RUNNER_IMAGE"
fi
ensure_postgres_image

before=$(test_containers)
remove_test_containers_on_exit

# watch_test_containers <limit> <file>: stops the run once more than <limit> of its test containers run at the same time,
# writing the number into <file>. It ends with this script, or when killed.
watch_test_containers() {
  local limit=$1 found=$2 running
  while kill -0 "$$" 2>/dev/null; do
    # Its output goes nowhere, so that a sleep left behind holds no pipe of the job's.
    sleep 15 >/dev/null 2>&1
    running=$(comm -13 <(printf '%s\n' "$before") <(podman ps -q --no-trunc --filter label=org.testcontainers=true | sort) | wc -l)
    if ((running > limit)); then
      echo "$running" >"$found"
      note "$running test databases are running, and $MAX_WORKERS test files at a time need $limit at most: stopping the run" >&2
      podman rm -f -t 0 --ignore "$runner" >/dev/null
      return
    fi
  done
}

status=0
run_log=$(mktemp)
left_running=$(mktemp)
# A file holds one database, and two for a while in evidence-migration.test.ts. A file that times out while its own
# starts leaves it running to the end of the job, where it slows the next ones: in #368 they grew from 4 to 21, and 140
# of 161 files timed out over 84 minutes (#368 retro, decision 8051711416).
watch_test_containers "$((2 * MAX_WORKERS))" "$left_running" 9>&- &
watcher=$!
podman run --rm --name "$runner" \
  --network=host --userns=keep-id --security-opt label=disable \
  -v "$PWD:/work" -v "$socket:$socket" -w /work \
  -e DOCKER_HOST="unix://$socket" \
  -e CONTAINER_HOST="unix://$socket" \
  -e TESTCONTAINERS_RYUK_DISABLED=true \
  -e TESTCONTAINERS_HOST_OVERRIDE=127.0.0.1 \
  -e CI=true \
  -e NO_COLOR=1 \
  "$RUNNER_IMAGE" pnpm --filter api exec vitest run --maxWorkers="$MAX_WORKERS" "$@" 2>&1 | tee "$run_log" || status=$?
kill "$watcher" 2>/dev/null || true
wait "$watcher" 2>/dev/null || true
stopped_at=$(<"$left_running")
no_test=false
ran_no_test "$run_log" && no_test=true
rm -f -- "$run_log" "$left_running"

failures=0
remove_new_test_containers "$before"

if $remove_images; then
  podman rmi -f "$RUNNER_IMAGE" "$DEV_IMAGE" >/dev/null || true
  for image in "$RUNNER_IMAGE" "$DEV_IMAGE"; do
    if podman image exists "$image"; then
      note "image $image still present" >&2
      failures=$((failures + 1))
    fi
  done
fi

if [[ -n $stopped_at ]]; then
  note "stopped at $tested_commit with $stopped_at test databases left running. When the files above timed out in beforeAll," \
    "the host started them too slowly: run it again once it is quieter. Otherwise look for a file that never stops its own" >&2
  exit 1
fi
if $no_test; then
  note "no test ran at $tested_commit: no test matches $*" >&2
  exit "$NO_TEST_RAN"
fi
if ((status != 0)); then
  note "tests failed at $tested_commit (exit $status)" >&2
  exit "$status"
fi
if ((failures > 0)); then
  note "cleanup failed ($failures)" >&2
  exit 1
fi
record_pass "$@"
note "tests passed at $tested_commit; no test container left behind"
