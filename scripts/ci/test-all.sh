#!/usr/bin/env bash
# Tests all.sh in a throwaway repository whose four jobs are stand-ins (#370 retro 1, decision 8089819825): the parts it
# cuts the jobs into, where a call ends, what the next call skips, and its table. quality.sh runs it after the steps
# --quick stops at. Each case prints ok, or × with what it saw; the script exits 1 when one failed.
#
#   scripts/ci/test-all.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
unset ALL_SH_MINUTES E2E_QUIET_MINUTES

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
note() { echo "${0##*/}: $*"; }
failures=0

repo=$tmp/repo
mkdir -p "$repo/scripts/ci" "$repo/scripts/dev" "$repo/apps/web/tests/e2e" "$tmp/logs"
cp scripts/ci/all.sh "$repo/scripts/ci/"
cp scripts/dev/memory-note.sh "$repo/scripts/dev/"
# A stand-in job: it records its call, runs the command in $tmp/during, and fails when $tmp/fail names it.
for job in security-scan quality integration e2e; do
  cat >"$repo/scripts/ci/$job.sh" <<EOF
#!/usr/bin/env bash
call="\${0##*/}\${*:+ \$*}"
echo "\$call" >>"$tmp/calls"
[[ ! -f "$tmp/during" ]] || . "$tmp/during"
if grep -qxF -- "\$call" "$tmp/fail"; then
  echo ' Tests 1 failed (9)'; echo ' 1 failed'; echo 'disk I/O error: resource temporarily unavailable'
  exit 1
fi
echo ' Tests 9 passed (9)'; echo ' 9 passed (1.0m)'
EOF
done
chmod +x "$repo"/scripts/*/*.sh
# 250, 100, 90, 10 and 50 KB of journeys, and auth.spec.ts, which only CI runs.
for spec in a:250 auth:1 b:100 c:90 d:10 e:50; do
  head -c "$((${spec#*:} * 1024))" /dev/zero >"$repo/apps/web/tests/e2e/${spec%:*}.spec.ts"
done
git -C "$repo" init -q
git -C "$repo" config user.name test-all.sh
git -C "$repo" config user.email test-all@invalid
git -C "$repo" config commit.gpgsign false
git -C "$repo" add .
git -C "$repo" commit -q -m base

# fresh: no result kept, no job failing.
fresh() { rm -rf "$tmp/state" "$tmp/during"; : >"$tmp/fail"; }
# all [arguments]: runs all.sh in the repository; its output goes in $out, its status in $code, its jobs' calls in $calls.
all() {
  : >"$tmp/calls"
  code=0
  out=$(cd "$repo" && XDG_STATE_HOME=$tmp/state TMPDIR=$tmp/logs scripts/ci/all.sh "$@" 2>&1) || code=$?
  calls=$(<"$tmp/calls")
}
# check <case> <seen> <want>
check() {
  if [[ $2 == "$3" ]]; then
    note "ok: $1"
  else
    echo "× ${0##*/}: $1: saw \"$2\", not \"$3\""
    failures=$((failures + 1))
  fi
}
# has <case> <text>: the last output holds <text>.
has() {
  if [[ $out == *"$2"* ]]; then
    note "ok: $1"
  else
    echo "× ${0##*/}: $1: no \"$2\" in:"
    sed 's/^/    /' <<<"$out"
    failures=$((failures + 1))
  fi
}

shards=$(printf 'integration.sh tests/integration --shard=%s/4\n' 1 2 3 4)
journeys=$'e2e.sh tests/e2e/a.spec.ts\ne2e.sh tests/e2e/b.spec.ts tests/e2e/c.spec.ts tests/e2e/d.spec.ts\ne2e.sh tests/e2e/e.spec.ts'
every=$'security-scan.sh\nquality.sh\n'$shards$'\n'$journeys

fresh
ALL_SH_MINUTES=0 all
check 'with no limit, one call runs every part in order, whole spec files of 200 KB at most to one, a longer one alone, auth.spec.ts to none' "$calls" "$every"
check 'every part passed: exit 0' "$code" 0
has 'the table gives a part its command, result and result line' '| `scripts/ci/integration.sh tests/integration --shard=2/4` | passed | Tests 9 passed (9) |'
ALL_SH_MINUTES=0 all
check 'a call after every part passed runs none' "$calls" ''
has 'and prints the table again' '| `scripts/ci/security-scan.sh` | passed |'
ALL_SH_MINUTES=0 all --base HEAD
check 'another base starts over, and quality.sh gets it' "$(head -2 <<<"$calls")" $'security-scan.sh\nquality.sh --base HEAD'
echo '// changed' >>"$repo/apps/web/tests/e2e/a.spec.ts"
ALL_SH_MINUTES=0 all
check 'another tree starts over' "$(head -1 <<<"$calls")" security-scan.sh
git -C "$repo" checkout -q -- .

