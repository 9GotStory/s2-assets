#!/usr/bin/env bash
# Fails when a line added to the application source uses a term that GLOSSARY.md avoids, such as a
# name like "ReferenceContext" or a label like "โอนย้าย", or when the web app exports a new *_LABEL
# whose text GLOSSARY.md does not hold, or when a JSX text of the web app is a glossary term's Thai name, which says
# that term's concept (#333 retro). Only lines added between <base> and <head> are checked, and a
# name or path that already exists at <base> stays usable.
#
#   scripts/check-glossary.sh <base> [<head>]      (head defaults to HEAD; CI passes HEAD^1)
set -euo pipefail
base=${1:?usage: scripts/check-glossary.sh <base> [<head>]}
head=${2:-HEAD}
cd "$(dirname "$0")/.."

SOURCE=(':(glob)apps/*/src/**' ':(glob)packages/*/src/**')

# Only committed lines are checked: a change still in the working tree passes unseen.
if [[ $head == HEAD ]] && [[ -n $(git status --porcelain -- "${SOURCE[@]}") ]]; then
  echo "check-glossary: tree dirty: checks committed changes only; commit first to check the rest" >&2
fi

# Avoided terms that are also everyday words in code, or preferred terms elsewhere in the
# glossary. A review judges these. "โอน" is part of the acquisition method "รับโอน".
GENERIC='^(edit|delete|reassignment|error|invalid event|owner|ownership|user|ผู้ใช้งาน|custodian|created at|responsible person|ผู้รับผิดชอบ|โอน)$'

terms=()
while IFS= read -r term; do
  term=$(sed -E 's/\(.*\)//; s/^[[:space:]]+//; s/[[:space:]]+$//' <<<"$term")
  [[ -n $term ]] || continue
  grep -qiE "$GENERIC" <<<"$term" && continue
  terms+=("$(sed -E 's/[[:space:]]+/[ _-]?/g' <<<"$term")")
done < <(sed -n 's/^_Avoid_: //p' GLOSSARY.md | tr ',' '\n')
((${#terms[@]})) || { echo "check-glossary: no _Avoid_ terms found in GLOSSARY.md" >&2; exit 1; }
token="[A-Za-z0-9_./-]*($(IFS='|'; echo "${terms[*]}"))[A-Za-z0-9_]*"

base_paths=$(git ls-tree -r --name-only "$base")
exists_at_base() {
  git grep -qF -e "$1" "$base" -- "${SOURCE[@]}" || grep -qF -- "$1" <<<"$base_paths"
}

found=0
file=
while IFS= read -r line; do
  case $line in
    '+++ b/'*) file=${line#+++ b/}; continue ;;
    '+++ '*) continue ;;
    +*) ;;
    *) continue ;;
  esac
  while IFS= read -r hit; do
    [[ -n $hit ]] || continue
    # A phrase with a space is prose, checked every time; a name may already exist.
    if [[ $hit != *' '* ]] && exists_at_base "$hit"; then
      continue
    fi
    echo "check-glossary: $file: \"$hit\" in: ${line:1:160}"
    found=1
  done < <(grep -oiE -- "$token" <<<"${line:1}" || true)
done < <(git diff --no-color --unified=0 "$base...$head" -- "${SOURCE[@]}")

# A *_LABEL exported from the web app is text a user sees, such as a status, an action or a filter: a new one
# needs its GLOSSARY.md entry in the same change (CODING_STANDARDS, "Each name says its concept in the
# glossary's words"). A label that names no new concept is exempt by a comment on the line before it,
# `// glossary: no entry — <why>`, whose reason either says it is "a form field" or names, as "<term> (<Term>)",
# a GLOSSARY.md term the label is made of: "เพิ่มยี่ห้อ" is made of "ยี่ห้อ (Brand)". A new action or filter such
# as "แก้ไขข้อมูลอื่น" contains no such term, so it gets its entry (#179).
label_pattern="^export const [A-Z0-9_]+_LABEL = '([^']+)'"
exemption='// glossary: no entry — '
glossary=$(git show "$head:GLOSSARY.md")
unlisted=0
# Whether the exemption `reason` holds for the label `text`.
exempts() {
  local reason=$1 text=$2 term
  [[ $reason == *'a form field'* ]] && return 0
  while IFS= read -r term; do
    term=${term% (*}
    [[ -n $term && $text == *"$term"* ]] && grep -qF -- "($term)" <<<"$glossary" && return 0
  done < <(grep -oE -- '[^[:space:]()]+ \([A-Z][^)]*\)' <<<"$reason" || true)
  return 1
}
prev=
file=
while IFS= read -r line; do
  case $line in
    '+++ b/'*) file=${line#+++ b/}; prev=; continue ;;
    '--- '*|'+++ '*|'@@'*) prev=; continue ;;
  esac
  if [[ $line == +* && ${line:1} =~ $label_pattern ]]; then
    text=${BASH_REMATCH[1]}
    if grep -qF -- "$text" <<<"$glossary"; then
      :
    elif [[ $prev != *"$exemption"* ]]; then
      echo "check-glossary: $file: label \"$text\" has no GLOSSARY.md entry, in: ${line:1:160}"
      unlisted=1
    elif ! exempts "${prev#*"$exemption"}" "$text"; then
      echo "check-glossary: $file: label \"$text\" is exempt, but its reason names no GLOSSARY.md term the label is made of, in: ${prev:1:160}"
      unlisted=1
    fi
  fi
  prev=$line
done < <(git diff --no-color --unified=1 "$base...$head" -- ':(glob)apps/web/src/**')

# A JSX text of the web app that is a glossary term's Thai name says that term's concept: in #333 the column of Usable
# and Unusable was headed "สภาพ", the Thai name of a Loan's Condition, and only the Standards review found it (#333
# retro, decision 7552541275). Each such text added is named with its term.
literals=$(git diff --no-color --unified=0 "$base...$head" -- ':(glob)apps/web/src/**/*.tsx' | python3 -I -c '
import re, sys
names = {}
for term, thai in re.findall(r"\*\*([^*]+)\*\* \(([^)]+)\)", sys.argv[1]):
    if re.search("[฀-๿]", thai):
        names.setdefault(thai.strip(), term)
file = None
for line in sys.stdin:
    if line.startswith("+++ b/"):
        file = line[6:].rstrip("\n")
    elif line.startswith("+"):
        for text in re.findall(r">([^<>{}]+)<", line[1:]):
            if text.strip() in names:
                print(f"check-glossary: {file}: \"{text.strip()}\" is the Thai name of {names[text.strip()]} in GLOSSARY.md, in: {line[1:161].strip()}")
' "$glossary")
if [[ -n $literals ]]; then
  echo "$literals"
fi

if ((found)); then
  echo "check-glossary: use the GLOSSARY.md term instead; a name that exists at $base stays usable." >&2
fi
if [[ -n $literals ]]; then
  echo "check-glossary: a glossary term's Thai name in a JSX text says that term: write it through the term's *_LABEL, or use the words of the concept the text means." >&2
fi
if ((unlisted)); then
  echo "check-glossary: add the term to GLOSSARY.md; a label that names no new concept takes \`// glossary: no entry — <why>\` on the line before, naming the term it is made of as \"<term> (<Term>)\", or saying \"a form field\"." >&2
fi
if ((found || unlisted)) || [[ -n $literals ]]; then
  exit 1
fi
echo "check-glossary: no avoided term, no label missing from GLOSSARY.md, and no glossary term's Thai name as a JSX text, added since $base"
