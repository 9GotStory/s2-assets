#!/usr/bin/env bash
# Tests e2e.sh's print_other_containers against a stand-in podman that prints known start events, with no container.
# Each event is the run's own, or another project's, on one ground only: its name, its image or its Testcontainers label. One prints its
# time as podman 6 does, in Unix seconds, and one as podman 4.9 does, as a date. quality.sh runs it after the steps
# --quick stops at (#247 retro, decision 7270558655). Each case prints ok, or × with what it saw; the script exits 1
# when one failed.
#
#   scripts/ci/test-other-containers.sh
set -euo pipefail
cd "$(dirname "$0")/../.."

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
note() { echo "${0##*/}: $*"; }

# The stand-in podman records its arguments, and prints the events in $tmp/events.
printf '%s\n' '#!/bin/sh' 'echo "$*" >"$(dirname "$0")/args"' 'cat "$(dirname "$0")/events"' >"$tmp/podman"
chmod +x "$tmp/podman"
# print_other_containers as e2e.sh defines it, with e2e.sh's note.
function=$(sed -n '/^print_other_containers() {/,/^}/p' scripts/ci/e2e.sh)

failures=0
# list <since>: runs print_other_containers with the stand-in podman, into $out and $args.
list() {
  out=$(PATH=$tmp:$PATH bash -c "note() { echo \"e2e.sh: \$*\"; }; $function"$'\n''print_other_containers "$1"' _ "$1" 2>&1)
  args=$(cat "$tmp/args")
}
# check <case> <text>...: texts $out holds. A text that starts with ! must be absent. A failed case starts with ×, so
# that expect-red.sh's table names it.
check() {
  local name=$1 problem='' text
  shift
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

cat >"$tmp/events" <<EOF
1796006846||elastic_wright|docker.io/koalaman/shellcheck@sha256:6186
1796006850||s2-assets-qdev-db|docker.io/library/postgres@sha256:10a5
1796006851||stoic_chaplygin|localhost/s2-assets-browser:ci
1796006852|true|hopeful_black|docker.io/library/postgres:18.6-alpine
1796006853||other_project_db|docker.io/library/postgres:18.6-alpine
2026-11-30 02:51:08.123456789 +0000 UTC||determined_mestorf|docker.io/aquasec/trivy:0.76.0
EOF
list 2026-11-30T02:44:00Z
check "another project's container, with its start time in Unix seconds" \
  'e2e.sh: containers of other projects that started during the run:' '  02:47:26 UTC elastic_wright docker.io/koalaman/shellcheck'
check "another project's container, not a test container, on the tests' PostgreSQL image" 'other_project_db docker.io/library/postgres:18.6-alpine'
check "a start time podman 4.9 prints as a date" '  2026-11-30 02:51:08.123456789 +0000 UTC determined_mestorf'
check "the run's own: named s2-assets-*, of an s2-assets image, or a Testcontainers container" \
  '!s2-assets-qdev-db' '!stoic_chaplygin' '!hopeful_black'
# grep -c fails when it counts none.
out="the heading $(grep -c 'containers of other projects' <<<"$out" || true) time(s)"
check 'the heading, once' 'the heading 1 time(s)'
out=$args
check 'the events asked for' 'events --since 2026-11-30T02:44:00Z --until ' '--filter event=start' '{{index .Attributes "org.testcontainers"}}|'

grep -E 's2-assets|\|true\|' "$tmp/events" >"$tmp/own" && mv "$tmp/own" "$tmp/events"
list 2026-11-30T02:44:00Z
check 'no container of another project, no heading' '!containers of other projects'

((failures == 0)) || { note "$failures case(s) failed"; exit 1; }
note passed
