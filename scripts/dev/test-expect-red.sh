#!/usr/bin/env bash
# Tests expect-red.sh --batch and --uncovered in a throwaway repository, with stand-in test commands and no container:
#   - the option errors;
#   - the selection of --changed-since, with --only and --part;
#   - --worktree's refusals, isolation and removal;
#   - a stop by INT, TERM or HUP, during a break and during the checkout;
#   - a run started beside a batch: it waits in the batch's working tree, and not beside a batch in a worktree (#367 retro);
#   - a worktree that cannot be checked out, or cannot be removed, in each of the removal's outcomes;
#   - the scope of --uncovered: an e2e support helper, and a change that adds no line in it;
#   - the order tests --uncovered lists: one that holds through a helper of its file, one from before the base, and one
#     a break names in "red" (#271 retro);
#   - "says": the round a break is aimed at, and the table's Error: column (#287 retro);
#   - a RED whose first Error: line is a 500 the break's "says" does not name (#275 retro);
#   - the Runs column: how many of the runs Playwright's or Vitest's summary counts failed, and an empty cell when the
#     test printed no summary (#293 retro); and the host's load a web run started at (#341 retro);
#   - a web break green under its -g run over its whole spec, RED BEYOND -g; a break --changed-since keeps for a
#     definition changed since its last batch; a capability --uncovered asks a break of (#333 retro);
#   - the breaks --uncovered takes for no proof: one that only drops a lock or a check of an order test, and one that
#     swaps a capability (#396 retro);
#   - an order (ORDER BY, orderBy) --uncovered asks a break of (#338 retro);
#   - a cap of a route's shape (.max(, .min() --uncovered asks a break of, and a RED by an earlier journey of the ticket
#     a break names (#340 retro);
#   - the time limit: the breaks it leaves, the command that runs them, and their fingerprints (#368 retro);
#   - the lines of a block that moved unchanged, which --uncovered lists apart (#368 retro);
#   - a break that cannot be applied, refused before any runs; the commit and the tree the table names; and one wait for
#     a quiet host in a batch (#369 retro);
#   - a test command that failed and printed no test result: ERROR, with its output kept (#384 retro);
#   - CI_BATCH, which spares the later runs of a batch their preparation, and not a break of what it reads (#393 retro);
#   - the total of each result under the table (#399 retro).
# quality.sh runs it after the steps --quick stops at (#247 retro, decision 7268684104). Each case prints
# ok, or × with what it saw; the script exits 1 when one failed.
#
#   scripts/dev/test-expect-red.sh
#
# EXPECT_RED_UNDER_TEST=<path> tests that copy of expect-red.sh instead. Breaks of expect-red.sh edit such a copy,
# because a break of the file itself rewrites the script bash is running, which then runs garbage.
set -euo pipefail
cd "$(dirname "$0")/../.."

tmp=$(mktemp -d)
# Two cases leave a write-protected folder behind on purpose.
trap 'chmod -R u+w -- "$tmp" 2>/dev/null; rm -rf -- "$tmp"' EXIT
repo=$tmp/repo
mkdir -p "$repo/scripts/dev" "$repo/scripts/ci" "$repo/apps/api/tests/integration" "$tmp/no-hooks" "$tmp/failing-hooks" "$tmp/slow-hooks"
cp "${EXPECT_RED_UNDER_TEST:-scripts/dev/expect-red.sh}" "$repo/scripts/dev/expect-red.sh"
cp scripts/dev/memory-note.sh "$repo/scripts/dev/"

