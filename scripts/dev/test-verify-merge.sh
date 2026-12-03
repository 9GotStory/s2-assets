#!/usr/bin/env bash
# Tests verify-merge.sh in a throwaway repository, with a stand-in gh and no network. The merge is expected to change a
# file the pull request lists exactly when the first parent holds it otherwise than the head (decision 7377751556 on
# #299):
#   (1) a merge that changes exactly the pull request's files passes;
#   (2) a listed file the first parent already holds as the head does, which the merge leaves unchanged, passes: the
#       base took the same change through a parallel pull request (#299);
#   (3) a listed file the merge changes though the first parent already holds it as the head does fails with >;
#   (4) a listed file the merge leaves unchanged while the first parent differs from the head fails with <: the merge
#       dropped the pull request's change;
#   (5) a file the merge changes outside the pull request fails with >;
#   (6) a second parent other than the pull request's head fails;
#   (7) a pull request with no files, whose merge changes none, passes;
#   (8) a listed file whose name git would read as a pattern, [ab].txt, is judged as that one path.
# quality.sh runs it after the steps --quick stops at. Each case prints ok, or × with what it saw; the script exits 1
# when one failed.
#
#   scripts/dev/test-verify-merge.sh
#
# VERIFY_MERGE_UNDER_TEST=<path> tests that copy of verify-merge.sh instead.
set -euo pipefail
cd "$(dirname "$0")/../.."

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
repo=$tmp/repo
mkdir -p "$repo/scripts/dev" "$tmp/bin" "$tmp/no-hooks"
cp "${VERIFY_MERGE_UNDER_TEST:-scripts/dev/verify-merge.sh}" "$repo/scripts/dev/verify-merge.sh"

# The stand-in answers the two reads verify-merge.sh makes, `gh pr view` and `gh api --paginate …/files`, from
# what answer() wrote.
cat >"$tmp/bin/gh" <<EOF
#!/bin/sh
case "\$1 \$2" in
  'pr view') cat '$tmp/view' ;;
  'api --paginate') cat '$tmp/files' ;;
  *) echo "stand-in gh: unexpected call: \$*" >&2; exit 1 ;;
esac
EOF
chmod +x "$tmp/bin/gh"
export PATH=$tmp/bin:$PATH

note() { echo "${0##*/}: $*"; }
# write <file> <line>: the file holds that one line.
write() { printf '%s\n' "$2" >"$1"; }

cd "$repo"
git init -q -b main
git config user.name test-verify-merge.sh
git config user.email test-verify-merge@invalid
git config commit.gpgsign false
git config core.hooksPath "$tmp/no-hooks"
# verify-merge.sh fetches origin first.
git remote add origin "$repo"
for file in a.txt b.txt c.txt; do
  write "$file" "the old line of $file"
done
git add a.txt b.txt c.txt
git commit -q -m base
base=$(git rev-parse HEAD)
# The pull request of most cases changes a.txt and b.txt.
git checkout -q -b task
write a.txt 'a.txt of the pull request'
write b.txt 'b.txt of the pull request'
git commit -q -am 'the pull request'
head=$(git rev-parse HEAD)

