#!/usr/bin/env bash
# Tests pre-run-files.sh on a throwaway tests/integration with a support helper file (#309 retro, decision 7470430272):
#   (1) a file that holds the pattern is listed;
#   (2) a file that calls a support helper whose body holds it is listed: cancelItem, defined in a factory;
#   (3) a file that calls a helper calling such a helper is listed: cancelTwice calls cancelItem;
#   (4) a file that calls only the factory and another of its helpers is not listed: the factory's body is not the
#       body of the helpers defined in it;
#   (5) a const of a helper's own body (const actor = …) leaves the route line to the helper;
#   (6) a file under support/ is never listed, and a file under a subdirectory is;
#   (7) no match exits 1, and no pattern exits 2.
# quality.sh runs it after the steps --quick stops at. Each case prints ok, or × with what it saw; the script exits 1
# when one failed.
#
#   scripts/dev/test-pre-run-files.sh
set -euo pipefail
cd "$(dirname "$0")/../.."

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
mkdir -p "$tmp/support" "$tmp/nested"
cat >"$tmp/support/request-helpers.ts" <<'TS'
export const requestHelpers = (context: () => Context) => {
  const requestOf = async (id: string) => context().api.get(`/material-requests/${id}`);
  const cancelItem = async (id: string, itemId: string) => {
    const actor = context().requester;
    return context().api.post(actor, `/material-requests/${id}/requested-items/${itemId}/cancel`, {});
  };
  const cancelTwice = async (id: string, itemId: string) => {
    await cancelItem(id, itemId);
    return cancelItem(id, itemId);
  };
  return { requestOf, cancelItem, cancelTwice };
};
TS
echo "await api.post(actor, \`/material-requests/\${id}/cancel\`, {});" >"$tmp/direct.test.ts"
echo "const { cancelItem } = requestHelpers(ctx); await cancelItem(id, itemId);" >"$tmp/helper.test.ts"
echo "const { cancelTwice } = requestHelpers(ctx); await cancelTwice(id, itemId);" >"$tmp/nested/transitive.test.ts"
echo "const { requestOf } = requestHelpers(ctx); await requestOf(id);" >"$tmp/factory-only.test.ts"
echo "await cancelItem(id, itemId);" >"$tmp/support/support-use.test.ts"

failed=0
check() { # <case> <expected> <actual>
  if [ "$2" = "$3" ]; then echo "ok: $1"; else echo "×: $1: expected [$2], saw [$3]"; failed=1; fi
}
listed=$(PRE_RUN_FILES_ROOT=$tmp scripts/dev/pre-run-files.sh '/cancel' | tr '\n' ' ')
expected='tests/integration/direct.test.ts tests/integration/helper.test.ts tests/integration/nested/transitive.test.ts '
check '(1)–(6) the files listed for /cancel' "$expected" "$listed"
listed=$(PRE_RUN_FILES_ROOT=$tmp scripts/dev/pre-run-files.sh 'const actor' | tr '\n' ' ')
check '(5) a const of a body stays in its helper' 'tests/integration/helper.test.ts tests/integration/nested/transitive.test.ts ' "$listed"
status=0; PRE_RUN_FILES_ROOT=$tmp scripts/dev/pre-run-files.sh 'no-such-route' >/dev/null || status=$?
check '(7) no match exits 1' 1 "$status"
status=0; PRE_RUN_FILES_ROOT=$tmp scripts/dev/pre-run-files.sh 2>/dev/null || status=$?
check '(7) no pattern exits 2' 2 "$status"
exit "$failed"