# Stand-ins. integration.sh is a failing test run, so a break that runs it is RED; the name matters, since
# --changed-since resolves its test files from apps/api. One that names silent fails before any test runs, as does an
# e2e.sh run that names it with no -g (#384 retro).
stand_in() {
  printf '#!/bin/sh\n%s\n' "$2" >"$1"
  chmod +x "$1"
}
stand_in "$repo/scripts/ci/integration.sh" 'case " $* " in *" silent "*) printf "the database did not start\n × pnpm recursive exec failed\n"; exit 1;; esac
printf " × tests/integration/s.test.ts > the stand-in 12ms\n"; exit 1'
# A spec whose Journey W2 fails: a run that names -g or --grep=, or all-green, passes, and one that names always-red
# fails at Journey W1 (#333 retro).
stand_in "$repo/scripts/ci/e2e.sh" 'case " $* " in *" -g "*) ;; *" silent "*) echo "the web server did not start"; exit 1;; *" only-passed "*) printf "  ✓  1 [chromium] › tests/e2e/w.spec.ts › Journey W1: the step (1.0s)\n"; exit 1;; esac
case " $* " in *" always-red "*) printf "  ✘  1 [chromium] › tests/e2e/w.spec.ts › Journey W1: the step (1.0s)\n"; exit 1;; esac
case " $* " in *" t21-red "*) printf "  ✓  1 [chromium] › tests/e2e/f.spec.ts › Journey F001-T1.3: another ticket (1.0s)\n  ✘  2 [chromium] › tests/e2e/f.spec.ts › Journey F001-T2.1: the ticket, first (1.0s)\n"; exit 1;; esac
case " $* " in *" t13-red "*) printf "  ✘  1 [chromium] › tests/e2e/f.spec.ts › Journey F001-T1.3: another ticket (1.0s)\n"; exit 1;; esac
case " $* " in *" w2-passed "*) printf "  ✘  1 [chromium] › tests/e2e/w.spec.ts › Journey W1: the step (1.0s)\n  ✓  2 [chromium] › tests/e2e/w.spec.ts › Journey W2: the later step (1.0s)\n"; exit 1;; esac
case " $* " in *" -g "*|*" --grep="*|*" all-green "*) exit 0;; esac
printf "  ✘  2 [chromium] › tests/e2e/w.spec.ts › Journey W2: the later step (1.0s)\n"; exit 1'
stand_in "$tmp/failing-hooks/post-checkout" 'echo "post-checkout refused" >&2; exit 1'
# The two slow stand-ins write $tmp/ready once a stop can come: the checkout has begun, or the test has set its trap.
stand_in "$tmp/slow-hooks/post-checkout" ": >'$tmp/ready'; sleep 2"
# Fails, which reads RED, only in a worktree whose README holds the break while the main tree's does not.
stand_in "$tmp/isolated.sh" '[ "$PWD" != "$1" ] && grep -q BROKEN README.md && ! grep -q BROKEN "$1/README.md" && exit 1; exit 0'
stand_in "$tmp/slow.sh" "trap 'sleep 1; exit 130' INT; : >'$tmp/ready'; sleep 30"
stand_in "$tmp/protect.sh" 'mkdir -p locked && touch locked/f && chmod a-w locked'
stand_in "$tmp/lock.sh" 'git worktree lock --reason "test-expect-red.sh" "$PWD"'
# Fails as Playwright prints a journey of rounds that failed at its round "grant read", then as pnpm ends the run.
stand_in "$tmp/rounds.sh" 'printf "  ✘  1 [chromium] › tests/e2e/r.spec.ts › Journey R1: three rounds (1.0s)\n\n    Error: grant read\n\nError: ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL\n"; exit 1'
# Fails with no message of its own: pnpm's line is the only Error: line.
stand_in "$tmp/pnpm-only.sh" 'printf "  ✘  1 [chromium] › tests/e2e/p.spec.ts › Journey P1: no message (1.0s)\nError: ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL\n"; exit 1'
# Passes, with an Error: line in what it logged.
stand_in "$tmp/green-log.sh" 'echo "Error: a logged error"; exit 0'
# Fails as vitest prints a status assertion that received a 500, then one of another status; passes, with a 500's
# assertion in what it logged.
stand_in "$tmp/crash.sh" 'printf " × tests/integration/c.test.ts > the rule holds 12ms\nAssertionError: expected 500 to be 200 // Object.is equality\n"; exit 1'
stand_in "$tmp/refused.sh" 'printf " × tests/integration/c.test.ts > the rule holds 12ms\nAssertionError: expected 409 to be 200 // Object.is equality\n"; exit 1'
stand_in "$tmp/green-500.sh" 'echo "AssertionError: expected 500 to be 200 // Object.is equality"; exit 0'
# Fail and pass as Playwright ends a run of --repeat-each 10, and as Vitest ends a file of 40 tests, each with its
# summary lines (#293 retro). Each also prints a line that a pattern crossing a line break would count: a logged
# "1 failed …" at column 0 after a blank line, and a line of only "Tests" before a "9 failed …".
stand_in "$tmp/repeats.sh" 'printf "  ✘  1 [chromium] › tests/e2e/t.spec.ts › Journey T1: a race (1.0s)\n\n    Error: the alert\n\n1 failed request in the page log\n\n  3 failed\n    [chromium] › tests/e2e/t.spec.ts:1:1 › Journey T1: a race\n  7 passed (2.0s)\n"; exit 1'
# Fails as a journey does in a run that e2e.sh started on a busy host (#341 retro).
stand_in "$tmp/loaded.sh" 'printf "e2e.sh: the host'"\\047"'s load is still 12.40 after 2 minutes; starting, so a journey may run past its timeout\n  ✘  1 [chromium] › tests/e2e/t.spec.ts › Journey T1: a race (1.0s)\n\n    Error: the alert\n\n  1 failed\n"; exit 1'
# e2e.sh by name, on a host whose load falls while the first break waits, four seconds standing in for that wait, and is
# up again for the next. It writes down the minutes it was told to wait (#369, #398 retros).
mkdir "$tmp/quiet"
stand_in "$tmp/quiet/e2e.sh" "echo \"\$E2E_QUIET_MINUTES\" >>'$tmp/waits'
if [ \"\$E2E_QUIET_MINUTES\" = 0 ]; then echo \"e2e.sh: the host's load is still 12.40 after 0 minutes; starting, so a journey may run past its timeout\"
else sleep 4; echo \"e2e.sh: the host's load fell to 4.10 after 110 seconds\"; fi
printf '  ✘  1 [chromium] › tests/e2e/w.spec.ts › Journey W1: the step (1.0s)\n\n    Error: the alert\n\n  1 failed\n'; exit 1"
stand_in "$tmp/repeats-green.sh" 'printf "  10 passed (2.0s)\n"; exit 0'
stand_in "$tmp/vitest-count.sh" 'printf " × tests/integration/c.test.ts > the rule holds 12ms\nAssertionError: expected 409 to be 200 // Object.is equality\nTests\n9 failed requests in the log\n\n Test Files  1 failed (1)\n      Tests  1 failed | 39 passed | 2 skipped (42)\n"; exit 1'

# A red test that takes two seconds (#368 retro).
stand_in "$tmp/two-seconds.sh" 'sleep 2; exit 1'
# A red test beside which someone edits another file of the tree (#369 retro).
stand_in "$tmp/edits.sh" 'echo "an edit meanwhile" >>b.txt; exit 1'

unset EXPECT_RED_MINUTES
export XDG_CACHE_HOME=$tmp/cache
cache=$XDG_CACHE_HOME/s2-assets-expect-red
cd "$repo"
git init -q
git config user.name test-expect-red.sh
git config user.email test-expect-red@invalid
git config commit.gpgsign false
git config core.hooksPath "$tmp/no-hooks"
for file in README.md a.txt b.txt apps/api/tests/integration/same.test.ts apps/api/tests/integration/changed.test.ts; do
  echo "the old line of $file" >"$file"
done
# An order test from before the change, which --uncovered leaves out (#271 retro).
printf '%s\n' "it('C9: an order test from before', async () => {" '  await whileHolding(decide, cancel);' '});' \
  >apps/api/tests/integration/old-order.test.ts
# The journeys a web break's "red" and -g name (#334 retro).
mkdir -p apps/web/tests/e2e
printf '%s\n' "test.describe.serial('W journeys', () => {" "  test('Journey W1: the step', async () => {});" \
  "  test('Journey W2: the later step\\'s title', async () => {});" '});' >apps/web/tests/e2e/w.spec.ts
# Journeys named by their ticket, as the journeys of a feature are (#340 retro).
printf '%s\n' "test.describe.serial('F001 journeys', () => {" "  test('Journey F001-T1.3: another ticket', async () => {});" \
  "  test('Journey F001-T2.1: the ticket, first', async () => {});" "  test('Journey F001-T2.2: the ticket, second', async () => {});" \
  '});' >apps/web/tests/e2e/f.spec.ts
# The tests a Vitest break's -t names (#335 retro); same.test.ts holds a title that names a file, which
# S-pattern-value's -t selects.
printf '%s\n' "describe('T rules', () => {" "  it('T1: the rule holds', async () => {});" \
  "  it(" "    'T2: another\\'s rule'," '    async () => {}' '  );' '});' >apps/api/tests/integration/t.test.ts
echo "it('tests/integration/changed.test.ts, a title that names a file', () => {});" >>apps/api/tests/integration/same.test.ts
git add -A
git commit -q -m base
base=$(git rev-parse HEAD)
echo 'a line the change adds' >>b.txt
echo 'a line the change adds' >>apps/api/tests/integration/changed.test.ts
git commit -q -am change
orphan=$(git commit-tree "$(git hash-object -t tree /dev/null)" -m 'a commit with no merge base')

# breaks <name> <json>: writes a breaks file. break_of <name> <file> <test...>: one break of the file's old line.
breaks() { printf '%s\n' "$2" >"$tmp/$1.json"; }
break_of() {
  local name=$1 file=$2
  shift 2
  python3 -I -c 'import json, sys; n, f, *t = sys.argv[1:]; print(json.dumps({"name": n, "file": f, "old": f"the old line of {f}", "new": "BROKEN", "test": t}))' "$name" "$file" "$@"
}
# Two words, left unquoted on purpose: a test that names an unchanged file.
unchanged_test='scripts/ci/integration.sh tests/integration/same.test.ts'
breaks select "[$(break_of S-file b.txt $unchanged_test),
  {\"name\": \"S-edits\", \"edits\": [{\"file\": \"a.txt\", \"old\": \"the old line of a.txt\", \"new\": \"BROKEN\"}, {\"file\": \"b.txt\", \"old\": \"the old line of b.txt\", \"new\": \"BROKEN\"}], \"test\": [\"scripts/ci/integration.sh\", \"tests/integration/same.test.ts\"]},
  $(break_of S-test a.txt scripts/ci/integration.sh tests/integration/changed.test.ts),
  $(break_of S-unchanged a.txt $unchanged_test),
  $(break_of S-no-file a.txt false),
  $(break_of S-directory a.txt scripts/ci/integration.sh tests/integration),
  $(break_of S-pattern-value a.txt $unchanged_test -t tests/integration/changed.test.ts)]"
# Each test names a file, so a change that touches none of them keeps no break.
breaks named "[$(break_of N-file b.txt $unchanged_test), $(break_of N-unchanged a.txt $unchanged_test)]"
breaks web "[$(break_of W-no-red README.md scripts/ci/e2e.sh tests/e2e/route-smoke.spec.ts)]"
breaks paths "[$(break_of P-absolute /etc/hostname false), $(break_of P-dotdot ../a.txt false)]"
breaks isolation "[$(break_of W-red README.md "$tmp/isolated.sh" "$repo"), $(break_of W-green README.md true)]"
breaks slow "[$(break_of slow README.md "$tmp/slow.sh"), $(break_of after README.md true)]"
breaks protect "[$(break_of protect README.md "$tmp/protect.sh")]"
breaks lock "[$(break_of lock README.md "$tmp/lock.sh")]"
breaks quick "[$(break_of quick README.md true)]"
# says_of <name> <says> <stand-in> <journey>: a break aimed at a round, as "says" names it (#287 retro).
says_of() {
  python3 -I -c 'import json, sys; n, s, t, r = sys.argv[1:]; print(json.dumps({"name": n, "file": "README.md", "old": "the old line of README.md", "new": "BROKEN", "test": [t], "red": [r], "says": s}))' "$@"
}
breaks says "[$(says_of says-round 'grant read' "$tmp/rounds.sh" 'Journey R1:'),
  $(says_of says-other-round POST "$tmp/rounds.sh" 'Journey R1:'),
  $(says_of says-other-journey POST "$tmp/rounds.sh" 'Journey R9:'),
  $(says_of says-no-line POST "$tmp/pnpm-only.sh" 'Journey P1:'),
  $(says_of says-green 'grant read' "$tmp/green-log.sh" 'Journey G1:')]"
breaks says-blank "[$(says_of says-blank ' ' "$tmp/rounds.sh" 'Journey R1:')]"
breaks says-number "[$(says_of says-number ' ' "$tmp/rounds.sh" 'Journey R1:' | sed 's/"says": " "/"says": 3/')]"
# crash_of <name> <stand-in> [<says>]: a break of the test "the rule holds", with "says" when one is given (#275 retro).
crash_of() {
  python3 -I -c 'import json, sys; n, t, *s = sys.argv[1:]; print(json.dumps({"name": n, "file": "README.md", "old": "the old line of README.md", "new": "BROKEN", "test": [t], "red": ["the rule holds"], **({"says": s[0]} if s else {})}))' "$@"
}
breaks crash "[$(crash_of crash-500 "$tmp/crash.sh"),
  $(crash_of crash-500-says "$tmp/crash.sh" 'expected 500 to be 200'),
  $(crash_of crash-409 "$tmp/refused.sh")]"
breaks crash-green "[$(crash_of crash-green "$tmp/green-500.sh")]"
breaks runs "[$(says_of runs-playwright 'the alert' "$tmp/repeats.sh" 'Journey T1:'),
  $(says_of runs-green 'the alert' "$tmp/repeats-green.sh" 'Journey T1:'),
  $(says_of runs-loaded 'the alert' "$tmp/loaded.sh" 'Journey T1:'),
  $(crash_of runs-vitest "$tmp/vitest-count.sh")]"

