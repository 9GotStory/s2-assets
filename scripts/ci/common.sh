#!/usr/bin/env bash
# Sourced by the job scripts in this directory, each running from the repository root.
#
# One job runs at a time on a host, because jobs started together starve each other: in F003-T2 an
# integration run beside Playwright and the builds timed out a 60-second beforeAll, and finished no
# sooner. A job started during another waits here, and names the job it waits for. Descriptor 9
# holds the lock until the job's last process ends: every child inherits it, and so does the
# container monitor (conmon) of each `podman run`, though not the test containers that the Podman
# service starts. A Ctrl-C ends the job through its exit cleanup, which removes its runner container
# first (remove_test_containers_on_exit), and the lock is free a few seconds later. A kill (TERM)
# waits for the running command, as bash defers its trap. A kill -9 runs no cleanup, so the runner
# holds the lock until it ends: remove it with podman rm -f -t 0 s2-assets-<job>-<pid>, the name
# the waiting line's pid completes. Its test containers stay behind as well, so remove the ones it
# started (#247).
lock_dir=${XDG_RUNTIME_DIR:-/tmp}
[[ -w $lock_dir ]] || lock_dir=/tmp
lock_file=$lock_dir/s2-assets-ci.lock
# Opened read-write, not with >, so that a job that waits does not empty the line naming the holder.
exec 9<>"$lock_file"
if ! flock --nonblock 9; then
  holder=$(head -n 1 "$lock_file") || true
  echo "${0##*/}: waiting for another job in scripts/ci to finish: ${holder:-one that has not named itself yet}" >&2
  flock 9
fi
printf '%s, pid %s, since %s UTC, in %s\n' "${0##*/}" "$$" "$(LC_ALL=C date -u +%H:%M:%S)" "$PWD" >"$lock_file"

note() { echo "${0##*/}: $*"; }

# record_pass <arguments...>: records a job that passed, as one line of the commit it started at, the job and the
# arguments it names (an integration or e2e run: the tests it ran), in $XDG_STATE_HOME/s2-assets-ci/passes.tsv
# (~/.local/state by default). It records only a run whose tree was clean at its start and at its end, with HEAD
# unmoved, and nothing on GitHub Actions. A local hook holds the reviewers until HEAD has its pre-run there: in
# #271 they were sent while the only journey run named an earlier, dirty tree (#271 retro, decision 7300383693).
record_pass() {
  [[ -z ${GITHUB_ACTIONS-} && $tested_commit == *', tree clean' && $(git rev-parse HEAD) == "$tested_head" && -z $(git status --porcelain) ]] \
    || return 0
  local state=${XDG_STATE_HOME:-$HOME/.local/state}/s2-assets-ci
  mkdir -p "$state"
  printf '%s\t%s\t%s\n' "$tested_head" "${0##*/}" "$*" >>"$state/passes.tsv"
}

# A job's results are evidence for one commit only, so its log names that commit first, and the
# integration and e2e jobs name it again in their last line (#207 retro: a pre-run counts for the HEAD
# its last line names, clean).
commit_under_test() {
  local changes
  changes=$(git status --porcelain) || { echo 'an unknown commit'; return; }
  echo "$(git rev-parse --short HEAD), tree $([[ -z $changes ]] && echo clean || echo dirty)"
}
tested_commit=$(commit_under_test)
tested_head=$(git rev-parse HEAD)
note "testing $tested_commit"

