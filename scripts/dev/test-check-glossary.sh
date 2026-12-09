#!/usr/bin/env bash
# Tests scripts/check-glossary.sh's check of a glossary term's Thai name written as a JSX text of the web app, in a
# throwaway repository: in #333 the column of Usable and Unusable was headed "สภาพ", the Thai name of a Loan's
# Condition, and only the Standards review found it (#333 retro, decision 7552541275). quality.sh runs it after the
# steps --quick stops at. Each case prints ok, or × with what it saw; the script exits 1 when one failed.
#
#   scripts/dev/test-check-glossary.sh
#
# CHECK_GLOSSARY_UNDER_TEST=<path> tests that copy of check-glossary.sh instead.
set -euo pipefail
cd "$(dirname "$0")/../.."

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
repo=$tmp/repo
mkdir -p "$repo/scripts" "$repo/apps/web/src"
cp "${CHECK_GLOSSARY_UNDER_TEST:-scripts/check-glossary.sh}" "$repo/scripts/check-glossary.sh"
cd "$repo"
git init -q
git config user.name test-check-glossary.sh
git config user.email test-check-glossary@invalid
git config commit.gpgsign false
cat >GLOSSARY.md <<'MD'
**Condition** (สภาพ):
How an Asset was found when lent. It belongs to that moment.
_Avoid_: คืนคลัง

**Usable** (ใช้ต่อได้) and **Unusable** (ใช้ต่อไม่ได้):
Whether what came back can be handed out again.

**Asset** (Asset):
A thing the office keeps.
MD
echo 'export const Page = () => <p>page</p>;' >apps/web/src/Page.tsx
git add -A
git commit -q -m base
base=$(git rev-parse HEAD)

note() { echo "${0##*/}: $*"; }
failures=0
# check <case> <exit status> <text>...: the run's exit status, and texts its output holds. A text that starts with !
# must be absent.
check() {
  local name=$1 want=$2 seen problem='' text
  shift 2
  seen=$(<"$tmp/out")
  ((status == want)) || problem="exit $status, not $want"
  for text in "$@"; do
    if [[ $text == '!'* ]]; then
      [[ $seen != *"${text#!}"* ]] || problem="${problem:+$problem; }\"${text#!}\" is there"
    else
      [[ $seen == *"$text"* ]] || problem="${problem:+$problem; }no \"$text\""
    fi
  done
  if [[ -n $problem ]]; then
    echo "× ${0##*/}: $name: $problem"
    sed 's/^/    /' <<<"$seen"
    failures=$((failures + 1))
  else
    note "ok: $name"
  fi
}
run() {
  status=0
  scripts/check-glossary.sh "$@" >"$tmp/out" 2>&1 || status=$?
}

# Each JSX text that is a term's Thai name is named with its term, the second term of an entry of two included; a
# text that only holds one, a label, a term whose name is not Thai and a line of a .ts file are left out.
cat >apps/web/src/Returns.tsx <<'TSX'
export const Head = () => (
  <tr>
    <th style={headStyle}>สภาพ</th>
    <th> ใช้ต่อไม่ได้ </th>
    <th>{CONDITION_LABEL}</th>
    <td>สภาพดี</td>
    <td>Asset</td>
  </tr>
);
TSX
echo "export const text = '<b>สภาพ</b>';" >apps/web/src/text.ts
git add -A
git commit -q -m 'a JSX text'
run "$base"
check 'a JSX text that is a term'\''s Thai name' 1 \
  'check-glossary: apps/web/src/Returns.tsx: "สภาพ" is the Thai name of Condition in GLOSSARY.md, in: <th style={headStyle}>สภาพ</th>' \
  'check-glossary: apps/web/src/Returns.tsx: "ใช้ต่อไม่ได้" is the Thai name of Unusable in GLOSSARY.md' \
  "a glossary term's Thai name in a JSX text says that term" \
  '!สภาพดี' '!text.ts' '!Thai name of Asset' '!no avoided term'

git rm -q apps/web/src/Returns.tsx
cat >apps/web/src/Returns.tsx <<'TSX'
export const Head = () => (
  <tr>
    <th>{`${USABLE_LABEL}/${UNUSABLE_LABEL}`}</th>
    <td>สภาพดี</td>
  </tr>
);
TSX
git add -A
git commit -q -m 'labels'
run "$(git rev-parse HEAD~1)"
check 'labels and other texts' 0 "and no glossary term's Thai name as a JSX text, added since"

((failures == 0)) || { note "$failures case(s) failed"; exit 1; }
note passed