note() { echo "${0##*/}: $*"; }
failures=0
# run <expect-red.sh arguments...>: runs a batch to its end.
run() {
  status=0
  scripts/dev/expect-red.sh "$@" >"$tmp/out" 2>"$tmp/err" || status=$?
}
# signal_batch <signal> <expect-red.sh arguments...>: starts a batch, and sends it the signal once a slow stand-in has
# written $tmp/ready.
signal_batch() {
  local signal=$1 pid
  shift
  rm -f -- "$tmp/ready"
  scripts/dev/expect-red.sh "$@" >"$tmp/out" 2>"$tmp/err" &
  pid=$!
  for _ in {1..300}; do
    [[ -e $tmp/ready ]] && break
    sleep 0.1
  done
  # A batch that ended first is caught by its case's check.
  kill -s "$signal" "$pid" 2>/dev/null || true
  status=0
  wait "$pid" || status=$?
}
# check <case> <exit status> <text>...: the batch's exit status, and texts its output holds. A text that starts with !
# must be absent.
check() {
  local name=$1 want=$2 seen problem='' text
  shift 2
  seen=$(<"$tmp/out")$'\n'$(<"$tmp/err")
  ((status == want)) || problem="exit $status, not $want"
  for text in "$@"; do
    if [[ $text == '!'* ]]; then
      [[ $seen != *"${text#!}"* ]] || problem="${problem:+$problem; }\"${text#!}\" is there"
    else
      [[ $seen == *"$text"* ]] || problem="${problem:+$problem; }no \"$text\""
    fi
  done
  report "$name" "$problem" "$seen"
}
# with_hooks <folder> <command...>: runs the command with git's hooks taken from the folder.
with_hooks() {
  local hooks=$1
  shift
  GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=$hooks "$@"
}
# check_left_behind <case>: what a batch must leave behind: the main tree clean and alone in git's list, and no folder in the cache.
check_left_behind() {
  local problem=''
  [[ -z $(git status --porcelain) ]] || problem="the tree has changes: $(git status --porcelain | tr '\n' ' ')"
  (($(git worktree list --porcelain | grep -c '^worktree ') == 1)) || problem="${problem:+$problem; }git lists another worktree"
  [[ -z $(ls -A "$cache" 2>/dev/null) ]] || problem="${problem:+$problem; }$cache holds $(ls -A "$cache" | tr '\n' ' ')"
  report "$1: nothing left behind" "$problem" ''
}
# A failed case starts with ×, as vitest's does, so that expect-red.sh's table names it and its "red" can name a case.
report() {
  if [[ -n $2 ]]; then
    echo "× ${0##*/}: $1: $2"
    [[ -z $3 ]] || sed 's/^/    /' <<<"$3"
    failures=$((failures + 1))
  else
    note "ok: $1"
  fi
}

run --batch "$tmp/missing.json"
check 'a breaks file that does not exist' 2 'usage: expect-red.sh --batch'
run --batch "$tmp/quick.json" --worktree --worktree
check '--worktree twice' 2 'cannot read the options --worktree'
run --batch "$tmp/quick.json" --only
check '--only with no value' 2 'cannot read the options --only'
run --batch "$tmp/quick.json" --part 3/2
check '--part 3/2' 2 '--part 3/2 is not k/n'
run --batch "$tmp/quick.json" --only '('
check '--only that is not a regular expression' 2 'is not a regular expression'
run --batch "$tmp/select.json" --changed-since no-such-commit
check '--changed-since a name that is no commit' 2 '--changed-since no-such-commit names no commit'
run --batch "$tmp/select.json" --changed-since "$orphan"
check '--changed-since a commit with no merge base' 2 "git diff $orphan...HEAD failed" 'no merge base'
run --batch "$tmp/named.json" --changed-since HEAD
check '--changed-since HEAD keeps none' 2 'kept 0 of the 2 breaks and skipped 2' 'the options select none of the 2 breaks'
run --batch "$tmp/web.json"
check 'a web break that names no journey' 2 'name the journey of each web break in "red"' 'W-no-red'
run --batch "$tmp/says-blank.json"
check 'a blank "says"' 2 'give "says" the text of the Error: line the round prints: says-blank'
run --batch "$tmp/says-number.json"
check 'a "says" that is no text' 2 'give "says" the text of the Error: line the round prints: says-number'
run --batch "$tmp/says.json"
check '"says" names the round that failed, or another' 1 '| says-round | RED |  | ' ' | grant read |' \
  '| says-other-round | RED ELSEWHERE |  | not "POST", but grant read | grant read |' \
  '| says-other-journey | RED ELSEWHERE |  | not Journey R9:, but ' \
  '| says-no-line | RED ELSEWHERE |  | not "POST", but no Error: line |  |' \
  '| says-green | STAYED GREEN | ' '!| a logged error |' '!ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL |' \
  '| Break | Result | Runs | First failing test, or the last output | First Error: line |'
check_left_behind '"says"'
run --batch "$tmp/crash.json"
check 'a RED by a 500 that "says" does not name' 1 \
  '| crash-500 | RED BY 500 |  | the route answered 500' ' | expected 500 to be 200 // Object.is equality |' \
  '| crash-500-says | RED | ' '| crash-409 | RED | '
check_left_behind 'a RED by a 500'
run --batch "$tmp/crash-green.json"
check 'a 500 logged by a test that passed' 1 '| crash-green | STAYED GREEN | '
run --batch "$tmp/runs.json"
check 'Runs counts the failed runs from the summary (#293 retro), and names the load of a busy host (#341 retro)' 1 \
  '| runs-playwright | RED | 3 of 10 failed | ' '| runs-green | STAYED GREEN | 0 of 10 failed | ' \
  '| runs-loaded | RED | 1 of 1 failed, host load 12.40, waited 120 s | ' \
  '| runs-vitest | RED | 1 of 40 failed | '
check 'the total of each result under the table (#399 retro)' 1 'expect-red.sh: 3 of the 4 breaks run are RED; 1 STAYED GREEN'
check_left_behind 'Runs'
# CI_BATCH is one name for a batch, another for the next, and unset for a break of a file that the preparation of a job
# in scripts/ci reads (#393 retro, decision 8143738308).
stand_in "$tmp/batch-name.sh" "echo \"\${CI_BATCH-none}\" >>'$tmp/names'; exit 1"
echo 'the old line of package.json' >package.json
git add package.json && git commit -q -m 'a package.json'
breaks prepared "[$(break_of prepared-first README.md "$tmp/batch-name.sh"), $(break_of prepared-package package.json "$tmp/batch-name.sh"),
  $(break_of prepared-last a.txt "$tmp/batch-name.sh")]"