# first_parent <file> <line> [<file> <line>]...: base with these files written, on a detached HEAD.
first_parent() {
  git checkout -q --detach "$base"
  while (($#)); do
    write "$1" "$2"
    git add -- "$1"
    shift 2
  done
  git commit -q -m 'the integration branch'
}
# merge <head> [<git merge option>]...: merges that pull request head into the checked-out first parent; prints the
# merge.
merge() {
  local pr_head=$1
  shift
  git merge -q --no-ff --no-edit "$@" "$pr_head" >/dev/null
  git rev-parse HEAD
}
# answer <merge> <head> [<second parent GitHub names>]: what the stand-in gh says of pull request #1, whose head that
# is. GitHub lists its files from the merge base, as `gh api …/pulls/<n>/files` does.
answer() {
  echo "MERGED ${3:-$2} $1" >"$tmp/view"
  git diff --name-only "$(git merge-base "$1^1" "$2")" "$2" >"$tmp/files"
}

failures=0
# check <name> <exit> <text>...: runs verify-merge.sh 1 and expects that exit and each text in what it printed; a text
# that starts with ! must be absent.
check() {
  local name=$1 want=$2 status=0 out problem='' text
  shift 2
  out=$(scripts/dev/verify-merge.sh 1 2>&1) || status=$?
  ((status == want)) || problem="exit $status, not $want"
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

first_parent c.txt 'c.txt of the integration branch'
answer "$(merge "$head")" "$head"
check '(1) a merge that changes exactly the pull request files passes' 0 'PASS:' 'changes exactly its 2 files' \
  '(0 more the first parent already held as the head does)'

# The #298 shape: the first parent took b.txt's change through a parallel pull request.
first_parent b.txt 'b.txt of the pull request' c.txt 'c.txt of the integration branch'
answer "$(merge "$head")" "$head"
check '(2) a listed file the first parent already holds as the head does, left unchanged, passes (#299)' 0 'PASS:' \
  'changes exactly its 1 files' '(1 more the first parent already held as the head does)'

# A three-way merge leaves b.txt as both sides hold it; an amended merge commit changes it anyway.
first_parent b.txt 'b.txt of the pull request'
merge "$head" >/dev/null
write b.txt 'b.txt of neither side'
git commit -q -a --amend --no-edit
answer "$(git rev-parse HEAD)" "$head"
check '(3) a listed file the merge changes though the first parent already holds it as the head does fails' 1 \
  'FAIL:' '> b.txt' '!< a.txt' '!PASS:'

# -X ours keeps the first parent's b.txt, dropping the pull request's change to it.
first_parent b.txt 'b.txt of the integration branch'
answer "$(merge "$head" -X ours)" "$head"
check '(4) a listed file the merge leaves unchanged while the first parent differs from the head fails' 1 'FAIL:' \
  '< b.txt' '!< a.txt' '(< a file of the pull request the merge leaves unchanged though the first parent' '!PASS:'

first_parent c.txt 'c.txt of the integration branch'
merge "$head" >/dev/null
write d.txt 'a file outside the pull request'
git add d.txt
git commit -q --amend --no-edit
answer "$(git rev-parse HEAD)" "$head"
check '(5) a file the merge changes outside the pull request fails' 1 'FAIL:' '> d.txt' \
  '> a file the merge changes outside the pull request, or though the first parent already holds it as the head' \
  '!PASS:'

first_parent c.txt 'c.txt of the integration branch'
answer "$(merge "$head")" "$head" "$base"
check '(6) a second parent other than the pull request head fails' 1 'FAIL: merge' \
  "not the pull request's head $base" '!PASS:'

# GitHub lists no file for a pull request whose commits change nothing, and the merge changes none.
git checkout -q -b empty "$base"
git commit -q --allow-empty -m 'a pull request that changes nothing'
empty=$(git rev-parse HEAD)
first_parent c.txt 'c.txt of the integration branch'
answer "$(merge "$empty")" "$empty"
check '(7) a pull request with no files passes' 0 'PASS:' 'changes exactly its 0 files' \
  '(0 more the first parent already held as the head does)' '!fatal'

# Read as a pattern, [ab].txt, which the first parent already holds, would also name a.txt, which the merge changes.
git checkout -q -b pattern "$base"
write '[ab].txt' 'a file named as a pattern'
write a.txt 'a.txt of the pull request'
git add -- '[ab].txt' a.txt
git commit -q -m 'a pull request with a file named as a pattern'
pattern=$(git rev-parse HEAD)
first_parent '[ab].txt' 'a file named as a pattern'
answer "$(merge "$pattern")" "$pattern"
check '(8) a listed file named as a pattern is judged as that one path' 0 'PASS:' 'changes exactly its 1 files' \
  '(1 more the first parent already held as the head does)'

((failures == 0)) || { note "$failures case(s) failed"; exit 1; }
note passed
