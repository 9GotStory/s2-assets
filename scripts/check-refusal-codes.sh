#!/usr/bin/env bash
# Fails when no integration test names, as '<CODE>', a code the API refuses a material write with. The typecheck holds
# each code to its Thai text, not to a test: in #367 the review found two with none (#367 retro, decision 8028261936).
# A code that no request can cause is exempt below, with why.
#
# The codes are the fields of ReasonFigures in apps/web/src/components/refusalText.ts, one a line: the typecheck of
# apps/web/tests/e2e/support/refusal-reasons.ts fails while it lacks a code of the API's RefusalReason.
# It reads the names alone: a code one route's tests assert passes, whichever other routes send it untested.
#
#   scripts/check-refusal-codes.sh
set -euo pipefail
cd "$(dirname "$0")/.."

CODES=apps/web/src/components/refusalText.ts
TESTS=apps/api/tests/integration

declare -A EXEMPT=(
  [UNKNOWN_UNIT]="a Unit its Stock Material lacks is refused before the quantity is read, and no Unit of a Stock Material is removed"
)

codes=$(sed -n '/^interface ReasonFigures {/,/^}/p' "$CODES" | sed -nE 's/^  ([A-Z][A-Z_]+):.*/\1/p')
[[ -n $codes ]] || { echo "check-refusal-codes: no code of ReasonFigures found in $CODES" >&2; exit 1; }

status=0
declare -A known=()
while IFS= read -r code; do
  known[$code]=1
  asserted=false
  grep -rqF --include='*.ts' "'$code'" "$TESTS" && asserted=true
  if [[ -n ${EXEMPT[$code]-} ]]; then
    ! $asserted || { echo "check-refusal-codes: $code is exempt, but $TESTS names it: take it out of EXEMPT" >&2; status=1; }
  elif ! $asserted; then
    echo "check-refusal-codes: no test in $TESTS names '$code': assert it over HTTP, or exempt it with why no request causes it" >&2
    status=1
  fi
done <<<"$codes"
for code in "${!EXEMPT[@]}"; do
  [[ -n ${known[$code]-} ]] || { echo "check-refusal-codes: $code is exempt, but no longer a code: take it out of EXEMPT" >&2; status=1; }
done
((status == 0)) && echo "check-refusal-codes: each of the ${#known[@]} refusal codes is named by an integration test or exempt"
exit "$status"