run --batch "$tmp/prepared.json"
run --batch "$tmp/prepared.json" --only first
mapfile -t names <"$tmp/names"
problem=
[[ ${#names[@]} == 4 && ${names[0]} != none && ${names[0]} == "${names[2]}" && ${names[1]} == none && ${names[3]} != "${names[0]}" ]] \
  || problem="the runs saw ${names[*]}"
report 'a batch names itself to its runs, but not to a break of what they prepare from' "$problem" ''
# Of a break of the API and two web breaks, the first web break alone waits for a quiet host, whether or not the load
# fell in time (#369 retro, decision 8083604027; #398 retro, decision 8206692002). Were its wait counted as its length,
# the last break would end past the limit of 7.2 seconds and be left.
breaks busy "[$(break_of busy-api README.md false), $(says_of busy-first 'the alert' "$tmp/quiet/e2e.sh" 'Journey W1:'),
  $(says_of busy-second 'the alert' "$tmp/quiet/e2e.sh" 'Journey W1:')]"
export EXPECT_RED_MINUTES=0.12
run --batch "$tmp/busy.json"
unset EXPECT_RED_MINUTES
check 'a batch waits for a quiet host once, shows that wait, and does not count it as the length of a break' 0 \
  '| busy-first | RED | 1 of 1 failed, host load 4.10, waited 110 s | ' '| busy-second | RED | 1 of 1 failed, host load 12.40 | '
[[ $(<"$tmp/waits") == $'2\n0' ]] && problem= || problem="the waits were $(tr '\n' ' ' <"$tmp/waits")"
report 'the first web break waits 2 minutes when none are set, and the next starts at once' "$problem" ''
# Minutes that are set are the first web break's (#395 retro, decision 8177530695).
: >"$tmp/waits"
E2E_QUIET_MINUTES=1 run --batch "$tmp/busy.json"
[[ $(<"$tmp/waits") == $'1\n0' ]] && problem= || problem="the waits were $(tr '\n' ' ' <"$tmp/waits")"
report 'the first web break waits the minutes that are set' "$problem" ''

run --batch "$tmp/select.json" --changed-since "$base"
check '--changed-since keeps a break for its file, an edit, its test file, a test that names no file or a directory' 0 \
  'kept 5 of the 7 breaks and skipped 2' 'skipped: S-unchanged, S-pattern-value' \
  '| S-file | RED |' '| S-edits | RED |' '| S-test | RED |' '| S-no-file | RED |' '| S-directory | RED |'
check_left_behind '--changed-since'
run --batch "$tmp/select.json" --changed-since "$base" --only '^S-(file|edits|test)$' --part 2/3
check '--changed-since with --only and --part' 0 'running 1 of the 7 breaks: S-edits to S-edits'
# A batch ends itself before a break that would end past its limit, were it as long as the longest so far, and prints the
# command that runs the rest: in #368 eight parts cut by hand ran past 10 minutes (#368 retro, decision 8051711416).
breaks limited "[$(break_of L-first README.md "$tmp/two-seconds.sh"), $(break_of 'L second (b|c)' README.md false),
  $(break_of "L-third's" README.md false), $(break_of L-other README.md false)]"
export EXPECT_RED_MINUTES=0.05
run --batch "$tmp/limited.json" --only '^L.(first|second|third)'
unset EXPECT_RED_MINUTES
check 'the time limit leaves the breaks that would end past it' 3 '| L-first | RED |' '!| L second' "!| L-third" \
  'expect-red.sh: 2 of the 3 breaks did not run within 0.05 minutes. Run them with:' \
  'expect-red.sh: 1 of the 1 breaks run are RED' '!breaks run are RED;'
check_left_behind 'the time limit'
rest=$(sed -n '$p' "$tmp/out")
[[ $(python3 -I -c 'import json, sys; print(*json.load(open(sys.argv[1])))' "$tmp/limited.json.runs") == L-first ]] \
  && problem= || problem="the runs file holds $(cat "$tmp/limited.json.runs")"
report 'only the breaks that ran are recorded' "$problem" ''
status=0
eval "$rest" >"$tmp/out" 2>"$tmp/err" || status=$?
check 'the command it prints runs the rest alone' 0 'running 2 of the 4 breaks' '| L second (b|c) | RED |' "| L-third's | RED |" '!did not run within'
export EXPECT_RED_MINUTES=0.0001
run --batch "$tmp/quick.json" --worktree
unset EXPECT_RED_MINUTES
check 'a limit gone before the first break runs none, and keeps --worktree' 3 '1 of the 1 breaks did not run' "--only '^(quick)\$' --worktree"
check_left_behind 'a limit gone before the first break'
export EXPECT_RED_MINUTES=0
run --batch "$tmp/limited.json" --only first
check 'a limit of 0 is none' 0 '| L-first | RED |' '!did not run within'
export EXPECT_RED_MINUTES=nine
run --batch "$tmp/quick.json"
unset EXPECT_RED_MINUTES
check 'a limit that is no number' 2 'EXPECT_RED_MINUTES=nine is no number of minutes'
# A batch records each break it ran, and --changed-since keeps one whose definition changed since, its files unchanged:
# in #333 seven corrected "says" were skipped (#333 retro, decision 7552541275).
breaks redefined "[$(break_of D-same a.txt $unchanged_test), $(break_of D-again a.txt $unchanged_test)]"
run --batch "$tmp/redefined.json"
check 'a batch records the breaks it ran' 0 '| D-same | RED |' '| D-again | RED |'
sed -i 's/"name": "D-again", "file": "a.txt", "old": "the old line of a.txt", "new": "BROKEN"/"name": "D-again", "file": "a.txt", "old": "the old line of a.txt", "new": "BROKEN AGAIN"/' "$tmp/redefined.json"
run --batch "$tmp/redefined.json" --changed-since HEAD
check '--changed-since keeps a break redefined since its last batch' 0 'kept 1 of the 2 breaks and skipped 1' \
  'redefined since their last batch: D-again' 'skipped: D-same' '| D-again | RED |' '!| D-same |'
# A web break green under its -g runs its whole spec once more, and is RED BEYOND -g when a journey its -g left out
# fails: in #333 a break covered by T1.3 ran -g F013-T1\.1 alone (#333 retro, decision 7552541275).
web_of() {
  python3 -I -c 'import json, sys; n, *t = sys.argv[1:]; print(json.dumps({"name": n, "file": "README.md", "old": "the old line of README.md", "new": "BROKEN", "test": ["scripts/ci/e2e.sh", *t], "red": ["Journey W1:"]}))' "$@"
}
breaks beyond "[$(web_of B-beyond tests/e2e/w.spec.ts -g 'Journey W1'), $(web_of B-grep-option tests/e2e/w.spec.ts '--grep=Journey W1'),
  $(web_of B-green-wide tests/e2e/w.spec.ts -g 'Journey W1' all-green), $(web_of B-green-plain all-green),
  $(web_of B-red tests/e2e/w.spec.ts -g 'Journey W1' always-red), $(break_of B-not-web README.md true -g x)]"
run --batch "$tmp/beyond.json"
check 'a web break green under its -g runs its whole spec' 1 \
  '| B-red | RED |' '!B-red: green under its -g' '| B-not-web | STAYED GREEN |' '!B-not-web: green under its -g' \
  '| B-beyond | RED BEYOND -g |' 'red in 2 [chromium] › tests/e2e/w.spec.ts › Journey W2: the later step' \
  '| B-grep-option | RED BEYOND -g |' \
  '| B-green-wide | STAYED GREEN |' '| B-green-plain | STAYED GREEN |' \
  'B-beyond: green under its -g, running its whole spec' '!B-green-plain: green under its -g'
check_left_behind 'RED BEYOND -g'
# A test command that failed and printed no test result says nothing of the break: ERROR, its output kept beside the
# breaks file. In #384 such a run read STAYED GREEN, and its cause was lost with its output (#384 retro, decision
# 8117406009). One that printed a passed test did run, and a command that is no test run, such as a typecheck, prints none.
breaks silent "[$(web_of 'N web/1' silent), $(web_of N-wide tests/e2e/w.spec.ts -g 'Journey W1' silent),
  $(break_of N-api README.md scripts/ci/integration.sh silent), $(web_of N-passed only-passed),
  $(crash_of N-named false), $(break_of N-other README.md false)]"
run --batch "$tmp/silent.json"
check 'a test command that failed with no test result is an ERROR' 2 \
  '| N web/1 | ERROR |  | the test command failed and printed no test result: see silent.json.N_web_1.out |' \
  '| N-wide | ERROR |  | the test command failed and printed no test result: see silent.json.N-wide.out |' \
  '| N-api | ERROR |  | the test command failed and printed no test result: see silent.json.N-api.out |' \
  '| N-named | ERROR |' '| N-passed | STAYED GREEN |' '| N-other | RED |' "its output is in $tmp/silent.json.N-api.out"
(cd "$tmp" && grep -H 'did not start' silent.json.*.out) >"$tmp/out" 2>/dev/null || true
: >"$tmp/err"
status=$(find "$tmp" -name 'silent.json.*.out' | wc -l)
check 'the output of each run with no test result is kept, and no other' 4 \
  'silent.json.N_web_1.out:the web server did not start' 'silent.json.N-wide.out:the web server did not start' \
  'silent.json.N-api.out:the database did not start'
check_left_behind 'ERROR with no test result'
# A web break's "red" names a journey title and its -g selects it, checked before any break runs: in #334 -g
# 'Journey F013-T1\.1:' named "Journey F013-T1.1 (J1):", and 47 breaks ran no test or the wrong journeys (#334 retro).
journey_of() {
  python3 -I -c 'import json, sys; n, r, *t = sys.argv[1:]; print(json.dumps({"name": n, "file": "README.md", "old": "the old line of README.md", "new": "BROKEN", "test": ["scripts/ci/e2e.sh", *t], "red": [r]}))' "$@"
}
breaks journeys "[$(journey_of J-ok 'Journey W1:' tests/e2e/w.spec.ts -g 'Journey W1:'),
  $(journey_of J-describe 'Journey W2:' tests/e2e/w.spec.ts -g 'W journeys'),
  $(journey_of J-quoted "step's title" tests/e2e/w.spec.ts -g "later step's"),
  $(journey_of J-every-spec 'Journey W1:'),
  $(journey_of J-grep-misses 'Journey W1:' tests/e2e/w.spec.ts -g 'Journey W1\.'),
  $(journey_of J-grep-option-misses 'Journey W2:' tests/e2e/w.spec.ts '--grep=Journey W1'),
  $(journey_of J-no-title 'Journey W9:' tests/e2e/w.spec.ts -g 'Journey W9'),
  $(journey_of J-no-spec 'Journey W1:' tests/e2e/none.spec.ts -g 'Journey W1'),
  $(journey_of J-bad-grep 'Journey W1:' tests/e2e/w.spec.ts -g '(')]"
run --batch "$tmp/journeys.json"
check 'a web break whose -g or "red" names no journey title, before any break runs' 2 \
  'name a journey title in "red" and select it with -g' \
  "J-grep-misses: -g 'Journey W1\\\\.' selects no journey \"red\" names (\"Journey W1:\"), such as \"Journey W1: the step\"" \
  "J-grep-option-misses: -g 'Journey W1' selects no journey \"red\" names (\"Journey W2:\")" \
  'J-no-title: "red" names "Journey W9:", which no journey title in tests/e2e/w.spec.ts holds' \
  'J-no-spec: apps/web/tests/e2e/none.spec.ts is no spec file' 'J-bad-grep: -g' \
  '!J-ok' '!J-describe' '!J-quoted' '!J-every-spec' '!| Break |'
run --uncovered "$base" "$tmp/journeys.json"
check '--uncovered lists a web break whose -g or "red" names no journey title' 1 'J-grep-misses: -g' \
  'J-grep-option-misses: -g' 'J-no-title: "red" names' 'J-no-spec:' 'J-bad-grep:' '!J-ok' '!J-describe' '!J-quoted' '!J-every-spec'
