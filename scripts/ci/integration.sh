#!/usr/bin/env bash
# Runs the PostgreSQL integration tests as the CI `integration` job does, in CI and locally.
#
#   scripts/ci/integration.sh [--remove-images] [vitest arguments]
#
# Without vitest arguments it runs tests/integration. The steps:
#   1. build the runner image (deploy/podman/integration.Containerfile) and install the frozen
#      lockfile;
#   2. run vitest in the runner, against the rootless Podman socket that DOCKER_HOST names. When
#      DOCKER_HOST names no unix socket, start a private Podman service for the run and stop it
#      afterwards;
#   3. at exit, however the run ends, remove its runner container, then every Testcontainers container
#      the run left behind, and fail if one remains.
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

note "building $DEV_IMAGE and $RUNNER_IMAGE"
podman build --quiet -f deploy/podman/dev.Containerfile -t "$DEV_IMAGE" deploy/podman >/dev/null
podman build --quiet -f deploy/podman/integration.Containerfile -t "$RUNNER_IMAGE" deploy/podman >/dev/null

ensure_postgres_image

lockfile=$(sha256sum pnpm-lock.yaml)
# The runner image is USER root, which keep-id maps to a subuid: node_modules would stop being the host user's.
podman run --rm --userns=keep-id --security-opt label=disable -v "$PWD:/work" -w /work \
  "$DEV_IMAGE" pnpm install --frozen-lockfile
[[ $(sha256sum pnpm-lock.yaml) == "$lockfile" ]] || { note "pnpm install changed pnpm-lock.yaml" >&2; exit 1; }

before=$(test_containers)
remove_test_containers_on_exit

status=0
run_log=$(mktemp)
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
no_test=false
ran_no_test "$run_log" && no_test=true
rm -f -- "$run_log"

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
