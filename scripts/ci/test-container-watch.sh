#!/usr/bin/env bash
# Tests integration.sh's watch_test_containers against a stand-in podman and sleep, with no container: it stops the run
# once more test containers run than its limit, and not at the limit, not for those from before the run, and not once
# its script has ended. quality.sh runs it after the steps --quick stops at (#368 retro, decision 8051711416). Each case
# prints ok, or × with what it saw; the script exits 1 when one failed.
#
#   scripts/ci/test-container-watch.sh
set -euo pipefail
cd "$(dirname "$0")/../.."

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
note() { echo "${0##*/}: $*"; }

function_source=$(sed -n '/^watch_test_containers() {/,/^}/p' scripts/ci/integration.sh)
[[ -n $function_source ]] || { echo "× ${0##*/}: scripts/ci/integration.sh defines no watch_test_containers"; exit 1; }

# The stand-in podman lists, at its n-th `ps`, the containers in $tmp/ps.<n>, then those of the last such file, and
# records any other call. The stand-in sleep records how long it was asked to wait.
cat >"$tmp/podman" <<'EOF'
#!/bin/sh
dir=$(dirname "$0")
if [ "$1" = ps ]; then
  n=$(($(cat "$dir/n") + 1))
  [ -f "$dir/ps.$n" ] && echo "$n" >"$dir/n"
  cat "$dir/ps.$(cat "$dir/n")"
else
  echo "$*" >>"$dir/calls"
fi
EOF
printf '%s\n' '#!/bin/sh' 'echo "$1" >>"$(dirname "$0")/sleeps"' 'exec /usr/bin/env -i /bin/sleep 0.02' >"$tmp/sleep"
chmod +x "$tmp/podman" "$tmp/sleep"

failures=0
# watch <seconds> <limit> <before> <containers at each ps>...: runs the watcher in a script that ends after <seconds>,
# into $out, $found and $calls.
watch() {
  local seconds=$1 limit=$2 before=$3 n=0 listing
  shift 3
  rm -f -- "$tmp"/ps.* "$tmp/calls" "$tmp/found" "$tmp/sleeps"
  echo 0 >"$tmp/n"
  for listing in "$@"; do
    n=$((n + 1))
    tr ' ' '\n' <<<"$listing" >"$tmp/ps.$n"
  done
  : >"$tmp/calls"
  : >"$tmp/found"
  PATH=$tmp:$PATH bash -c "note() { echo \"integration.sh: \$*\"; }; before=\$(tr ' ' '\\n' <<<'$before'); runner=the-runner; MAX_WORKERS=4
$function_source
watch_test_containers $limit '$tmp/found' & echo \$! >'$tmp/watcher'; /bin/sleep $seconds" >"$tmp/out" 2>&1
  # The watcher outlives its script by one round at most.
  /bin/sleep 0.5
  still_running=no
  kill -0 "$(cat "$tmp/watcher")" 2>/dev/null && still_running=yes && kill "$(cat "$tmp/watcher")"
  out=$(cat "$tmp/out") found=$(cat "$tmp/found") calls=$(cat "$tmp/calls")
}
# check <case> <what it saw> <what it should be>
check() {
  if [[ $2 == "$3" ]]; then
    note "ok: $1"
  else
    echo "× ${0##*/}: $1: saw \"$2\", not \"$3\""
    sed 's/^/    /' <<<"$out"
    failures=$((failures + 1))
  fi
}

watch 1 3 'old' 'a b old' 'a b c old' 'a b c d old'
check 'more than the limit: the run is stopped once' "$calls" 'rm -f -t 0 --ignore the-runner'
check 'more than the limit: the number is recorded' "$found" 4
check 'more than the limit: the reason' "$out" \
  'integration.sh: 4 test databases are running, and 4 test files at a time need 3 at most: stopping the run'
check 'the wait between two looks' "$(sort -u "$tmp/sleeps")" 15
watch 1 3 'old older' 'a b c old older'
check 'at the limit, beside containers from before the run: nothing is stopped' "$calls$found" ''
check 'the watcher ends with its script' "$still_running" no

((failures == 0)) || { note "$failures case(s) failed"; exit 1; }
note passed