# A web break whose "red" names two journeys of one serial spec, and a Vitest break whose -t selects no test title,
# checked before any break runs: in #335 W6 named T1.1 and T2.1 and read STAYED GREEN, and three -t named no test
# (#335 retro, decision 7665707540).
vitest_of() {
  python3 -I -c 'import json, sys; n, *t = sys.argv[1:]; print(json.dumps({"name": n, "file": "README.md", "old": "the old line of README.md", "new": "BROKEN", "test": ["scripts/ci/integration.sh", *t]}))' "$@"
}
breaks names "[$(vitest_of T-ok tests/integration/t.test.ts -t 'T1:'),
  $(vitest_of T-describe tests/integration/t.test.ts -t 'T rules T2'),
  $(vitest_of T-quoted tests/integration/t.test.ts --testNamePattern="another's"),
  $(vitest_of T-every-file -t 'T1:'),
  $(vitest_of T-no-pattern tests/integration/none.test.ts),
  $(vitest_of T-misses tests/integration/t.test.ts -t 'T9'),
  $(vitest_of T-no-file tests/integration/none.test.ts -t 'T1'),
  $(vitest_of T-bad tests/integration/t.test.ts -t '('),
  {\"name\": \"J-two-serial\", \"file\": \"README.md\", \"old\": \"the old line of README.md\", \"new\": \"BROKEN\", \"test\": [\"scripts/ci/e2e.sh\", \"tests/e2e/w.spec.ts\", \"-g\", \"Journey W\"], \"red\": [\"Journey W1:\", \"Journey W2:\"]}]"
run --batch "$tmp/names.json"
check 'a Vitest break whose -t selects no test, and "red" naming two journeys of a serial spec, before any break runs' 2 \
  'a test title with -t' "T-misses: -t 'T9' selects no test of tests/integration/t.test.ts" \
  'T-no-file: apps/api/tests/integration/none.test.ts is no test file' "T-bad: -t '(' is no regular expression" \
  'J-two-serial: "red" names 2 journeys of the serial tests/e2e/w.spec.ts' \
  '!T-ok' '!T-describe' '!T-quoted' '!T-every-file' '!T-no-pattern' '!| Break |'
run --uncovered "$base" "$tmp/names.json"
check '--uncovered lists them too' 1 'T-misses: -t' 'T-no-file:' 'T-bad: -t' 'J-two-serial: "red" names 2' '!T-ok' '!T-describe'
# A journey that did not run after an earlier one of its serial spec failed is RED EARLIER; one that ran and passed
# is RED ELSEWHERE (#335 retro).
earlier_of() {
  python3 -I -c 'import json, sys; n, *t = sys.argv[1:]; print(json.dumps({"name": n, "file": "README.md", "old": "the old line of README.md", "new": "BROKEN", "test": ["scripts/ci/e2e.sh", "tests/e2e/w.spec.ts", "-g", "Journey W", *t], "red": ["Journey W2:"]}))' "$@"
}
breaks earlier "[$(earlier_of E-earlier always-red), $(earlier_of E-elsewhere w2-passed)]"
run --batch "$tmp/earlier.json"
check 'a journey a failed earlier one stopped is RED EARLIER' 1 '| E-earlier | RED EARLIER |' \
  'Journey W2: did not run: the serial spec stopped at 1 [chromium] › tests/e2e/w.spec.ts › Journey W1' \
  '| E-elsewhere | RED ELSEWHERE |' 'not Journey W2:, but 1 [chromium]'
check_left_behind 'RED EARLIER'
# An earlier journey of the ticket the break names caught it: RED, with that journey in its row. An earlier journey of
# another ticket stays RED EARLIER (#340 retro, decision 7973144256): in #340, 13 breaks ran again to name another T8 journey.
ticket_of() {
  python3 -I -c 'import json, sys; n, *t = sys.argv[1:]; print(json.dumps({"name": n, "file": "README.md", "old": "the old line of README.md", "new": "BROKEN", "test": ["scripts/ci/e2e.sh", "tests/e2e/f.spec.ts", "-g", "Journey F001", *t], "red": ["Journey F001-T2.2:"]}))' "$@"
}
breaks ticket "[$(ticket_of K-own t21-red), $(ticket_of K-other t13-red)]"
run --batch "$tmp/ticket.json"
check 'an earlier journey of the same ticket is RED, of another ticket RED EARLIER' 1 '| K-own | RED |' \
  'Journey F001-T2.1: the ticket, first (1.0s): an earlier journey of the ticket of Journey F001-T2.2:, which did not run' \
  '| K-other | RED EARLIER |' 'Journey F001-T2.2: did not run: the serial spec stopped at 1 [chromium] › tests/e2e/f.spec.ts › Journey F001-T1.3'
check_left_behind 'RED by an earlier journey of the ticket'

# The line under the table names the commit and the tree the breaks ran on (#369 retro, decision 8083604027).
at_head="breaks run at $(git rev-parse --short HEAD), tree"
run --batch "$tmp/quick.json"
check 'a batch says it ran on a clean tree' 1 "$at_head clean" '!at the end'
echo 'an uncommitted change' >>a.txt
run --batch "$tmp/quick.json"
check 'a batch says it ran on uncommitted changes' 1 "$at_head dirty: a.txt" '!at the end'
run --batch "$tmp/quick.json" --worktree
check '--worktree refuses uncommitted changes' 2 'these tracked files have uncommitted changes: a.txt'
git checkout -q a.txt
breaks edited "[$(break_of edited README.md "$tmp/edits.sh")]"
run --batch "$tmp/edited.json"
check 'a batch says when the tree changed while it ran' 0 "$at_head clean; at the end at $(git rev-parse --short HEAD), tree dirty: b.txt"
git checkout -q b.txt
run --batch "$tmp/isolation.json" --worktree
check 'a batch in a worktree names its commit above the table alone' 1 'in a worktree:' '!breaks run at'
# A break that cannot be applied stops the batch before its first break, unless the batch leaves it out (#369 retro).
breaks moved "[$(break_of V-there README.md false), {\"name\": \"V-moved\", \"file\": \"a.txt\", \"old\": \"a line a.txt does not hold\", \"new\": \"BROKEN\", \"test\": [\"false\"]},
  $(break_of V-no-file gone.txt false)]"
run --batch "$tmp/moved.json"
check 'a break whose old text is not there, or whose file is gone, before any break runs' 2 \
  'no break ran: V-moved: the old text of edit 1 occurs 0 times in a.txt, not once; V-no-file: gone.txt does not exist' '!: breaking '
run --batch "$tmp/moved.json" --only there
check 'a break the batch leaves out does not stop it' 0 '| V-there | RED |'
run --batch "$tmp/paths.json" --worktree
check '--worktree refuses an absolute path and ..' 2 'name its files from the top of the tree' 'P-absolute, P-dotdot'
run --batch "$tmp/isolation.json" --worktree
check '--worktree breaks the worktree, not the tree' 1 "Breaks run at HEAD $(git rev-parse --short HEAD), in a worktree:" \
  '| W-red | RED |' '| W-green | STAYED GREEN |' 'removed the worktree'
check_left_behind '--worktree'

# Each run below starts while a batch is breaking README.md (#367 retro). In the batch's working tree it waits for the
# batch, then breaks a restored file: unheld, it fails on the text the batch has replaced. Beside a batch in a worktree
# of its own it does not wait. The stand-in of the batch ends on the INT.
# held_run <waits|ends> <the batch's options, one word> <expect-red.sh arguments...>
held_run() {
  local holder waiter='' want=$1 options=$2
  shift 2
  rm -f -- "$tmp/ready"
  # shellcheck disable=SC2086 # no option is no argument
  scripts/dev/expect-red.sh --batch "$tmp/slow.json" $options >/dev/null 2>&1 &
  holder=$!
  for _ in {1..300}; do
    [[ -e $tmp/ready ]] && break
    sleep 0.1
  done
  scripts/dev/expect-red.sh "$@" >"$tmp/out" 2>"$tmp/err" &
  waiter=$!
  for _ in {1..300}; do
    if [[ $want == waits ]]; then
      grep -q 'waiting for another run' "$tmp/err" && break
    fi
    kill -0 "$waiter" 2>/dev/null || break
    sleep 0.1
  done
  ended=$(kill -0 "$waiter" 2>/dev/null && echo running || echo ended)
  kill -s INT "$holder" 2>/dev/null || true
  wait "$holder" || true
  status=0
  wait "$waiter" || status=$?
  echo "$ended when the batch stopped" >>"$tmp/err"
}
held_run waits '' --batch "$tmp/quick.json"
check 'a batch waits for one that is breaking its working tree' 1 'waiting for another run to give back this working tree: pid ' \
  'running when the batch stopped' '| quick | STAYED GREEN |'
held_run waits '' README.md 'the old line of README.md' BROKEN -- true
check 'a single break waits for a batch in its working tree' 1 'waiting for another run to give back this working tree: pid ' \
  'running when the batch stopped' 'GREEN: the test command passed'