fresh
ALL_SH_MINUTES=9 all
check 'nothing has run long: a call starts what ends within its limit' "$calls" "$every"
fresh
# Over quality.sh's 5 minutes and under a quarter of integration.sh's 7, with a minute to spare on either side.
ALL_SH_MINUTES=6 all --base HEAD
check 'a call ends before a part that may run past its limit' "$calls" $'security-scan.sh\nquality.sh --base HEAD'
check 'parts left: exit 3' "$code" 3
has 'it names the command that runs the rest' 'scripts/ci/all.sh --base HEAD'
[[ $out != *'| Job |'* ]] && seen=none || seen=table
check 'and prints no table yet' "$seen" none
ALL_SH_MINUTES=1 all --base HEAD
check 'the next call skips what passed, and runs one part however long' "$calls" 'integration.sh tests/integration --shard=1/4'

fresh
echo 'integration.sh tests/integration --shard=2/4' >"$tmp/fail"
ALL_SH_MINUTES=0 all
check 'a failed part does not stop the others' "$calls" "$every"
check 'a part failed: exit 1' "$code" 1
has 'the table names the host cause its log shows' '| `scripts/ci/integration.sh tests/integration --shard=2/4` | failed | Tests 1 failed (9); log shows: disk I/O error |'
: >"$tmp/fail"
ALL_SH_MINUTES=0 all
check 'once the table is out, a call runs the failed part alone' "$calls" 'integration.sh tests/integration --shard=2/4'
has 'and the table keeps the failure beside the pass' '| `scripts/ci/integration.sh tests/integration --shard=2/4` | passed | Tests 9 passed (9); failed before: Tests 1 failed (9); log shows: disk I/O error |'
check 'every part has passed now: exit 0' "$code" 0

fresh
echo security-scan.sh >"$tmp/fail"
all
check 'a failed security scan stops the run' "$calls" security-scan.sh
check 'with exit 1' "$code" 1
has 'and the table says the others did not run' '| `scripts/ci/quality.sh` | not run | security-scan.sh failed first, and its fix changes the tree this would test |'

fresh
echo 'case $call in quality.sh) echo "// edited" >>apps/web/tests/e2e/a.spec.ts ;; esac' >"$tmp/during"
ALL_SH_MINUTES=0 all
check 'an edit during a part ends the call' "$calls" $'security-scan.sh\nquality.sh'
check 'with exit 1' "$code" 1
has 'saying the part is void' 'VOID'
git -C "$repo" checkout -q -- .
rm "$tmp/during"
ALL_SH_MINUTES=0 all
check 'the part is run again on the tree it started on' "$(head -1 <<<"$calls")" quality.sh

fresh
echo 'case $call in quality.sh) kill -9 "$PPID" ;; esac' >"$tmp/during"
ALL_SH_MINUTES=0 all
rm "$tmp/during"
ALL_SH_MINUTES=0 all
check 'after a call is killed, the next takes up at the part it was in' "$(head -1 <<<"$calls")" quality.sh

fresh
# The second call is made once: were the lock broken, each call would start another without end, which brought the host
# down when the lock was broken on purpose (#393 retro).
cat >"$tmp/during" <<EOF
case \$call in quality.sh)
  [[ ! -e "$tmp/second" ]] || return 0
  second=0
  scripts/ci/all.sh >"$tmp/second" 2>&1 || second=\$?
  echo "exit \$second" >>"$tmp/second" ;;
esac
EOF
ALL_SH_MINUTES=0 all
rm "$tmp/during"
check 'a second call beside a running one starts no part' "$calls" "$every"
check 'and exits 4, saying so (#393 retro)' "$(grep -v MemAvailable "$tmp/second")" \
  $'all.sh: another call runs these parts: wait for its end, then run scripts/ci/all.sh\nexit 4'

fresh
ALL_SH_MINUTES=soon all
check 'an ALL_SH_MINUTES that is no number is refused' "$code" 2

((failures == 0)) || { note "$failures case(s) failed"; exit 1; }
note passed
