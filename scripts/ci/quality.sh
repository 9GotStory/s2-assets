#!/usr/bin/env bash
# Runs the checks and builds of the CI `quality-and-build` job, in CI and locally.
#
#   scripts/ci/quality.sh [--quick] [--base <rev>] [--remove-images]
#
# The steps: build the tooling image and assert its Node and pnpm; install the frozen lockfile; lint and
# scripts/check-aria-labels.sh and scripts/check-refusal-codes.sh; typecheck; API unit tests; scripts/dev/test-expect-red.sh,
# scripts/dev/test-verify-merge.sh, scripts/dev/test-merge-pr.sh, scripts/dev/test-await-ci.sh, scripts/dev/test-pre-run-files.sh,
# scripts/dev/test-check-glossary.sh,
# scripts/ci/test-require-ci-gate.sh, scripts/ci/test-other-containers.sh, scripts/ci/test-quiet-host.sh, scripts/ci/test-record-pass.sh,
# scripts/ci/test-container-watch.sh and scripts/ci/test-all.sh; the API and Web production builds; the API and migration images.
#   --quick          stop after the typecheck and the API unit tests, for the implementation loop and
#                    .githooks/pre-commit.
#   --base <rev>     first run `git diff --check`, scripts/check-glossary.sh and scripts/check-migration-text.sh
#                    against <rev>.
#   --remove-images  remove the three images afterwards, as CI does.
set -euo pipefail
cd "$(dirname "$0")/../.."
# shellcheck source=scripts/ci/common.sh
. scripts/ci/common.sh

DEV_IMAGE=s2-assets-dev:ci
API_IMAGE=s2-assets-api:ci
MIGRATION_IMAGE=s2-assets-migration:ci

quick=false
base=
remove_images=false
while (($#)); do
  case $1 in
    --quick) quick=true; shift ;;
    --base) base=${2:?--base needs a revision}; shift 2 ;;
    --remove-images) remove_images=true; shift ;;
    *) note "unknown argument: $1" >&2; exit 2 ;;
  esac
done

finish() {
  local status=$?
  if $remove_images; then
    podman rmi -f "$DEV_IMAGE" "$API_IMAGE" "$MIGRATION_IMAGE" >/dev/null 2>&1 || true
    for image in "$DEV_IMAGE" "$API_IMAGE" "$MIGRATION_IMAGE"; do
      if podman image exists "$image"; then
        note "image $image still present" >&2
        status=1
      fi
    done
  fi
  if ((status != 0)); then
    note "failed (exit $status)" >&2
  else
    record_pass $($quick && echo --quick) ${base:+--base "$base"}
    note "passed"
  fi
  exit "$status"
}
trap finish EXIT

in_tooling() { podman run --rm --userns=keep-id --security-opt label=disable -v "$PWD:/work" -w /work "$DEV_IMAGE" "$@"; }

if [[ -n $base ]]; then
  note "diff checks against $base"
  git diff --check "$base" HEAD
  scripts/check-glossary.sh "$base"
  scripts/check-migration-text.sh "$base"
  note "diff checks against $base passed"
fi

note "building $DEV_IMAGE"
podman build --quiet -f deploy/podman/dev.Containerfile -t "$DEV_IMAGE" deploy/podman >/dev/null
[[ $(podman run --rm "$DEV_IMAGE" node --version) == v24.21.0 ]] || { note "the tooling image's Node is not v24.21.0" >&2; exit 1; }
[[ $(podman run --rm "$DEV_IMAGE" pnpm --version) == 12.9.1 ]] || { note "the tooling image's pnpm is not 12.9.1" >&2; exit 1; }

note "frozen install"
lockfile=$(sha256sum pnpm-lock.yaml)
in_tooling pnpm install --frozen-lockfile
[[ $(sha256sum pnpm-lock.yaml) == "$lockfile" ]] || { note "pnpm install changed pnpm-lock.yaml" >&2; exit 1; }

note "lint"
in_tooling pnpm run lint
scripts/check-aria-labels.sh
scripts/check-refusal-codes.sh
note "typecheck"
in_tooling pnpm run typecheck
# The quick run takes them too: a unit test can pin a shape the change touches, as Case 12 of
# capability.service.test.ts pinned the Read-only capabilities (#176 retro), and the dev proxy's test
# catches a route under a new first path segment before any journey (#159 retro).
note "API unit tests"
api_unit_tests
if $quick; then
  exit 0
fi
note "expect-red.sh --batch, in a throwaway repository"
scripts/dev/test-expect-red.sh
note "verify-merge.sh, in a throwaway repository with a stand-in gh"
scripts/dev/test-verify-merge.sh
note "merge-pr.sh's CI job lock check, with a stand-in gh"
scripts/dev/test-merge-pr.sh
note "await-ci.sh, with a stand-in gh and sleep"
scripts/dev/test-await-ci.sh
note "require-ci-gate.sh, with a stand-in gh"
scripts/ci/test-require-ci-gate.sh
note "pre-run-files.sh, on a throwaway tests/integration"
scripts/dev/test-pre-run-files.sh
note "check-glossary.sh's JSX text check, in a throwaway repository"
scripts/dev/test-check-glossary.sh
note "e2e.sh's list of other projects' containers, with a stand-in podman"
scripts/ci/test-other-containers.sh
note "e2e.sh's wait for a quiet host, with a stand-in load and sleep"
scripts/ci/test-quiet-host.sh
note "common.sh's record of a clean pass, in a throwaway repository"
scripts/ci/test-record-pass.sh
note "integration.sh's stop at too many test databases, with a stand-in podman and sleep"
scripts/ci/test-container-watch.sh
note "all.sh's parts, in a throwaway repository with stand-in jobs"
scripts/ci/test-all.sh
note "API production build"
in_tooling pnpm --filter api run build
note "Web production build"
in_tooling pnpm --filter web run build

note "building $API_IMAGE and $MIGRATION_IMAGE"
podman build --quiet -f deploy/podman/api.Containerfile -t "$API_IMAGE" . >/dev/null
podman build --quiet -f deploy/podman/migration.Containerfile -t "$MIGRATION_IMAGE" . >/dev/null