held_run ends --worktree --batch "$tmp/quick.json"
check 'a batch in a worktree of its own holds no other run' 1 'ended when the batch stopped' '| quick | STAYED GREEN |' '!waiting for another run'
check_left_behind 'runs beside a batch leave nothing behind'

signal_batch INT --batch "$tmp/slow.json"
check 'Ctrl-C in place waits for the break to restore its file' 130 'stopped by SIGINT' '!| Break |' '!after: breaking'
check_left_behind 'Ctrl-C in place'
signal_batch TERM --batch "$tmp/slow.json" --worktree
check 'TERM with --worktree' 143 'stopped by SIGTERM' 'removed the worktree' '!| Break |'
check_left_behind 'TERM with --worktree'
signal_batch HUP --batch "$tmp/slow.json" --worktree
check 'HUP with --worktree' 129 'stopped by SIGHUP' 'removed the worktree' '!| Break |'
check_left_behind 'HUP with --worktree'
with_hooks "$tmp/slow-hooks" signal_batch INT --batch "$tmp/quick.json" --worktree
check 'Ctrl-C during the checkout' 130 'stopped by SIGINT' 'removed the worktree' '!: breaking '
check_left_behind 'Ctrl-C during the checkout'

with_hooks "$tmp/failing-hooks" run --batch "$tmp/quick.json" --worktree
check 'a failed post-checkout hook' 2 'git worktree add' 'post-checkout refused' '!: breaking '
check_left_behind 'a failed post-checkout hook'

run --batch "$tmp/protect.json" --worktree
check 'a removal that fails on a write-protected folder' 2 '| protect | STAYED GREEN |' \
  'and git no longer lists it: remove the folder with podman unshare rm -rf'
