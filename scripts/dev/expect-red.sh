#!/usr/bin/env bash
# Breaks code on purpose and checks that a test goes red, then puts the code back. CLAUDE.md: a test
# first seen green is not done until breaking the code it covers turns it red.
#
#   scripts/dev/expect-red.sh <file> <old text> <new text> -- <test command...>
#
# for example:
#   scripts/dev/expect-red.sh apps/api/src/routes/loan.routes.ts "'must not be blank'" "'blank'" \
#     -- scripts/ci/integration.sh tests/integration/loan-list.test.ts -t "refuse a value"
#
# A condition joined by && or || takes a break per operand: drop each one in turn, since a break of the whole
# condition leaves an operand no test needs (F008-T6, #182).
#
# A void that cascades is filtered twice: a Loan void marks each LoanItem voided, and a Repair Record void
# its Outcome. A break that removes one of the two filters stays green, so remove both (F007-T6, #160).
#
# Check that the red names the test you broke the code for. Run a file whose tests share state, such as
# a Seam C migration file, whole: a -t filter skips the test that sets the state up, and the rest go red
# for that alone.
#
# <old text> must occur exactly once in <file> and is replaced as literal text, not a pattern. The file
# is restored however the run ends, Ctrl-C included. Exits 0 when the test command fails (red) and 1
# when it passes (the test did not notice the break); 2 for a usage error, or when the test command ran
# no test. The scripts in scripts/ci exit 4 for that: a -t or -g that names no test would otherwise pass
# in vitest, skipping every test, and fail in Playwright, which reads as red (#234 retro, break M1).
#
# A break that takes several edits, such as moving a read ahead of a lock and using its result later,
# gives one <file> <old text> <new text> triple per edit before the --. They apply in order, each to the
# file as the earlier ones left it, and every file named is restored.
#
#   scripts/dev/expect-red.sh --batch <breaks.json> [--only <regex>] [--part <k>/<n>] [--changed-since <sha>] [--worktree]
#
# runs several breaks in turn, each as above, and ends with a table of RED or STAYED GREEN and the first
# failing test. <breaks.json> is an array of {"name", "file", "old", "new", "test": [command, args...]},
# or of {"name", "edits": [{"file", "old", "new"}, ...], "test"} for a break of several edits; write a
# line break inside old or new as \n. Exits 0 when every break is red, 1 when one stayed green or was
# RED ELSEWHERE, RED EARLIER, RED BY 500 or RED BEYOND -g, 2 when one could not be applied or ran no test, and 3 when
# those that ran were red and the time limit left some to run. A test run that failed and printed no test result is an
# ERROR too, and its output is kept beside <breaks.json> as <breaks.json>.<name>.out (#384 retro).
# Ctrl-C, or a TERM or HUP, passes on to the running break and waits for it to restore its files and its test run to clean up, then ends the
# batch with no table and exit 128 + the signal: 130, 143 or 129. subprocess.run killed the break 0.25 s
# after a Ctrl-C, before its restore, and left the break in the tree (#247, decision 7266727909).
#
# --changed-since <sha> keeps the breaks that the change since <sha> touched, judged by git diff <sha>...HEAD,
# so commit a review's fixes before running their breaks again. A break is kept when its file, a file in
# its edits, or a test file its test command names changed. The command's arguments name files as its
# script reads them: scripts/ci/integration.sh and unit.sh from apps/api, e2e.sh from apps/web, any other
# command from the top of the tree. The values of -t and -g, and any directory or part of a name, which
# vitest and Playwright read as filters, name no file. A break whose test names no file runs a whole suite,
# and is always kept. The selection comes before --only and --part, and the run says how many breaks it
# kept and skipped, and names those skipped. An unknown <sha> exits 2, and so does a selection that keeps
# no break, as with the other options: a batch that ran no break is no evidence (#247, decision 7266114060).
# It also keeps a break whose definition changed since a batch last ran it: each batch records, beside
# <breaks.json> as <breaks.json>.runs, a fingerprint of each break it ran, by name, and a break whose text
# differs from its fingerprint is kept whatever its files. In #333 the "says" of seven route breaks was
# corrected with no file changed, and the next batch skipped them (#333 retro, decision 7552541275).
#
# --only keeps the breaks whose name the regular expression matches, and --part k/n then runs the k-th of
# n runs of consecutive breaks. A run started in a
# working tree that another run is breaking waits for it to end, and says so (hold_tree, #367 retro).
#
# A batch ends itself within 9 minutes of its start, that wait included: before a break that would end later, were it as
# long as the longest so far, it prints its table and the command that runs the rest. So run a batch as a foreground call
# with a timeout of 10 minutes, then the command it prints, until it prints none. Past 10 minutes Claude Code moves the
# call to the background, where its low-memory reaper stopped a batch of 220 breaks at break 173 (#237 retro); in #368
# eight parts cut by hand ran over (#368 retro, decision 8051711416). EXPECT_RED_MINUTES sets another limit, 0 none.
#
# A batch prepares the runner of each script in scripts/ci once: CI_BATCH tells the runs after the first that its images
# are built and its lockfile installed (common.sh, already_prepared). A break of a file which that preparation reads, or
# of scripts/ci itself, runs without it, and the next break prepares anew (#393 retro, decision 8143738308).
#
# --worktree runs the batch in a detached worktree of HEAD under ~/.cache/s2-assets-expect-red, so the
# working tree stays free for edits and readers while it runs: in #235 a batch of 82 breaks held the tree
# for 40 minutes. It refuses to start (exit 2) while a tracked file has uncommitted changes, and names
# them, so that the result is evidence for the HEAD it names. The worktree's own copy of this script
# applies each break there and runs its test there, and the scripts in scripts/ci install the frozen
# lockfile in it, as in a fresh clone. A break's files are named from the top of the tree: one named as an
# absolute path or with .. is refused before any break runs. The worktree is removed however the batch
# ends, and when it cannot be, the batch exits 2 and says how to remove it. A kill -9 leaves it, and its
# path is in the batch's first notes. Test runs still take turns through the job lock in
# scripts/ci/common.sh, so a test run started meanwhile waits for the running break.
#
# A break that must turn several tests red, such as a read moved ahead of a lock that three order tests
# cover, lists them in "red": [<part of each test's name>, ...]. The break is red only when every one of
# them fails, and the table names each that passed as STAYED GREEN: the table shows one failing test,
# so the others went unseen and were rerun one by one with -t (F009-T3 retro, #205). A run in which
# tests failed but none it names is RED ELSEWHERE: another test failed in its place, such as a flake.
# Run it again, or name the test that covers the line. A web break whose named journeys did not run, after
# an earlier journey of its serial spec failed, is RED EARLIER: name that earlier journey (#335 retro). When that
# earlier journey is of the ticket the break names (the same "F013-T8" before the last number), the break is RED and
# its row names the journey that failed: in #340, 13 breaks ran again only to name another journey of T8 (#340 retro,
# decision 7973144256).
#
# A web break names its journey in "red", as "Journey F010-T7.2:", and --uncovered and --batch refuse one
# that names none: a serial spec stops at its first failure, so a flake before the break's journey read
# as RED. In F010-T7 (#238 retro) "OBF factor no unit" was RED at T2.1, then went red at T7.2 when run again.
#
# A test that runs its rounds in turn stops at its first failing round, so a break aimed at a later round names that
# round in "says": the text of the Error: line the round prints when it fails. The break is RED only when an Error:
# line holds it, and RED ELSEWHERE when the test failed at another round. Give each round's expect its round as the
# message, as expect(alert, stage), which Playwright prints as "Error: <stage>". In #287 Journey T7.18 ran three
# stages, and two breaks that turned its first stage red showed nothing of the other two. The table's last column
# is each failed break's first Error: line, so the round is read there rather than in the kept results, of which
# e2e.sh keeps three (#287 retro).
#
# A break whose first Error: line received a 500 ("expected 500 to be 200") is RED BY 500: the route failed, not the
# rule its test checks. In #275 a break that dropped "AND i.id <> ${exceptItem}" left the query's $3 unused, and the
# query failed for that alone. Keep the parameters a break of a query leaves, or name the 500 in "says" when the break aims at one.
# A break that drops a route's refusal of a service error (its instanceof check) answers through the app's error
# handler, which sends the error's own status in its own shape, as { error: { code: 'CONFLICT', … } }, not a 500: aim
# its "says" at that. In #333 eleven such breaks named a 500 and read RED ELSEWHERE (#333 retro, decision 7552541275).
#
# A web break that stays green under its -g runs once more over its whole spec, with no -g: a red there is RED BEYOND
# -g, naming the journey that failed, so widen the -g to it and name it in "red". In #333 a break of the return form's
# refetch ran -g F013-T1\.1 while the journey step that covers it was in T1.3, and stayed green in two batches
# (#333 retro, decision 7552541275).
#
# A break is RED when one run of its test fails, so the table's Runs column shows how many of the test runs that
# Playwright's or Vitest's summary counts failed, as "3 of 10 failed": a break of a race run with --repeat-each 10 that
# goes red once in ten still leaves its test passing wrongly. With a -g that selects the broken journey alone, these are
# its rounds. A -g that also selects the journeys before it adds their runs to the total, and the failed number is still
# the rounds that failed while those journeys passed. In #293 each break's count was read from logs teed by hand (#293
# retro, decisions 7397505937 and 7398043501).
#
# e2e.sh alone waits up to 10 minutes for a quiet host, all that a foreground call has. A batch has it wait 2 unless
# E2E_QUIET_MINUTES (e2e.sh) is set: in #395 the first web batch waited the 10 out and ran one break (#395 retro,
# decision 8177530695). A run that then starts at a load of 6 or more says so in its Runs column, as "1 of 1
# failed, host load 12.40". The load alone can fail a journey, so that RED counts beside a pass of the same journey
# with nothing broken, run the same way (#341 retro, decision 8012877045). Once one break of a batch has waited its
# minutes out, those after it start at once: in #369 six web breaks each waited 2 minutes and then started on the busy
# host all the same, 12 of 20 minutes (#369 retro, decision 8083604027).
#
# A batch refuses to start (exit 2) when an old text of a break it would run does not occur exactly once, and its last
# line under the table names the commit it ran at and whether the tree was clean: only a clean one is evidence for that
# commit (#369 retro, decision 8083604027).
#
# A web break may skip the journeys after the one it breaks: Playwright takes the rest of e2e.sh's
# arguments, as in "test": ["scripts/ci/e2e.sh", "tests/e2e/<spec>", "-g", "<pattern>"]. Each spec is a
# test.describe.serial whose later journeys build on what earlier ones left, so the pattern also matches
# every journey before the broken one: alone, Journey F009-T2.1 fails for want of T1.1's "กระดาษ A4"
# (F009-T2 retro, #204).
#
#   scripts/dev/expect-red.sh --uncovered <base> <breaks.json>
#
# lists each line the change adds under apps/*/src, packages/*/src or apps/*/tests/e2e/support since <base> (the
# working tree's tracked files included) that holds a branch (if, throw, &&, ||, ??, or a ? : choice), when no break in
# <breaks.json> edits it: a break covers a line when a line of its old text, at least 8 characters, is
# part of it, or it is part of that line; a throw right under a covered if goes with it. Run it before --batch, and give each line it lists a break or
# a reason it has none. Code no test can turn red, a branch or not, is deleted only when neither the spec nor a
# Product Owner decision names what it does; otherwise write the test that turns it red (#210 retro). In #212,
# 85458cf deleted the key's trim, which decision 7253261853 implied ("the secret the plugin already signs cookies
# with"), and only the Spec review found it. A branch for a value its input's type admits (null, an optional field, a
# find that finds nothing) is reachable until a test shows otherwise: build that state through the API in the test
# that covers the line, and delete the branch only when that state passes without it or the type itself rules the
# value out (#307 retro). In #307, 578f4ef dropped inRequestUnit's unknown-factor branch and the row note's empty-text
# guard as unreachable, and a planned row whose compatibility had ended, its Request Unit Inactive, crashed the issue
# form. A page's line has a reason only when no journey can reach it: a Seam A test covers the
# API, not what the page does itself, such as sending a filter or removing a Draft from its page (#234 retro). It lists
# each test added under apps/api/tests/integration that calls whileHolding( or whileWriting(, itself or through a helper
# of its file, an order test, when no
# break names it in "red": a break that moves a read ahead of its lock turns it red, and no branch line marks that read
# (#271 retro). It lists such a test too when each break that names it only drops a lock or a check: the break that proves
# the order keeps every lock it touches and awaits the read ahead of it, by a swap of the two lines or a second read. A
# test of the order two writes lock in, which no read moved ahead turns red, stays listed: give the reason in the review
# map. In #396 every order test had been red by a dropped lock or check alone (#396 retro, decision 8186613843). It lists
# each line added under apps/*/src or packages/*/src that sorts (an SQL `ORDER BY` or Kysely's
# `.orderBy(`) when no break covers it: a stated order ("lowest Return Number first") goes red only under a break that
# reverses it, and no branch line marks it. In #338 `ORDER BY r.return_number` had no break, and only the Spec review
# found it (#338 retro, decision 7898938880). It lists each line added under apps/api/src/routes that caps a shape
# (zod's `.max(` or `.min(`) when no break covers it: a cap goes red only under a break that moves or removes it. In
# #340 the cap of a void's `line_ids` had no break, and its test stayed green without it, as the rule under the lock
# answered the same status (#340 retro, decision 7973144256). It also lists each break whose old text, its edits applied in order, does not occur
# exactly once, which --batch would answer with ERROR. A JSX line added under apps/web/src that renders on a
# condition (`{<condition> && (` or `{<condition> && <`) also needs a break whose new text opens `{true &&`, which
# renders it always, besides the breaks that drop each operand: it then goes red only in a journey that looks for it
# absent, in a state where it would be there. In #308, W1-W3 dropped the operands of the form's จ่ายแล้ว line, none
# rendered it on every form, and only the Standards review found that no journey looked for it where nothing was
# issued (#308 retro, decision 7438534828). A line added under apps/*/src that builds a path from a computed index
# (`[${` in a template) also needs a break whose new text puts `[0]` there: it goes red only in a test whose line is
# not the first. In #312, a refusal's field built from facts.lines.indexOf(line) stayed green under C-left-field, the
# test having moved line 0, until review fixes added a test that moved the second (#312 retro, decision 7506835146).
# A line added under apps/api/src that names a capability (requireCapability(, requireAnyCapability(, hasCapability(
# or viewer.may…) also needs a break, one that lets another capability in too, as requireAnyCapability(['material:view',
# 'stocktake:manage']) does: it goes red only in a test that denies the one to an actor who holds the other, an isolating
# test. In #333 { mayViewReturns: viewer.mayViewPlan } had none, the Supply Officer holding both capabilities, and only
# the Standards review found it (#333 retro, decision 7552541275). A break that swaps the capability also goes red when
# an allowed actor loses the page: in #396 one did, with no isolating test there (#396 retro, decision 8186613843).
# A JSX line added under apps/web/src that shows a fact (`{count.expected_quantity}`, `{thaiDateTime(count.counted_at)}`
# or `{LABELS[round.state]}` as text) also needs a break, one that shows another fact or none: no branch line marks it.
# One break covers its line, so a line with two facts takes a break for each. In #395 the history of a Stocktake Item
# showed its Expected Quantity and its Counted At with no break, a journey skipped both with `.*`, and only the
# Standards review found it (#395 retro, decision 8177530695).
# A line of a block that moved unchanged, its indentation aside (git diff --color-moved=blocks), is listed apart and needs
# no break: give it one when it decides something else where it is now, such as a guard moved ahead of another. In #368
# seven breaks, 19 minutes, went to lines that a new function had only taken in (#368 retro, decision 8051711416).
# Exits 0 when every such line is covered or moved and every old text
# occurs once, and 1 otherwise. In F009-T2 (#204) a plan
# of 83 breaks missed the Brand, the Model, a blank search and the loading line of a picker, and only
# review found them. A change that adds no line there is told so, not that every branch line has a break: in #261
# the e2e support helper lay outside the scope, and the run read as covered (#261 retro, decision 7279812699).
set -euo pipefail
cd "$(dirname "$0")/../.."