# Sets `socket` to the rootless Podman socket that DOCKER_HOST names. When it names no unix socket,
# starts a private Podman service for this job and stops it when the job exits.
podman_service_pid=
stop_podman_service() {
  [[ -n $podman_service_pid ]] || return 0
  kill "$podman_service_pid" 2>/dev/null || true
  wait "$podman_service_pid" 2>/dev/null || true
  rm -f "$socket"
  rmdir "${socket%/*}" 2>/dev/null || true
}
use_podman_socket() {
  if [[ ${DOCKER_HOST:-} == unix://* ]]; then
    socket=${DOCKER_HOST#unix://}
  else
    socket=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/s2-assets-ci/podman.sock
    mkdir -p "${socket%/*}"
    podman system service --time=0 "unix://$socket" 9>&- &
    podman_service_pid=$!
    for _ in {1..40}; do
      [[ -S $socket ]] && break
      sleep 0.25
    done
  fi
  trap stop_podman_service EXIT
  [[ -S $socket ]] || { note "no Podman socket at $socket" >&2; exit 1; }
}

# Testcontainers asks for the short name; tag it where the host does not resolve it to docker.io.
ensure_postgres_image() {
  local image=postgres:18.6-alpine
  if ! podman image exists "$image"; then
    podman pull --quiet "docker.io/library/$image" >/dev/null
    podman image exists "$image" || podman tag "docker.io/library/$image" "$image"
  fi
}

test_containers() { podman ps -aq --no-trunc --filter label=org.testcontainers=true | sort; }

# A batch of breaks prepares a job's runner once: in #393 its 211 runs took 195 minutes, and a run spent 11 to 14 of its
# 34 to 47 seconds building images and installing a lockfile that no break had changed (#393 retro, decision 8143738308).
# expect-red.sh --batch names itself in CI_BATCH, and leaves it unset for a break of a file that the preparation reads.
# A job that has prepared writes <stamp>; already_prepared says whether <stamp> is of this batch and of the images as
# they are now, which another tree's job may have built anew. A run that prepares removes the stamp first.
preparation() { echo "$CI_BATCH"; podman image inspect --format '{{.Id}}' "$@"; }
# already_prepared <stamp> <image...>
already_prepared() {
  [[ -n ${CI_BATCH:-} && -f $1 && $(<"$1") == "$(preparation "${@:2}" 2>/dev/null)" ]] || return 1
  note "prepared by an earlier run of this batch"
}
# record_prepared <stamp> <image...>
record_prepared() { [[ -z ${CI_BATCH:-} ]] || preparation "${@:2}" >"$1"; }

# Removes the test containers that are not in the listing $1, and counts in `failures` any that stay.
remove_new_test_containers() {
  local before=$1 id leaked
  failures=${failures:-0}
  for id in $(comm -13 <(printf '%s\n' "$before") <(test_containers)); do
    note "removing test container $id"
    podman rm -f "$id" >/dev/null || failures=$((failures + 1))
  done
  leaked=$(comm -13 <(printf '%s\n' "$before") <(test_containers))
  if [[ -n $leaked ]]; then
    note "test containers still present: $leaked" >&2
    failures=$((failures + 1))
  fi
}

# The name of the job's runner container, the `podman run` of its tests: s2-assets-integration-<pid>
# for integration.sh. A Ctrl-C ends the script but not always the runner: one ran on for 7 minutes
# after its script, holding the job lock through conmon, until removed by hand (#247).
runner=s2-assets-${0##*/}
runner=${runner%.sh}-$$

# Removes the job's runner container and its new test containers whenever it exits, stopped by INT or
# TERM too: a stopped background run left two PostgreSQL containers behind (F006-T2 retro). Call it
# once `before` holds the listing taken before the tests start; it also stops the private Podman service.
remove_test_containers_on_exit() {
  trap 'podman rm -f -t 0 --ignore "$runner" >/dev/null || true; remove_new_test_containers "$before"; stop_podman_service' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
}

# A run in which no test ran exits NO_TEST_RAN. A -t that names no test makes vitest skip every test and
# exit 0, and a -g that names none makes Playwright exit 1, so expect-red.sh would read the one as green
# and the other as red (#234 retro, break M1). ran_no_test reads the run's log.
NO_TEST_RAN=4
ran_no_test() {
  grep -qE '^Error: No tests found|No test files found' "$1" && return 0
  # vitest's summary line, such as "Tests  39 skipped (39)", names no test passed or failed.
  grep -E '^ *Tests +[0-9]' "$1" | grep -qvE 'passed|failed'
}

# Runs the API unit tests in the tooling image, built and installed beforehand: tests/unit, or the
# vitest arguments given. Output is uncoloured, so expect-red.sh and all.sh can read the test names.
# quality.sh and unit.sh share it; neither calls the other, because a job holds the lock above.
api_unit_tests() {
  (($#)) || set -- tests/unit
  local log status=0
  log=$(mktemp)
  podman run --rm --userns=keep-id --security-opt label=disable -v "$PWD:/work" -w /work -e NO_COLOR=1 \
    s2-assets-dev:ci pnpm --filter api exec vitest run "$@" 2>&1 | tee "$log" || status=$?
  if ran_no_test "$log"; then
    rm -f -- "$log"
    note "no test ran: no test matches $*" >&2
    return "$NO_TEST_RAN"
  fi
  rm -f -- "$log"
  return "$status"
}