chmod -R u+w -- "$cache"
rm -rf -- "${cache:?}"/*
check_left_behind 'a removal that fails on a write-protected folder'
run --batch "$tmp/lock.json" --worktree
check 'a removal that fails on a locked worktree' 2 'cannot remove a locked working tree' \
  'remove it with git worktree remove --force --force'
# The advice ends with the path, which runs here as one word.
advised=$(sed -n 's/.*remove it with git worktree remove --force --force \(.*\)$/\1/p' "$tmp/err")
status=0
[[ -n $advised ]] && git worktree remove --force --force "$advised" 2>"$tmp/err" >"$tmp/out" || status=$?
check 'the advised command removes the locked worktree' 0
check_left_behind 'a removal that fails on a locked worktree'

# --uncovered reads apps/*/src, packages/*/src and the e2e support helpers, and says when the change added no line
# there: in #261 it reported every branch covered for a helper it never read (#261 retro, decision 7279812699).
run --uncovered "$base" "$tmp/quick.json"
check '--uncovered over a change with no line in its scope' 0 'no line was added under' \
  '!every added branch line has a break'
breaks absent '[{"name": "M-absent", "file": "README.md", "old": "a line README.md does not hold", "new": "BROKEN", "test": ["true"]}]'
run --uncovered "$base" "$tmp/absent.json"
check '--uncovered over a break whose old text is not there' 1 'M-absent: the old text of edit 1 occurs 0 times in README.md' \
  '!no line was added under'
# These cases come last: the commit of a helper moves HEAD for any case after them.
mkdir -p apps/web/tests/e2e/support
printf '%s\n' 'export const end = (held: Set<string>, route: string) => {' '  if (held.delete(route)) {' '    return route;' '  }' '};' \
  >apps/web/tests/e2e/support/held.ts
git add apps/web/tests/e2e/support/held.ts
git commit -q -m 'a helper with a branch'
breaks helper "[{\"name\": \"H-skip\", \"file\": \"apps/web/tests/e2e/support/held.ts\", \"old\": \"  if (held.delete(route)) {\", \"new\": \"  {\", \"test\": [\"true\"]}]"
run --uncovered "$base" "$tmp/quick.json"
check '--uncovered lists a branch an e2e support helper adds' 1 'apps/web/tests/e2e/support/held.ts:2: if (held.delete(route)) {'
run --uncovered "$base" "$tmp/helper.json"
check '--uncovered takes a break of the helper as cover' 0 'every added branch line has a break'

# --uncovered lists an order test the change adds that no break names in "red": in #271 none of 79 breaks moved a read
# ahead of its lock, and no branch line marked one (#271 retro, decision 7300383693).
# #271's D2 queued its writes through a helper of its file, inTurn, which calls whileHolding. The helpers are an
# arrow, a generic arrow and a function. A helper that holds nothing stays out, before a helper that holds or last; a
# test that holds nothing stays out, before an order test or last; a value (D1's write) is no helper, though a later
# test calls a write; C9 was there at the base; a deleted test file adds no test.
cat >apps/api/tests/integration/old-order.test.ts <<'TESTS'
describe('order', () => {
  const read = async (text) => {
    return page(text);
  };
  async function twice(first, second) {
    return inTurn(first, second);
  }
  const inTurn = async <R>(first, second) => {
    const held = 1;
    return whileHolding(first, second);
  };
  const label = (text) => {
    return text;
  };
  it('C9: an order test from before', async () => {
    await whileHolding(decide, cancel);
  });
  it('counts the rows', async () => {
    await read(label('rows'));
  });
  it('D1: waits for a decide and then is refused as stale', async () => {
    const write = label('decide');
    await whileHolding(write, cancel);
  });
  it('C1: waits for an update and then is refused', async () => {
    await whileWriting('requested_items', cancel);
  });
  it('D2: waits through the helper', async () => {
    await inTurn(decide, cancel);
  });
  it('D3: waits through two helpers', async () => {
    await twice(decide, cancel);
  });
  it('reads the page', async () => {
    await read(write(label('page')));
  });
});
TESTS
git rm -q apps/api/tests/integration/same.test.ts
git add apps/api/tests/integration/old-order.test.ts
git commit -q -m 'order tests'
run --uncovered "$base" "$tmp/helper.json"
check '--uncovered lists the order tests no break names' 1 \
  'apps/api/tests/integration/old-order.test.ts:21: an order test no break names in "red": D1: waits for a decide' \
  'apps/api/tests/integration/old-order.test.ts:25: an order test no break names in "red": C1: waits for an update' \
  'apps/api/tests/integration/old-order.test.ts:28: an order test no break names in "red": D2: waits through the helper' \
  'apps/api/tests/integration/old-order.test.ts:31: an order test no break names in "red": D3: waits through two helpers' \
  '!C9: an order test' '!counts the rows' '!reads the page'

# A break that drops the lock, or the check under it, turns an order test red and leaves the order unproved: in #396
# every order test was named by such a break alone, and only the Standards review found it (#396 retro, decision
# 8186613843). A break that moves a read ahead keeps every lock and reads somewhere else.
mkdir -p apps/api/src
cat >apps/api/src/locked.ts <<'TS'
export const decide = async (client: any) => {
  const row = await client.query('SELECT state FROM rows FOR UPDATE');
  const figures = await figuresOf(client);
  return row.state === figures.state;
};
TS
git add apps/api/src/locked.ts
git commit -q -m 'a read under a lock'
skipped="{\"name\": \"H-skip\", \"file\": \"apps/web/tests/e2e/support/held.ts\", \"old\": \"  if (held.delete(route)) {\", \"new\": \"  {\", \"test\": [\"true\"]}"
moved="{\"name\": \"O-moved\", \"file\": \"apps/api/src/locked.ts\", \"old\": \"  const row = await client.query('SELECT state FROM rows FOR UPDATE');\\n  const figures = await figuresOf(client);\\n\", \"new\": \"  const figures = await figuresOf(client);\\n  const row = await client.query('SELECT state FROM rows FOR UPDATE');\\n\", \"test\": [\"true\"], \"red\": [\"D1:\", \"C1:\", \"D2:\", \"D3:\"]}"
breaks dropped "[$skipped,
  {\"name\": \"O-dropped\", \"file\": \"apps/api/src/locked.ts\", \"old\": \"await client.query('SELECT state FROM rows FOR UPDATE');\", \"new\": \"await client.query('SELECT state FROM rows');\", \"test\": [\"true\"], \"red\": [\"D1:\", \"C1:\"]},
  {\"name\": \"O-unchecked\", \"file\": \"apps/api/src/locked.ts\", \"old\": \"  return row.state === figures.state;\", \"new\": \"  return true;\", \"test\": [\"true\"], \"red\": [\"D2:\", \"D3:\"]}]"
run --uncovered "$base" "$tmp/dropped.json"
check '--uncovered lists an order test whose breaks only drop a lock or a check' 1 \
  'apps/api/tests/integration/old-order.test.ts:21: an order test no break moves a read ahead for: D1: waits for a decide' \
  'apps/api/tests/integration/old-order.test.ts:25: an order test no break moves a read ahead for: C1: waits for an update' \
  'apps/api/tests/integration/old-order.test.ts:28: an order test no break moves a read ahead for: D2: waits through the helper' \
  'apps/api/tests/integration/old-order.test.ts:31: an order test no break moves a read ahead for: D3: waits through two helpers' \
  '!C9: an order test' '!no break names in "red"'
breaks order "[$skipped, $moved]"
run --uncovered "$base" "$tmp/order.json"
check '--uncovered takes a break that moves a read ahead, naming each order test in "red", as cover' 0 '4 added order test(s) named in "red"'

# --uncovered lists a JSX line under apps/web/src that renders on a condition until a break renders it always: in #308,
# W1-W3 dropped each operand of the form's จ่ายแล้ว line and none rendered it on every form, so no journey looked for
# it where nothing was issued, and only the Standards review found it (#308 retro, decision 7438534828). An && that
# renders nothing, a helper of the page's or a line of the API shaped like one, needs only its break; a break's old text
# may be part of the line.
mkdir -p apps/web/src apps/api/src
cat >apps/web/src/Issued.tsx <<'TSX'
export const Issued = ({ state }: { state: string }) => (
  <div>
    {(state === 'PARTLY_ISSUED' || state === 'ISSUE_COMPLETE') && (
      <p>issued</p>
    )}
    {state === 'PENDING' && <p>pending</p>}
  </div>
);
export const both = (a: boolean, b: boolean) => a && (b || a);
TSX
printf '%s\n' 'export const rules = (a: boolean, b: boolean) => [' "  { field: 'reason', required: a && (b || !a) }," '];' >apps/api/src/rules.ts
git add apps/web/src/Issued.tsx apps/api/src/rules.ts
git commit -q -m 'a conditional render'
covered="$skipped,
  $moved,
  {\"name\": \"B-drop\", \"file\": \"apps/web/src/Issued.tsx\", \"old\": \"(a: boolean, b: boolean) => a && (b || a);\", \"new\": \"(a: boolean, b: boolean) => a;\", \"test\": [\"true\"]},
  {\"name\": \"Q-drop\", \"file\": \"apps/api/src/rules.ts\", \"old\": \"required: a && (b || !a)\", \"new\": \"required: a\", \"test\": [\"true\"]},
  {\"name\": \"R-drop\", \"file\": \"apps/web/src/Issued.tsx\", \"old\": \"{(state === 'PARTLY_ISSUED' || state === 'ISSUE_COMPLETE') && (\", \"new\": \"{state === 'ISSUE_COMPLETE' && (\", \"test\": [\"true\"]},
  {\"name\": \"P-drop\", \"file\": \"apps/web/src/Issued.tsx\", \"old\": \"{state === 'PENDING' && <p>pending</p>}\", \"new\": \"{shown === true && <p>pending</p>}\", \"test\": [\"true\"]}"
breaks narrowed "[$covered]"
run --uncovered "$base" "$tmp/narrowed.json"
check '--uncovered lists a conditional render no break renders always' 1 \
  "apps/web/src/Issued.tsx:3: a conditional render no break renders always ({true && …}): {(state === 'PARTLY_ISSUED'" \
  "apps/web/src/Issued.tsx:6: a conditional render no break renders always ({true && …}): {state === 'PENDING' && <p>pending</p>}" \
  '!Issued.tsx:9' '!rules.ts' '!held.ts'
breaks always "[$covered,
  {\"name\": \"R-always\", \"file\": \"apps/web/src/Issued.tsx\", \"old\": \"{(state === 'PARTLY_ISSUED' || state === 'ISSUE_COMPLETE') && (\", \"new\": \"{true && (\", \"test\": [\"true\"]},
  {\"name\": \"P-always\", \"file\": \"apps/web/src/Issued.tsx\", \"old\": \"{state === 'PENDING' &&\", \"new\": \"{true &&\", \"test\": [\"true\"]}]"
run --uncovered "$base" "$tmp/always.json"
check '--uncovered takes a break that renders each conditional render always as cover' 0 'every added branch line has a break'

# --uncovered lists a line under apps/*/src that builds a path from a computed index until a break puts [0] there: in
# #312 a field built from facts.lines.indexOf(line) stayed green under C-left-field, the test having moved line 0 (#312
# retro, decision 7506835146). A break of the line that leaves its index is no cover; a comment and an e2e support
# helper are left out.
cat >apps/api/src/moved.ts <<'TS'
export const fieldOf = (lines: string[], line: string) => `lines[${lines.indexOf(line)}].stock_material_id`;
// a field is `lines[${index}]`
TS
printf '%s\n' 'export const at = (i: number) => `rows[${i}]`;' >apps/web/tests/e2e/support/rows.ts
git add apps/api/src/moved.ts apps/web/tests/e2e/support/rows.ts
git commit -q -m 'a path from a computed index'
indexed="$covered,
  {\"name\": \"R-always\", \"file\": \"apps/web/src/Issued.tsx\", \"old\": \"{(state === 'PARTLY_ISSUED' || state === 'ISSUE_COMPLETE') && (\", \"new\": \"{true && (\", \"test\": [\"true\"]},
  {\"name\": \"P-always\", \"file\": \"apps/web/src/Issued.tsx\", \"old\": \"{state === 'PENDING' &&\", \"new\": \"{true &&\", \"test\": [\"true\"]}"
breaks renamed "[$indexed,
  {\"name\": \"F-name\", \"file\": \"apps/api/src/moved.ts\", \"old\": \"].stock_material_id\`;\", \"new\": \"].unit_id\`;\", \"test\": [\"true\"]}]"
run --uncovered "$base" "$tmp/renamed.json"
check '--uncovered lists a path from a computed index no break puts [0] in' 1 \
  'apps/api/src/moved.ts:1: a path from a computed index no break puts [0] in: export const fieldOf' \
  '!moved.ts:2' '!rows.ts'
breaks zeroed "[$indexed,
  {\"name\": \"F-first\", \"file\": \"apps/api/src/moved.ts\", \"old\": \"\`lines[\${lines.indexOf(line)}].stock_material_id\`\", \"new\": \"\`lines[0].stock_material_id\`\", \"test\": [\"true\"]}]"
run --uncovered "$base" "$tmp/zeroed.json"
check '--uncovered takes a break that puts [0] in the path as cover' 0 'every added branch line has a break'

# --uncovered lists a line under apps/api/src that names a capability until a break widens it, letting another
# capability in too: in #333 { mayViewReturns: viewer.mayViewPlan } had no break, the Supply Officer holding both
# capabilities, and only the Standards review found it (#333 retro, decision 7552541275). A break that swaps the
# capability is no cover: in #396 one went red because a reader lost the page, and no test denied the capability to an
# actor who held the other (#396 retro, decision 8186613843). A branch line is listed once, as a branch; a comment and a
# line of the web app are left out.
cat >apps/api/src/gate.ts <<'TS'
export const routes = (fastify: any) => fastify.get('/x', { preHandler: [requireCapability('a:read')] }, handler);
export const partOf = (viewer: { mayViewPlan: boolean }) => ({ mayViewReturns: viewer.mayViewPlan });
// a route's gate is requireCapability(<capability>)
export const shown = (viewer: { mayIssue: boolean }, issued: boolean) => viewer.mayIssue && issued;
TS
printf '%s\n' 'export const open = (viewer: { mayIssue: boolean }) => viewer.mayIssue;' >apps/web/src/gate.ts
git add apps/api/src/gate.ts apps/web/src/gate.ts
git commit -q -m 'capabilities'
zeroed="$indexed,
  {\"name\": \"F-first\", \"file\": \"apps/api/src/moved.ts\", \"old\": \"\`lines[\${lines.indexOf(line)}].stock_material_id\`\", \"new\": \"\`lines[0].stock_material_id\`\", \"test\": [\"true\"]}"
breaks ungated "[$zeroed]"
run --uncovered "$base" "$tmp/ungated.json"
check '--uncovered lists a capability no break widens' 1 \
  "apps/api/src/gate.ts:1: a capability no break widens: export const routes" \
  'apps/api/src/gate.ts:2: a capability no break widens: export const partOf' \
  'apps/api/src/gate.ts:4: export const shown' '!gate.ts:4: a capability' '!gate.ts:3' '!apps/web/src/gate.ts'
shown="{\"name\": \"G-shown\", \"file\": \"apps/api/src/gate.ts\", \"old\": \"viewer.mayIssue && issued;\", \"new\": \"issued;\", \"test\": [\"true\"]}"
breaks swapped "[$zeroed, $shown,
  {\"name\": \"G-route\", \"file\": \"apps/api/src/gate.ts\", \"old\": \"requireCapability('a:read')\", \"new\": \"requireCapability('b:read')\", \"test\": [\"true\"]},
  {\"name\": \"G-part\", \"file\": \"apps/api/src/gate.ts\", \"old\": \"{ mayViewReturns: viewer.mayViewPlan }\", \"new\": \"{ mayViewReturns: viewer.mayIssue }\", \"test\": [\"true\"]}]"
run --uncovered "$base" "$tmp/swapped.json"
check '--uncovered lists a capability whose break only swaps it' 1 \
  "apps/api/src/gate.ts:1: a capability no break widens: export const routes" \
  'apps/api/src/gate.ts:2: a capability no break widens: export const partOf' '!gate.ts:4'
gates="$zeroed, $shown,
  {\"name\": \"G-route\", \"file\": \"apps/api/src/gate.ts\", \"old\": \"requireCapability('a:read')\", \"new\": \"requireAnyCapability(['a:read', 'b:read'])\", \"test\": [\"true\"]},
  {\"name\": \"G-part\", \"file\": \"apps/api/src/gate.ts\", \"old\": \"{ mayViewReturns: viewer.mayViewPlan }\", \"new\": \"{ mayViewReturns: viewer.mayViewPlan || viewer.mayIssue }\", \"test\": [\"true\"]}"
breaks gated "[$gates]"
run --uncovered "$base" "$tmp/gated.json"
check '--uncovered takes a break that widens the capability as cover' 0 'every added branch line has a break'

# --uncovered lists a line under apps/*/src that sorts, an SQL ORDER BY or Kysely's orderBy, until a break covers it,
# one that reverses the order: in #338 `ORDER BY r.return_number` ("lowest Return Number first") had no break, and only
# the Spec review found it (#338 retro, decision 7898938880). A comment is left out.
cat >apps/api/src/sorted.ts <<'TS'
export const held = `SELECT r.id FROM material_returns r
     ORDER BY r.return_number`;
export const named = (db: any) => db.selectFrom('units').orderBy('name');
// rows come back ORDER BY their number
TS
git add apps/api/src/sorted.ts
git commit -q -m 'orders'
breaks unsorted "[$gates]"
run --uncovered "$base" "$tmp/unsorted.json"
check '--uncovered lists an order no break reverses' 1 \
  'apps/api/src/sorted.ts:2: an order no break reverses: ORDER BY r.return_number`;' \
  "apps/api/src/sorted.ts:3: an order no break reverses: export const named" '!sorted.ts:4'
breaks sorted "[$gates,
  {\"name\": \"O-held\", \"file\": \"apps/api/src/sorted.ts\", \"old\": \"ORDER BY r.return_number\`\", \"new\": \"ORDER BY r.return_number DESC\`\", \"test\": [\"true\"]},
  {\"name\": \"O-named\", \"file\": \"apps/api/src/sorted.ts\", \"old\": \".orderBy('name');\", \"new\": \".orderBy('name', 'desc');\", \"test\": [\"true\"]}]"
run --uncovered "$base" "$tmp/sorted.json"
check '--uncovered takes a break that reverses the order as cover' 0 'every added branch line has a break'

# --uncovered lists a line under apps/api/src/routes that caps a shape, zod's .max( or .min(, until a break covers it:
# in #340 the cap of a void's line_ids had no break, and its test stayed green without the cap (#340 retro, decision
# 7973144256). A comment is left out, and so is a cap outside the routes.
mkdir -p apps/api/src/routes
cat >apps/api/src/routes/capped.routes.ts <<'TS'
export const lines = z.array(Line).min(1).max(MAX_LINES);
export const ids = z.array(z.string()).max(MAX_LINES).optional();
// a list holds .max(200) lines
TS
echo 'export const least = Math.max(1, 2);' >apps/api/src/capped.ts
git add apps/api/src/routes/capped.routes.ts apps/api/src/capped.ts
git commit -q -m 'caps'
sorted_breaks=$(python3 -I -c 'import json, sys; print(json.dumps(json.load(open(sys.argv[1])))[1:-1])' "$tmp/sorted.json")
breaks uncapped "[$sorted_breaks]"
run --uncovered "$base" "$tmp/uncapped.json"
check '--uncovered lists a cap no break moves' 1 \
  'apps/api/src/routes/capped.routes.ts:1: a cap no break moves: export const lines' \
  'apps/api/src/routes/capped.routes.ts:2: a cap no break moves: export const ids' '!capped.routes.ts:3' '!capped.ts'
breaks capped "[$sorted_breaks,
  {\"name\": \"P-lines\", \"file\": \"apps/api/src/routes/capped.routes.ts\", \"old\": \".min(1).max(MAX_LINES);\", \"new\": \".min(1).max(MAX_LINES + 1);\", \"test\": [\"true\"]},
  {\"name\": \"P-ids\", \"file\": \"apps/api/src/routes/capped.routes.ts\", \"old\": \".max(MAX_LINES).optional();\", \"new\": \".optional();\", \"test\": [\"true\"]}]"
run --uncovered "$base" "$tmp/capped.json"
check '--uncovered takes a break that moves the cap as cover' 0 'every added branch line has a break'

# --uncovered lists apart a line of a block that moved unchanged, into another indentation or file: in #368 seven breaks
# went to such lines (#368 retro, decision 8051711416). A line that changed as it moved still needs its break.
mkdir -p apps/web/src
cat >apps/web/src/body.ts <<'TS'
export const save = () => {
  send({
    received_date: receivedDate === '' ? null : receivedDate,
    source_party_id: sourcePartyId === '' ? null : sourcePartyId,
    unit_price: unitPrice === '' ? null : unitPrice,
  });
};
TS
git add apps/web/src/body.ts
git commit -q -m 'a body in place'
unmoved=$(git rev-parse HEAD)
cat >apps/web/src/draft.ts <<'TS'
export const draft = () => ({
  received_date: receivedDate === '' ? null : receivedDate,
  source_party_id: sourcePartyId === '' ? null : sourcePartyId,
  unit_price: unitPrice === '' ? '0' : unitPrice,
});
TS
printf '%s\n' 'export const save = () => {' '  send(draft());' '};' >apps/web/src/body.ts
git add apps/web/src/draft.ts
git commit -q -am 'the body moved into a function'
run --uncovered "$unmoved" "$tmp/capped.json"
check '--uncovered lists moved lines apart from one that changed as it moved' 1 \
  '2 line(s) moved unchanged' $'\n  apps/web/src/draft.ts:2: received_date' $'\n  apps/web/src/draft.ts:3: source_party_id' \
  $'\napps/web/src/draft.ts:4: unit_price'
breaks moved "[$sorted_breaks,
  {\"name\": \"V-price\", \"file\": \"apps/web/src/draft.ts\", \"old\": \"unit_price: unitPrice === ''\", \"new\": \"unit_price: false\", \"test\": [\"true\"]}]"
run --uncovered "$unmoved" "$tmp/moved.json"
check '--uncovered asks no break of a moved line' 0 '2 line(s) moved unchanged' 'every added branch line has a break or moved unchanged'

# --uncovered lists a JSX line under apps/web/src that shows a fact until a break covers it: in #395 no break changed the
# Expected Quantity or the Counted At of a history row, and only the Standards review found it (#395 retro, decision
# 8177530695). An attribute, a template, a comment, a constant, a branch line and a file that is no .tsx are left out.
shown=$(git rev-parse HEAD)
cat >apps/web/src/Row.tsx <<'TSX'
export const Row = ({ count }: { count: Count }) => (
  <li key={count.id} data-testid={`row-${count.id}`}>
    {EXPECTED_QUANTITY_LABEL}: {count.expected_quantity}
    <time dateTime={count.counted_at}>{thaiDateTime(count.counted_at)}</time>
    {STATE_LABELS[count.state]}
    {count.note ?? '-'}
    {NOTE_LABEL}
    {/* {count.note} */}
  </li>
);
TSX
printf '%s\n' '// {count.note}' 'export const text = "{count.note}";' >apps/web/src/row.ts
git add apps/web/src/Row.tsx apps/web/src/row.ts
git commit -q -m 'shown facts'
run --uncovered "$shown" "$tmp/capped.json"
check '--uncovered lists a shown fact no break changes' 1 \
  'apps/web/src/Row.tsx:3: a shown fact no break changes: {EXPECTED_QUANTITY_LABEL}: {count.expected_quantity}' \
  'apps/web/src/Row.tsx:4: a shown fact no break changes: <time' 'apps/web/src/Row.tsx:5: a shown fact no break changes: {STATE_LABELS' \
  "apps/web/src/Row.tsx:6: {count.note ?? '-'}" '!Row.tsx:6: a shown' '!Row.tsx:2' '!Row.tsx:7' '!Row.tsx:8' '!row.ts'
breaks facts "[$sorted_breaks,
  {\"name\": \"S-expected\", \"file\": \"apps/web/src/Row.tsx\", \"old\": \"{count.expected_quantity}\", \"new\": \"{count.base_quantity}\", \"test\": [\"true\"]},
  {\"name\": \"S-counted\", \"file\": \"apps/web/src/Row.tsx\", \"old\": \"{thaiDateTime(count.counted_at)}\", \"new\": \"\", \"test\": [\"true\"]},
  {\"name\": \"S-state\", \"file\": \"apps/web/src/Row.tsx\", \"old\": \"{STATE_LABELS[count.state]}\", \"new\": \"\", \"test\": [\"true\"]},
  {\"name\": \"S-note\", \"file\": \"apps/web/src/Row.tsx\", \"old\": \"{count.note ?? '-'}\", \"new\": \"{count.note}\", \"test\": [\"true\"]}]"
run --uncovered "$shown" "$tmp/facts.json"
check '--uncovered takes a break of the shown fact as cover' 0 'every added branch line has a break'

((failures == 0)) || { note "$failures case(s) failed"; exit 1; }
note passed