note() { echo "${0##*/}: $*" >&2; }

# hold_tree: waits until no other run breaks files in this working tree, then holds it until this run ends. A batch
# holds it for the breaks it runs, each of which finds the lock's path in EXPECT_RED_HOLDS. A batch with --worktree
# breaks nothing here, so it takes no lock. In #367 a batch went on in the background past its foreground call's 10
# minutes, the next started, and each restored files over the other's: two breaks read STAYED GREEN that were RED alone
# (#367 retro, decision 8028261936).
hold_tree() {
  local lock holder
  lock=$(git rev-parse --absolute-git-dir)/expect-red.lock
  [[ ${EXPECT_RED_HOLDS-} != "$lock" ]] || return 0
  # Opened read-write, not with >, so that a run that waits does not empty the line naming the holder.
  exec 8<>"$lock"
  if ! flock --nonblock 8; then
    holder=$(head -n 1 "$lock") || true
    note "waiting for another run to give back this working tree: ${holder:-one that has not named itself yet}"
    flock 8
  fi
  printf 'pid %s, since %s UTC\n' "$$" "$(LC_ALL=C date -u +%H:%M:%S)" >"$lock"
  export EXPECT_RED_HOLDS=$lock
}

# journey_problems <breaks.json>: prints one line for each web break whose "red" names no journey title of the specs
# its test names (every spec under apps/web/tests/e2e when it names none), or whose -g selects none of the journeys
# its "red" names. -g is matched as Playwright matches it, against the spec's path, its describe titles and the
# journey's title. In #334 -g 'Journey F013-T1\.1:' named "Journey F013-T1.1 (J1):": 24 breaks ran no test and 23 ran
# T1.3 without T1.1, so a batch of 56 minutes ran again (#334 retro, decision 7574287049).
# It prints one too for a web break whose "red" names two journeys of one serial spec: the first that fails stops the
# ones after it, which then never run (in #335 W6 named T1.1 and T2.1, and read STAYED GREEN); and for a break run by
# integration.sh or unit.sh whose -t selects no test title of its files (apps/api/tests when it names none), as Vitest
# matches it against the describe titles and the test's title (#335 retro, decision 7665707540).
journey_problems() {
  python3 -I - "$1" <<'EOF'
import glob, json, os, re, sys
TITLE = re.compile(r'''^\s*test(?:\.(?:only|skip|fixme))?\((['"`])((?:\\.|(?!\1).)*)\1''')
DESCRIBE = re.compile(r'''\btest\.describe(?:\.\w+)*\((['"`])((?:\\.|(?!\1).)*)\1''')
SERIAL = re.compile(r'''\btest\.describe\.serial\(|\bmode:\s*['"]serial['"]''')
VITEST_TITLE = re.compile(r'''\b(?:it|test)(?:\.(?:only|skip|todo|concurrent|fails))*\(\s*(['"`])((?:\\.|(?!\1).)*)\1''', re.S)
VITEST_DESCRIBE = re.compile(r'''\bdescribe(?:\.\w+)*\(\s*(['"`])((?:\\.|(?!\1).)*)\1''', re.S)
unescape = lambda text: re.sub(r'\\(.)', r'\1', text)


def test_name_problems(b, test):
    """Prints a line when the -t of a Vitest break selects no test title of the files it names."""
    args = test[next(i for i, part in enumerate(test) if re.search(r'\b(?:integration|unit)\.sh\b', part)) + 1:]
    pattern, files = None, []
    for i, arg in enumerate(args):
        if arg in ('-t', '--testNamePattern') and i + 1 < len(args):
            pattern = args[i + 1]
        elif arg.startswith('--testNamePattern='):
            pattern = arg[len('--testNamePattern='):]
        elif arg.endswith('.test.ts') and (i == 0 or args[i - 1] not in ('-t', '--testNamePattern')):
            files.append(arg)
    if pattern is None:
        return
    paths = [os.path.join('apps/api', name) for name in files] or sorted(glob.glob('apps/api/tests/**/*.test.ts', recursive=True))
    missing = [path for path in paths if not os.path.isfile(path)]
    if missing:
        print(f"{b['name']}: {', '.join(missing)} is no test file")
        return
    try:
        compiled = re.compile(pattern)
    except re.error as error:
        print(f"{b['name']}: -t {pattern!r} is no regular expression ({error})")
        return
    for path in paths:
        text = open(path, encoding='utf-8').read()
        describes = ' '.join(unescape(found.group(2)) for found in VITEST_DESCRIBE.finditer(text))
        for found in VITEST_TITLE.finditer(text):
            title = unescape(found.group(2))
            if compiled.search(title) or compiled.search(f'{describes} {title}'):
                return
    print(f"{b['name']}: -t {pattern!r} selects no test of {', '.join(files) or 'apps/api/tests'}")


for b in json.load(open(sys.argv[1], encoding='utf-8')):
    test = [str(part) for part in b.get('test') or []]
    if re.search(r'\b(?:integration|unit)\.sh\b', ' '.join(test)):
        test_name_problems(b, test)
        continue
    if not b.get('red') or not re.search(r'\be2e\.sh\b', ' '.join(test)):
        continue
    args = test[next(i for i, part in enumerate(test) if re.search(r'\be2e\.sh\b', part)) + 1:]
    grep, specs = None, []
    for i, arg in enumerate(args):
        if arg in ('-g', '--grep') and i + 1 < len(args):
            grep = args[i + 1]
        elif arg.startswith('--grep='):
            grep = arg[len('--grep='):]
        elif arg.endswith('.spec.ts') and (i == 0 or args[i - 1] not in ('-g', '--grep')):
            specs.append(arg)
    paths = [os.path.join('apps/web', spec) for spec in specs] or sorted(glob.glob('apps/web/tests/e2e/**/*.spec.ts', recursive=True))
    missing = [path for path in paths if not os.path.isfile(path)]
    if missing:
        print(f"{b['name']}: {', '.join(missing)} is no spec file")
        continue
    journeys = []
    for path in paths:
        text = open(path, encoding='utf-8').read()
        lines = text.split('\n')
        describes = ' '.join(unescape(found.group(2)) for found in map(DESCRIBE.search, lines) if found)
        spec = os.path.relpath(path, 'apps/web')
        for line in lines:
            found = TITLE.match(line)
            if found:
                title = unescape(found.group(2))
                journeys.append((title, f"{spec} {describes} {title}", spec if SERIAL.search(text) else None))
    try:
        pattern = re.compile(grep) if grep is not None else None
    except re.error as error:
        print(f"{b['name']}: -g {grep!r} is no regular expression ({error})")
        continue
    serial = {}
    for red in b['red']:
        named = [(title, full, spec) for title, full, spec in journeys if red in title]
        if not named:
            print(f"{b['name']}: \"red\" names \"{red}\", which no journey title in {', '.join(specs) or 'tests/e2e'} holds")
        elif pattern and not any(pattern.search(full) for _, full, _ in named):
            print(f"{b['name']}: -g {grep!r} selects no journey \"red\" names (\"{red}\"), such as \"{named[0][0][:60]}\"")
        for title, _, spec in named:
            if spec is not None:
                serial.setdefault(spec, set()).add(title)
    for spec, titles in serial.items():
        if len(titles) > 1:
            print(f"{b['name']}: \"red\" names {len(titles)} journeys of the serial {spec}: the first that fails stops the rest, so name that one alone")
EOF
}

# text_problems <breaks.json>: prints a JSON list with, for each break in turn, null, or why its edits cannot be applied:
# each old text occurs exactly once, the edits applied in order, as a run applies them (#210 retro).
text_problems() {
  python3 -I - "$1" <<'EOF'
import json, sys

def problem_of(b):
    texts = {}
    for i, e in enumerate(b.get('edits') or [{'file': b['file'], 'old': b['old'], 'new': b['new']}], 1):
        if e['file'] not in texts:
            try:
                texts[e['file']] = open(e['file'], encoding='utf-8').read()
            except FileNotFoundError:
                return f"{b['name']}: {e['file']} does not exist"
        count = texts[e['file']].count(e['old'])
        if count != 1:
            return f"{b['name']}: the old text of edit {i} occurs {count} times in {e['file']}, not once"
        texts[e['file']] = texts[e['file']].replace(e['old'], e['new'])
    return None

print(json.dumps([problem_of(b) for b in json.load(open(sys.argv[1], encoding='utf-8'))]))
EOF
}

if [[ ${1-} == --uncovered ]]; then
  if (($# != 3)) || [[ ! -f $3 ]] || ! git rev-parse --verify --quiet "$2^{commit}" >/dev/null; then
    note 'usage: expect-red.sh --uncovered <base> <breaks.json>'
    exit 2
  fi
  journeys=$(journey_problems "$3")
  texts=$(text_problems "$3")
  exec python3 -I - "$2" "$3" "$journeys" "$texts" <<'EOF'
import json, re, subprocess, sys
base, batch, journeys, texts = sys.argv[1:]
SCOPE = ['apps/*/src/*', 'packages/*/src/*', 'apps/*/tests/e2e/support/*']
# git paints a line of a block that moved unchanged, its indentation aside, in a colour of its own (#368 retro).
MOVED = '\x1b[36m+'
painted = subprocess.run(['git', '-c', 'color.diff.new=green', '-c', 'color.diff.newMoved=cyan', 'diff', '--unified=0', '--color=always',
                          '--color-moved=blocks', '--color-moved-ws=allow-indentation-change', base, '--', *SCOPE],
                         capture_output=True, text=True, check=True).stdout
breaks = json.load(open(batch, encoding='utf-8'))
olds, always, zeroed, widened = {}, {}, {}, {}
# A break whose new text opens `{true &&` renders a conditional render always (#308 retro).
ALWAYS = re.compile(r'\{\s*true\s*&&')
# A capability by its name, 'material:view', or by a reader's flag, viewer.mayIssue. A break that names more of them than
# the text it replaces lets another capability in (#396 retro).
NAMED_CAPABILITY = re.compile(r"'[\w-]+:[\w-]+'|\bviewer\.may[A-Z]\w*")
# A row lock in SQL, or a call of a helper that takes locks, such as lockOpenRoundAt( (#396 retro).
LOCK = re.compile(r'\bFOR (?:NO KEY )?(?:UPDATE|SHARE)\b|\block[A-Z]\w*\(')

def edits_of(b):
    return b.get('edits') or [{'file': b['file'], 'old': b['old'], 'new': b['new']}]

def moves_a_read(b):
    """Whether a break may move a read ahead of its lock: it keeps every lock it touches, and awaits something."""
    old, new = (' '.join(e[side] for e in edits_of(b)) for side in ('old', 'new'))
    return 'await' in new and len(LOCK.findall(new)) >= len(LOCK.findall(old))

for b in breaks:
    for e in edits_of(b):
        parts = [part.strip() for part in e['old'].split('\n') if len(part.strip()) >= 8]
        olds.setdefault(e['file'], []).extend(parts)
        if ALWAYS.search(e['new']):
            always.setdefault(e['file'], []).extend(parts)
        if '[0]' in e['new']:
            zeroed.setdefault(e['file'], []).extend(parts)
        if len(NAMED_CAPABILITY.findall(e['new'])) > len(NAMED_CAPABILITY.findall(e['old'])):
            widened.setdefault(e['file'], []).extend(parts)
# A branch: if, throw, && or ||, ??, or the ? of a ? : choice (not ?. or an optional `name?:`).
BRANCH = re.compile(r'\bif \(|\bthrow\b|&&|\|\||\?\?|\s\?\s')
COMMENT = re.compile(r'^\s*(//|/?\*|\{/\*)')
# A JSX line that renders on a condition: `{<condition> && (` or `{<condition> && <`.
CONDITIONAL_RENDER = re.compile(r'^\{.*&&\s*[(<]')
# A path built from a computed index: `[${` in a template (#312 retro).
INDEXED = re.compile(r'\[\$\{')
# A capability a line of the API names: a route's gate, a check of one, or a reader's flag (#333 retro).
CAPABILITY = re.compile(r'\b(?:requireCapability|requireAnyCapability|hasCapability)\(|\bviewer\.may[A-Z]\w*')
# A line that sorts: an SQL ORDER BY or Kysely's orderBy (#338 retro).
ORDER = re.compile(r'\bORDER BY\b|\.orderBy\(')
# A cap of a route's shape: zod's .max( or .min( (#340 retro).
CAP = re.compile(r'\.(?:max|min)\(')
# A fact a JSX line shows as text: a member, a call or a lookup in braces that are no attribute's and no template's (#395 retro).
FACT = re.compile(r'(?<![=$])\{(?:[a-z]\w*(?:\??\.\w+)+|[A-Za-z]\w*\([^{}]*\)|[A-Za-z]\w*\[[^{}\]]+\])\}')
path, line, uncovered, moved, added_lines = None, 0, [], [], 0
# A throw right under an if whose break is in the file goes with that if.
after_covered_if = False
for painted_line in painted.splitlines():
    raw = re.sub(r'\x1b\[[0-9;]*m', '', painted_line)
    if raw.startswith('+++ '):
        path = raw[6:] if raw.startswith('+++ b/') else None
    elif raw.startswith('@@'):
        line = int(re.match(r'@@ -\S+ \+(\d+)', raw).group(1))
        after_covered_if = False
    elif raw.startswith('+') and path:
        added_lines += 1
        listed = moved if painted_line.startswith(MOVED) else uncovered
        stripped = raw[1:].strip()
        covered = any(part in stripped or stripped in part for part in olds.get(path, []))
        branch = bool(BRANCH.search(stripped)) and not COMMENT.match(stripped)
        if branch:
            if not covered and not (after_covered_if and stripped.startswith('throw')):
                listed.append(f'{path}:{line}: {stripped[:140]}')
            if path.startswith('apps/web/src/') and CONDITIONAL_RENDER.match(stripped) \
                    and not any(part in stripped for part in always.get(path, [])):
                listed.append(f'{path}:{line}: a conditional render no break renders always ({{true && …}}): {stripped[:120]}')
        if path.endswith(('.ts', '.tsx')) and path.split('/')[2] == 'src' and INDEXED.search(stripped) \
                and not COMMENT.match(stripped) and not any(part in stripped or stripped in part for part in zeroed.get(path, [])):
            listed.append(f'{path}:{line}: a path from a computed index no break puts [0] in: {stripped[:120]}')
        # A branch line already listed says so once.
        if path.startswith('apps/api/src/') and CAPABILITY.search(stripped) and not COMMENT.match(stripped) \
                and not branch and not any(part in stripped or stripped in part for part in widened.get(path, [])):
            listed.append(f'{path}:{line}: a capability no break widens: {stripped[:120]}')
        if '/src/' in path and ORDER.search(stripped) and not COMMENT.match(stripped) and not covered:
            listed.append(f'{path}:{line}: an order no break reverses: {stripped[:120]}')
        if path.startswith('apps/api/src/routes/') and CAP.search(stripped) and not COMMENT.match(stripped) and not covered:
            listed.append(f'{path}:{line}: a cap no break moves: {stripped[:120]}')
        if path.startswith('apps/web/src/') and path.endswith('.tsx') and FACT.search(stripped) and not COMMENT.match(stripped) \
                and not covered and not branch:
            listed.append(f'{path}:{line}: a shown fact no break changes: {stripped[:120]}')
        after_covered_if = covered and stripped.startswith('if (')
        line += 1
# An order test queues another write with whileHolding or whileWriting. It goes red only when a break moves a read ahead
# of its lock, and no branch line marks that read. In #271 none of 79 breaks did, so D1-D6 and C1-C5 had only been seen
# green, and only the Standards review found it (#271 retro, decision 7300383693). Each order test the change adds is
# named in the "red" of some break that may move a read: one that drops the lock, or the check under it, turns the test
# red and leaves the order unproved. In #396 every order test had such breaks alone (#396 retro, decision 8186613843).
named = [part for b in breaks for part in b.get('red') or []]
moving = [part for b in breaks if moves_a_read(b) for part in b.get('red') or []]
INTEGRATION_TESTS = 'apps/api/tests/integration'
# A test of the plain it( or test( form. An it.each test is not read: no order test uses one.
TITLE = re.compile(r'''^\s*(?:it|test)\((['"`])(.*?)\1''')
NEXT_BLOCK = re.compile(r'^\s*(?:it|test|describe)(?:\.\w+)?\(')
DECLARATION = re.compile(r'^(\s*)(?:const|let|function|async function)\s+(\w+)')
# A helper is a function the file declares: `function f`, or a const or let whose value is an arrow, generic or not
# (`async <R>(`). A value is none: in requestable-material-rename-details, `const write = await makingInactive(...)`
# ahead of a whileHolding in its test made each later call of a `write` hold.
HELPER = re.compile(r'^\s*(?:(?:async\s+)?function\s|(?:const|let)\s+\w+\s*(?::[^=]*)?=\s*(?:async\s*)?(?:<[^>]*>\s*)?\()')

def block_end(lines, start, indent=None):
    """The index of the first line from start on that opens a test or describe block or, given a declaration's
    indent, declares something at that indent or less."""
    for j in range(start, len(lines)):
        if NEXT_BLOCK.match(lines[j]):
            return j
        if indent is not None and (found := DECLARATION.match(lines[j])) and len(found.group(1)) <= indent:
            return j
    return len(lines)

def calls_to(names):
    return re.compile(r'\b(?:' + '|'.join(sorted(names)) + r')\(')

def holding_call(lines):
    """The pattern of a call that holds a write: whileHolding, whileWriting, or a helper of the file that calls one,
    as #271's inTurn does."""
    declarations = [(found.group(2), '\n'.join(lines[i:block_end(lines, i + 1, len(found.group(1)))]))
                    for i, found in enumerate(map(DECLARATION.match, lines)) if found and HELPER.match(lines[i])]
    names, grew = {'whileHolding', 'whileWriting'}, True
    while grew:
        calls, grew = calls_to(names), False
        for name, text in declarations:
            if name not in names and calls.search(text):
                names.add(name)
                grew = True
    return calls_to(names)

# A test is added when its title is not in the file at <base>; a deleted file adds none.
changed = subprocess.run(['git', 'diff', '--name-only', '--diff-filter=d', base, '--', INTEGRATION_TESTS], capture_output=True, text=True, check=True).stdout.split()
order_tests = 0
for path in changed:
    lines = open(path, encoding='utf-8').read().split('\n')
    before = subprocess.run(['git', 'show', f'{base}:{path}'], capture_output=True, text=True).stdout.split('\n')
    old_titles = {found.group(2) for found in map(TITLE.match, before) if found}
    holds = holding_call(lines)
    for start, text in enumerate(lines, 1):
        found = TITLE.match(text)
        if not found or found.group(2) in old_titles:
            continue
        if not holds.search('\n'.join(lines[start - 1:block_end(lines, start)])):
            continue
        order_tests += 1
        if not any(part in found.group(2) for part in named):
            uncovered.append(f'{path}:{start}: an order test no break names in "red": {found.group(2)[:120]}')
        elif not any(part in found.group(2) for part in moving):
            uncovered.append(f'{path}:{start}: an order test no break moves a read ahead for: {found.group(2)[:120]}')
# Each break's edits can be applied, as --batch checks them too (text_problems).
misplaced = []
for b, problem in zip(breaks, json.loads(texts)):
    if problem:
        misplaced.append(problem)
    # The same test as --batch's: a web break names its journey (#238 retro).
    if re.search(r'\be2e\.sh\b', ' '.join(b['test'])) and not b.get('red'):
        misplaced.append(f"{b['name']}: a web break names its journey in \"red\", as \"Journey F010-T7.2:\"")
# A web break's "red" names a journey title, and its -g selects that journey (#334 retro).
misplaced.extend(line for line in journeys.split('\n') if line)
if moved:
    print(f'expect-red.sh: {len(moved)} line(s) moved unchanged, which need no break unless they decide something else where they are now:')
    print('\n'.join(f'  {text}' for text in moved))
if uncovered or misplaced:
    print('\n'.join(uncovered + misplaced))
    sys.exit(1)
order_note = f'{order_tests} added order test(s) named in "red"'
if added_lines == 0:
    print(f"expect-red.sh: no line was added under {', '.join(SCOPE)} since {base}, so no branch line was checked; {order_note}; every old text occurs once")
else:
    print(f'expect-red.sh: every added branch line has a break{" or moved unchanged" if moved else ""}, {order_note}, and every old text occurs once')
EOF
fi

if [[ ${1-} == --batch ]]; then
  if (($# < 2)) || [[ ! -f $2 ]]; then
    note 'usage: expect-red.sh --batch <breaks.json> [--only <regex>] [--part <k>/<n>] [--changed-since <sha>] [--worktree]'
    exit 2
  fi
  # Before any break runs, as --uncovered checks it: a web break's "red" names a journey title its -g selects (#334 retro).
  journeys=$(journey_problems "$2")
  if [[ -n $journeys ]]; then
    note "name a journey title in \"red\" and select it with -g, a test title with -t: $journeys"
    exit 2
  fi
  # The wait for the tree counts too: the call that started the batch has been running since.
  export EXPECT_RED_STARTED=$EPOCHSECONDS
  [[ " ${*:3} " == *' --worktree '* ]] || hold_tree
  # Once the tree is held, so that no other run's break is in the files it reads.
  EXPECT_RED_TEXTS=$(text_problems "$2")
  export EXPECT_RED_TEXTS
  scripts/dev/memory-note.sh expect-red.sh
  exec python3 -I - "$0" "${@:2}" <<'EOF'
import hashlib, json, os, re, shlex, shutil, signal, subprocess, sys, tempfile, time
script, batch, *options = sys.argv[1:]
# Each break a batch ran, by name, with a fingerprint of its definition, for --changed-since (#333 retro).
RUNS = f'{batch}.runs'

def fingerprint(b):
    return hashlib.sha256(json.dumps(b, sort_keys=True, ensure_ascii=False).encode()).hexdigest()

def recorded_runs():
    try:
        runs = json.load(open(RUNS, encoding='utf-8'))
    except (OSError, ValueError):
        return {}
    return runs if isinstance(runs, dict) else {}

def note(text):
    print(f'expect-red.sh: {text}', file=sys.stderr, flush=True)

def refuse(why):
    note(why)
    sys.exit(2)

def git(*args):
    return subprocess.run(['git', *args], capture_output=True, text=True)

def edits_of(b):
    return b.get('edits') or [{'file': b['file'], 'old': b['old'], 'new': b['new']}]

STOPS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)

class Stopped(Exception):
    """A Ctrl-C, a TERM or a HUP, which ends the batch with exit 128 + its signal (decision 7266727909)."""
    def __init__(self, signum):
        super().__init__(signum)
        self.signum = signum

def stop(signum, frame):
    raise Stopped(signum)

def ignore_stops():
    for sig in STOPS:
        signal.signal(sig, signal.SIG_IGN)

# What a job in scripts/ci reads to build its images and install its packages, and the jobs themselves.
PREPARATION = re.compile(r'(?:^|/)(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|[^/]*Containerfile)$|^scripts/ci/')

def share_preparation(b):
    if any(PREPARATION.search(os.path.normpath(e['file'])) for e in edits_of(b)):
        os.environ.pop('CI_BATCH', None)
    else:
        os.environ['CI_BATCH'] = f"{os.getpid()}-{os.environ['EXPECT_RED_STARTED']}"

def run_break(command):
    """Runs one break in a session of its own and returns its exit status and output. On Ctrl-C, TERM or HUP, it passes
    SIGINT on to that session and waits until the break has restored its files and its test run has cleaned up; then the
    stop goes on to end the batch. subprocess.run would kill the break 0.25 s after a Ctrl-C, before its restore trap
    ran, and leave the break in the tree (#247)."""
    proc = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True)
    try:
        stdout, stderr = proc.communicate()
    except Stopped:
        ignore_stops()
        note('stopping: waiting for the running break to restore its files and its test run to clean up')
        try:
            os.killpg(proc.pid, signal.SIGINT)
        except ProcessLookupError:
            # The break's run ended, and was reaped, as the stop came: there is nothing left to stop.
            pass
        proc.communicate()
        raise
    return proc.returncode, stdout + stderr

def usage(why):
    refuse(f'{why}; usage: expect-red.sh --batch <breaks.json> [--only <regex>] [--part <k>/<n>] [--changed-since <sha>] [--worktree]')

chosen = {}
while options:
    if options[0] == '--worktree' and '--worktree' not in chosen:
        chosen['--worktree'], options = True, options[1:]
        continue
    if len(options) < 2 or options[0] not in ('--only', '--part', '--changed-since') or options[0] in chosen:
        usage(f'cannot read the options {" ".join(options)}')
    flag, value, *options = options
    chosen[flag] = value
in_worktree = '--worktree' in chosen
if in_worktree:
    # The worktree holds HEAD, so the result is evidence for HEAD only when no tracked file differs from it.
    dirty = subprocess.run(['git', 'status', '--porcelain', '--untracked-files=no'], capture_output=True, text=True, check=True).stdout.splitlines()
    if dirty:
        refuse(f'--worktree tests HEAD, and these tracked files have uncommitted changes: {", ".join(line[3:] for line in dirty)}')
STARTED = int(os.environ['EXPECT_RED_STARTED'])
# e2e.sh's own 10 minutes are longer than a batch has (#395 retro).
os.environ.setdefault('E2E_QUIET_MINUTES', '2')
try:
    MINUTES = float(os.environ.get('EXPECT_RED_MINUTES') or 9)
except ValueError:
    usage(f"EXPECT_RED_MINUTES={os.environ['EXPECT_RED_MINUTES']} is no number of minutes")
breaks = json.load(open(batch, encoding='utf-8'))
listed = len(breaks)
# Why a break's edits cannot be applied, by the break's identity, which the selections below keep.
unplaced = {id(b): problem for b, problem in zip(breaks, json.loads(os.environ.pop('EXPECT_RED_TEXTS'))) if problem}

# Where each script in scripts/ci looks for the test files it is given: vitest runs in the API app, Playwright in the
# Web app. Any other command names its files from the top of the tree.
TEST_ROOTS = {'integration.sh': 'apps/api', 'unit.sh': 'apps/api', 'e2e.sh': 'apps/web'}
# The options whose value is a pattern for test names, never a file.
NAME_OPTIONS = {'-t', '--testNamePattern', '-g', '--grep', '--grep-invert'}

def test_files(test):
    """The files the test command names, resolved as its script resolves them. A directory, or part of a name, which
    vitest and Playwright read as a filter, names no file (decision 7266114060)."""
    root, files, pattern_next = TEST_ROOTS.get(os.path.basename(test[0]), ''), [], False
    for arg in test[1:]:
        if pattern_next:
            pattern_next = False
        elif arg in NAME_OPTIONS:
            pattern_next = True
        elif not arg.startswith('-'):
            path = os.path.normpath(os.path.join(root, arg))
            if os.path.isfile(path):
                files.append(path)
    return files

if '--changed-since' in chosen:
    since = chosen['--changed-since']
    if git('rev-parse', '--verify', '--quiet', f'{since}^{{commit}}').returncode != 0:
        usage(f'--changed-since {since} names no commit')
    diff = git('diff', '--name-only', '--no-renames', f'{since}...HEAD')
    if diff.returncode != 0:
        usage(f'git diff {since}...HEAD failed: {diff.stderr.strip()}')
    changed = set(diff.stdout.splitlines())
    runs = recorded_runs()
    kept, skipped, redefined = [], [], []
    for b in breaks:
        named = test_files(b['test'])
        touched = {os.path.normpath(e['file']) for e in edits_of(b)} | set(named)
        # A test that names no file runs a whole suite, so its break is kept whatever changed.
        if not named or touched & changed:
            kept.append(b)
        elif b['name'] in runs and runs[b['name']] != fingerprint(b):
            # Its definition changed since a batch last ran it, as a corrected "says" or -g does.
            kept.append(b)
            redefined.append(b['name'])
        else:
            skipped.append(b)
    note(f'--changed-since {since}: kept {len(kept)} of the {listed} breaks and skipped {len(skipped)}, judged by git diff {since}...HEAD'
         + (f' and by {os.path.basename(RUNS)}; redefined since their last batch: {", ".join(redefined)}' if redefined else '')
         + (f'; skipped: {", ".join(b["name"] for b in skipped)}' if skipped else ''))
    breaks = kept
if '--only' in chosen:
    try:
        only = re.compile(chosen['--only'])
    except re.error as error:
        usage(f'--only {chosen["--only"]} is not a regular expression ({error})')
    breaks = [b for b in breaks if only.search(b['name'])]
if '--part' in chosen:
    part = re.fullmatch(r'([1-9][0-9]*)/([1-9][0-9]*)', chosen['--part'])
    if part is None or int(part[1]) > int(part[2]):
        usage(f'--part {chosen["--part"]} is not k/n with k from 1 to n')
    k, n, kept = int(part[1]), int(part[2]), len(breaks)
    breaks = breaks[(k - 1) * kept // n:k * kept // n]
if not breaks:
    usage(f'the options select none of the {listed} breaks')
# The same test as --uncovered's: a web break names its journey (#238 retro), checked before any break runs.
unnamed = [b['name'] for b in breaks if re.search(r'\be2e\.sh\b', ' '.join(b['test'])) and not b.get('red')]
if unnamed:
    usage(f'name the journey of each web break in "red", as "Journey F010-T7.2:": {", ".join(unnamed)}')
# "says" holds the text of the round's Error: line (#287 retro).
unsaid = [b['name'] for b in breaks if 'says' in b and not (isinstance(b['says'], str) and b['says'].strip())]
if unsaid:
    usage(f'give "says" the text of the Error: line the round prints: {", ".join(unsaid)}')
if in_worktree:
    # Each break edits the worktree's copy of its files, so a path from outside the tree would edit the original.
    outside = [b['name'] for b in breaks if any(os.path.isabs(e['file']) or os.path.normpath(e['file']).split(os.sep)[0] == '..' for e in edits_of(b))]
    if outside:
        refuse(f'--worktree applies each break in a worktree, so name its files from the top of the tree, not as an absolute path or with ..: {", ".join(outside)}')
# Before any break runs: in #369 a batch met an old text its review fixes had moved only after four breaks (#369 retro).
misplaced = [unplaced[id(b)] for b in breaks if id(b) in unplaced]
if misplaced:
    refuse(f'no break ran: {"; ".join(misplaced)}')
note(f"running {len(breaks)} of the {listed} breaks: {breaks[0]['name']} to {breaks[-1]['name']}")

def without_result(b, status, out):
    """Whether the break's test command failed and printed no test result: a container or a server that did not start. It
    says nothing of the break (#384 retro, decision 8117406009). Asked of a test run alone, which a "red" or its script
    shows: another command, such as a typecheck, prints none. pnpm's own failure line is no result."""
    tests = b.get('red') or re.search(r'\bscripts/ci/(?:unit|integration|e2e)\.sh\b', ' '.join(b['test']))
    return status == 0 and bool(tests) and not re.search(r'^\s*[×✘✓]\s+(?!pnpm recursive exec)\S', out, re.M)

def keep_output(b, out):
    """Writes the output of a run with no test result beside the breaks file, and returns that file's name."""
    path = f"{batch}.{re.sub(r'[^A-Za-z0-9.-]+', '_', b['name'])}.out"
    try:
        with open(path, 'w', encoding='utf-8') as kept:
            kept.write(out)
    except OSError as error:
        note(f"{b['name']}: could not keep its output in {path}: {error}")
    else:
        note(f"{b['name']}: its output is in {path}")
    return os.path.basename(path)

def runs_of(out):
    """How many of the test runs the test's summary counts failed, as "3 of 10 failed": Playwright ends with lines such as
    "  3 failed" and "  7 passed (2.0s)", Vitest with "Tests  3 failed | 7 passed (10)". Empty when it printed neither.
    Then the host's load, when e2e.sh started at one that can fail a journey by itself (#341 retro).
    The patterns match within one line: \\s would also match a line break."""
    lines = re.findall(r'^[ \t]+\d+ (?:failed|passed)', out, re.M) or re.findall(r'^[ \t]*Tests[ \t].*$', out, re.M)
    failed = sum(int(n) for line in lines for n in re.findall(r'(\d+) failed', line))
    passed = sum(int(n) for line in lines for n in re.findall(r'(\d+) passed', line))
    load = re.search(r"the host's load is still ([\d.]+) after ", out)
    return ', '.join(([f'{failed} of {failed + passed} failed'] if lines else []) + ([f'host load {load.group(1)}'] if load else []))

def without_grep(test):
    """The test command with its -g, --grep or --grep= taken out, or None when it has none."""
    kept, skip, cut = [], False, False
    for arg in test:
        if skip:
            skip = False
        elif arg in ('-g', '--grep'):
            skip = cut = True
        elif arg.startswith('--grep='):
            cut = True
        else:
            kept.append(arg)
    return kept if cut else None

# The ticket a journey's name carries: "F013-T8" of "Journey F013-T8.2:" (#340 retro).
TICKET = re.compile(r'\b(F\d+-T\d+)\.\d')

def run_breaks(applier):
    """Runs the breaks until one as long as the longest so far would end past the time limit (#368 retro)."""
    rows, worst, longest = [], 0, 0
    for b in breaks:
        began = time.time()
        if MINUTES and began - STARTED + longest > MINUTES * 60:
            break
        edits = edits_of(b)
        files = ', '.join(dict.fromkeys(e['file'] for e in edits))
        note(f"{b['name']}: breaking {files}")
        triples = [arg for e in edits for arg in (e['file'], e['old'], e['new'])]
        share_preparation(b)
        status, out = run_break([applier, *triples, '--', *b['test']])
        # Colour codes would hide the × or ✘ at the start of a line (F008-T2 retro, #177).
        out = re.sub(r'\x1b\[[0-9;]*m', '', out)
        # The first failing test, as Vitest (×) or Playwright (✘) names it; pnpm's own failure line is not one.
        failed = [m.group(1).strip() for m in re.finditer(r'^\s*[×✘]\s+(.*)$', out, re.M) if 'pnpm recursive exec' not in m.group(1)]
        # Each failure's message: Playwright prints an expect's own message as "Error: <message>", vitest an
        # AssertionError. pnpm's ERR_PNPM_ line says only that the run failed.
        errors = [m.group(1).strip() for m in re.finditer(r'^\s*[A-Za-z]*Error: (.+)$', out, re.M) if not m.group(1).startswith('ERR_PNPM')]
        result = {0: 'RED', 1: 'STAYED GREEN'}.get(status, 'ERROR')
        unread = out if without_result(b, status, out) else None
        if unread is not None:
            result = 'ERROR'
        # Each test the break names must be among the failures, not only the first.
        passed = [name for name in b.get('red', []) if not any(name in test for test in failed)] if result == 'RED' else []
        # The tests it names failed, but at another round than the one "says" names (#287 retro).
        says = b.get('says')
        other_round = result == 'RED' and not passed and says is not None and not any(says in error for error in errors)
        # A first Error: line that received a 500 shows the break failed the route, not the rule its test checks: a
        # break of a query that left one of its parameters unused (#275 retro). "says" names a 500 a break aims at.
        crashed = result == 'RED' and says is None and bool(errors) and errors[0].startswith('expected 500 to be ')
        # A journey of a serial spec after one that failed never runs: the break went red earlier (#335 retro).
        ran = [m.group(1).strip() for m in re.finditer(r'^\s*✓\s+(.*)$', out, re.M)]
        earlier = bool(passed and failed) and bool(re.search(r'\be2e\.sh\b', ' '.join(b['test']))) and not any(name in test for name in passed for test in ran)
        # An earlier journey of the ticket the break names caught it: RED, and the row names that journey (#340 retro).
        tickets = {m.group(1) for name in b.get('red', []) for m in [TICKET.search(name)] if m}
        own = earlier and len(tickets) == 1 and bool(failed) and next(iter(tickets)) + '.' in failed[0]
        if own:
            result = 'RED'
        elif earlier:
            result = 'RED EARLIER'
        elif passed:
            # None of the tests it names failed, but another did: a flake, or a test that covers the line first.
            result = 'RED ELSEWHERE' if len(passed) == len(b['red']) and failed else 'STAYED GREEN'
        elif other_round:
            result = 'RED ELSEWHERE'
        elif crashed:
            result = 'RED BY 500'
        # A web break green under its -g runs its whole spec once more: a journey its -g leaves out may cover the line.
        beyond = None
        widened = without_grep(b['test']) if status == 1 and re.search(r'\be2e\.sh\b', ' '.join(b['test'])) else None
        if widened:
            note(f"{b['name']}: green under its -g, running its whole spec")
            wide_status, wide_out = run_break([applier, *triples, '--', *widened])
            wide_out = re.sub(r'\x1b\[[0-9;]*m', '', wide_out)
            if without_result(b, wide_status, wide_out):
                result, unread = 'ERROR', wide_out
            elif wide_status == 0:
                result = 'RED BEYOND -g'
                beyond = next((m.group(1).strip() for m in re.finditer(r'^\s*[×✘]\s+(.*)$', wide_out, re.M) if 'pnpm recursive exec' not in m.group(1)), 'its whole spec')
        worst = max(worst, {'RED': 0, 'STAYED GREEN': 1, 'RED ELSEWHERE': 1, 'RED EARLIER': 1, 'RED BY 500': 1, 'RED BEYOND -g': 1, 'ERROR': 2}[result])
        # Otherwise this script's own last note says why: the test passed, or the break could not be applied.
        notes = [line for line in out.splitlines() if line.startswith('expect-red.sh:')] or out.strip().splitlines()[-1:]
        if unread is not None:
            detail = f'the test command failed and printed no test result: see {keep_output(b, unread)}'
        elif beyond:
            detail = f'green under its -g, red in {beyond}: widen the -g to it and name it in "red"'
        elif other_round:
            detail = f'not "{says}", but {errors[0] if errors else "no Error: line"}'
        elif result == 'RED ELSEWHERE':
            detail = f'not {", ".join(passed)}, but {failed[0]}'
        elif own:
            detail = f'{failed[0]}: an earlier journey of the ticket of {", ".join(passed)}, which did not run'
        elif result == 'RED EARLIER':
            detail = f'{", ".join(passed)} did not run: the serial spec stopped at {failed[0]}; name that journey in "red"'
        elif passed:
            detail = '; '.join(f'STAYED GREEN: {name}' for name in passed)
        elif crashed:
            detail = f'the route answered 500: keep the break\'s query parameters, or name the 500 in "says"; at {failed[0] if failed else "its test"}'
        else:
            detail = failed[0] if result == 'RED' and failed else notes[-1] if notes else ''
        detail = detail[:160]
        note(f"{b['name']}: {result}")
        # e2e.sh waited its minutes out on a busy host: the web breaks after this one start at once, and say the load.
        busy = re.search(r"the host's load is still [\d.]+ after (\d+) minutes", out)
        if busy:
            os.environ['E2E_QUIET_MINUTES'] = '0'
        first_error = (errors[0][:120] if errors and result != 'STAYED GREEN' else '').replace('|', '¦')
        rows.append(f"| {b['name']} | {result} | {runs_of(out)} | {detail.replace('|', '¦')} | {first_error} |")
        # That wait is not one a later break repeats, so it does not count in how long a break takes.
        longest = max(longest, time.time() - began - (int(busy.group(1)) * 60 if busy else 0))
    return rows, worst

def make_worktree(head):
    """A detached worktree of HEAD outside the tree. It starts with no node_modules: the scripts in scripts/ci install
    the frozen lockfile in it, as in a fresh clone."""
    parent = os.path.join(os.environ.get('XDG_CACHE_HOME') or os.path.expanduser('~/.cache'), 's2-assets-expect-red')
    os.makedirs(parent, exist_ok=True)
    path = tempfile.mkdtemp(prefix=f'{head}-', dir=parent)
    added = git('worktree', 'add', '--detach', path, 'HEAD')
    if added.returncode != 0:
        # A failed checkout leaves no worktree, but a failed post-checkout hook leaves one checked out and registered.
        git('worktree', 'remove', '--force', path)
        shutil.rmtree(path, ignore_errors=True)
        refuse(f'git worktree add {path} failed: {added.stderr.strip()}')
    return path

def tree_state():
    """The commit and the tree a batch in place tests, as scripts/ci/common.sh words them, with the changed files."""
    changes = [line[3:] for line in git('status', '--porcelain').stdout.splitlines()]
    return git('rev-parse', '--short', 'HEAD').stdout.strip(), f'dirty: {", ".join(changes)}' if changes else 'clean'

head, tree = tree_state()
worktree, stopped, removed = None, None, True
for sig in STOPS:
    signal.signal(sig, stop)
try:
    if in_worktree:
        # The stops wait while git checks the worktree out, so that none leaves half of one: one held meanwhile is
        # raised as they are let through, once the worktree exists, and the finally below removes it.
        signal.pthread_sigmask(signal.SIG_BLOCK, STOPS)
        worktree = make_worktree(head)
        signal.pthread_sigmask(signal.SIG_UNBLOCK, STOPS)
        note(f'testing HEAD {head} in the worktree {worktree}, which is removed when the batch ends')
    # The worktree's own copy applies each break, and runs its test there.
    rows, worst = run_breaks(os.path.join(worktree, 'scripts/dev/expect-red.sh') if worktree else script)
    # What each break was when this batch ran it, so that --changed-since keeps it once it is redefined.
    runs = recorded_runs()
    runs.update({b['name']: fingerprint(b) for b in breaks[:len(rows)]})
    try:
        with open(RUNS, 'w', encoding='utf-8') as out:
            json.dump(runs, out, ensure_ascii=False, indent=1)
    except OSError as error:
        note(f'could not record the breaks run in {RUNS}: {error}')
except Stopped as stopping:
    stopped = stopping.signum
finally:
    # Nothing stops the cleanup itself.
    ignore_stops()
    if worktree:
        removal = git('worktree', 'remove', '--force', worktree)
        removed = removal.returncode == 0
        if removed:
            note(f'removed the worktree {worktree}')
        else:
            # A removal that fails on a file it cannot delete has deleted the worktree's .git and git's record of it
            # by then, so git remove would answer "not a working tree". Such a file is write-protected or a container
            # user's, which rm -rf cannot delete either, and podman unshare can (decisions 7267689075, 7267712578).
            listed = [line.split(' ', 1)[1] for line in git('worktree', 'list', '--porcelain').stdout.splitlines() if line.startswith('worktree ')]
            if os.path.realpath(worktree) in map(os.path.realpath, listed):
                # One git still lists was refused whole, as a locked one is, which a second --force overrides (decision 7267755872).
                note(f'could not remove the worktree {worktree} ({removal.stderr.strip()}): remove it with git worktree remove --force --force {worktree}')
            else:
                note(f'could not remove the worktree {worktree} ({removal.stderr.strip()}), and git no longer lists it: remove the folder with podman unshare rm -rf {worktree}')
if stopped:
    note(f'stopped by {signal.Signals(stopped).name}, once the running break had restored its files and its test run had cleaned up; no table')
    sys.exit(128 + stopped)
if worktree:
    print(f'Breaks run at HEAD {head}, in a worktree:')
print('| Break | Result | Runs | First failing test, or the last output | First Error: line |')
print('|---|---|---|---|---|')
print('\n'.join(rows))
if not worktree:
    # What the table is evidence for: in #369 a batch ran on fixes whose commit a hook had refused (#369 retro).
    ended = tree_state()
    print(f'\nexpect-red.sh: breaks run at {head}, tree {tree}'
          + ('' if ended == (head, tree) else f'; at the end at {ended[0]}, tree {ended[1]}'))
rest =[b['name'] for b in breaks[len(rows):]]
if rest:
    # The names alone select the rest, so --part and --changed-since have done their work.
    only = shlex.quote(f"^({'|'.join(map(re.escape, rest))})$")
    print(f"\nexpect-red.sh: {len(rest)} of the {len(breaks)} breaks did not run within {MINUTES:g} minutes. Run them with:\n"
          f"{script} --batch {shlex.quote(batch)} --only {only}{' --worktree' if in_worktree else ''}")
sys.exit((worst or (3 if rest else 0)) if removed else 2)
EOF
fi

usage() {
  note 'usage: expect-red.sh <file> <old text> <new text> [<file> <old text> <new text>...] -- <test command...>'
  exit 2
}
edits=()
while (($#)) && [[ $1 != -- ]]; do
  (($# >= 3)) || usage
  [[ -f $1 ]] || { note "no such file: $1"; exit 2; }
  edits+=("$1" "$2" "$3")
  shift 3
done
((${#edits[@]})) && (($# >= 2)) || usage
shift
hold_tree

# One backup per file named, restored however the run ends.
backups=$(mktemp -d)
files=()
restore() {
  local i
  for i in "${!files[@]}"; do
    cp -- "$backups/$i" "${files[$i]}"
  done
  rm -rf -- "$backups"
}
trap restore EXIT
for ((i = 0; i < ${#edits[@]}; i += 3)); do
  file=${edits[i]}
  if [[ " ${files[*]-} " != *" $file "* ]]; then
    cp -- "$file" "$backups/${#files[@]}"
    files+=("$file")
  fi
done

python3 -I - "${edits[@]}" <<'EOF' || exit 2
import sys
args = sys.argv[1:]
for i in range(0, len(args), 3):
    path, old, new = args[i:i + 3]
    text = open(path, encoding='utf-8').read()
    count = text.count(old)
    if count != 1:
        sys.exit(f'expect-red.sh: the old text of edit {i // 3 + 1} occurs {count} times in {path}, not once')
    open(path, 'w', encoding='utf-8').write(text.replace(old, new))
EOF

broken=${files[*]}
note "broke $broken; running: $*"
status=0
# e2e.sh lints the changed files first, and a break may break a rule: only the journeys decide a web break. The lock's
# descriptor stays out of the test, so that nothing it leaves running holds the tree.
E2E_LINT=off "$@" 8>&- || status=$?
if ((status == 0)); then
  note "GREEN: the test command passed with $broken broken, so it does not cover this change"
  exit 1
fi
if ((status == 4)); then
  note "ERROR: the test command ran no test, so it cannot see the break: check its -t or -g; $broken restored"
  exit 2
fi
note "RED: the test command failed with $broken broken; $broken restored"
