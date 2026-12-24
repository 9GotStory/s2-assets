#!/usr/bin/env bash
# Tests pre-run-files.sh on a throwaway tests/integration with a support helper file (#309 retro, decision 7470430272):
#   (1) a file that holds the pattern is listed;
#   (2) a file that calls a support helper whose body holds it is listed: cancelItem, defined in a factory;
#   (3) a file that calls a helper calling such a helper is listed: cancelTwice calls cancelItem;
#   (4) a file that calls only the factory and another of its helpers is not listed: the factory's body is not the
#       body of the helpers defined in it;
#   (5) a const of a helper's own body (const actor = …) leaves the route line to the helper;
#   (6) a file under support/ is never listed, and a file under a subdirectory is;
#   (7) no match exits 1, and no pattern exits 2;
#   (8) a pattern in a code line of a service lists the files that call a GET route of a route file importing that
#       service, through a helper too, and stderr names the paths added; a route the file does not declare as GET, and
#       a route file that does not import the service, add nothing (#310 retro, decision 7484981048);
#   (9) a pattern only in a service's comment or import line adds no route;
#   (10) a call counts by the support file the caller imports: a helper of the same name in another support file is not
#       listed, and one reached through an imported support file is (#341 retro, decision 8012877045).
# quality.sh runs it after the steps --quick stops at. Each case prints ok, or × with what it saw; the script exits 1
# when one failed.
#
#   scripts/dev/test-pre-run-files.sh
set -euo pipefail
cd "$(dirname "$0")/../.."

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
mkdir -p "$tmp/support" "$tmp/nested" "$tmp/src/services" "$tmp/src/routes"
export PRE_RUN_FILES_SRC=$tmp/src
cat >"$tmp/src/services/item-read.service.ts" <<'TS'
import { unitOf } from './import_only.ts';
// comment_only is named here alone.
export const itemRead = (row: Row) => ({ id: row.id, allowed_count: row.count });
TS
cat >"$tmp/src/routes/item.routes.ts" <<'TS'
import type { ItemRead } from '../services/item-read.service.ts';
export const itemRoutes = (fastify: Fastify) => {
  fastify.get('/stock-items/:id', async () => read());
  fastify.get(
    '/stock-items',
    async () => list(),
  );
  fastify.post('/stock-items/:id/moves', async () => move());
};
TS
cat >"$tmp/src/routes/other.routes.ts" <<'TS'
import type { Other } from '../services/other.service.ts';
export const otherRoutes = (fastify: Fastify) => { fastify.get('/others/:id', async () => other()); };
TS
cat >"$tmp/support/item-helpers.ts" <<'TS'
export const itemOf = async (id: string) => (await api.get(viewer, `/stock-items/${id}`)).json();
TS
echo "import { itemOf } from './support/item-helpers.ts'; const page = await itemOf(itemId); expect(page).toEqual(before);" >"$tmp/whole-read.test.ts"
echo "const listed = (await api.get(viewer, '/stock-items?limit=100')).json();" >"$tmp/list-read.test.ts"
echo "await api.post(manager, \`/stock-items/\${id}/moves\`, {});" >"$tmp/write-only.test.ts"
echo "await api.get(viewer, \`/others/\${id}\`);" >"$tmp/other-read.test.ts"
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
requests="import { requestHelpers } from './support/request-helpers.ts';"
echo "$requests const { cancelItem } = requestHelpers(ctx); await cancelItem(id, itemId);" >"$tmp/helper.test.ts"
echo "${requests/.\//../} const { cancelTwice } = requestHelpers(ctx); await cancelTwice(id, itemId);" >"$tmp/nested/transitive.test.ts"
echo "$requests const { requestOf } = requestHelpers(ctx); await requestOf(id);" >"$tmp/factory-only.test.ts"
echo "$requests await cancelItem(id, itemId);" >"$tmp/support/support-use.test.ts"
# (10) loan-helpers.ts has a cancelItem of its own; office-helpers.ts hands on the one of request-helpers.ts.
cat >"$tmp/support/loan-helpers.ts" <<'TS'
export const cancelItem = async (id: string) => api.post(officer, `/loans/${id}/return`, {});
TS
cat >"$tmp/support/office-helpers.ts" <<'TS'
import { requestHelpers } from './request-helpers.ts';
export const officeHelpers = (ctx: () => Context) => ({ ...requestHelpers(ctx) });
TS
echo "import { cancelItem } from './support/loan-helpers.ts'; await cancelItem(id);" >"$tmp/same-name.test.ts"
echo "import { officeHelpers } from './support/office-helpers.ts'; const { cancelItem } = officeHelpers(ctx); await cancelItem(id, itemId);" >"$tmp/handed-on.test.ts"

failed=0
check() { # <case> <expected> <actual>
  if [ "$2" = "$3" ]; then echo "ok: $1"; else echo "×: $1: expected [$2], saw [$3]"; failed=1; fi
}
listed=$(PRE_RUN_FILES_ROOT=$tmp scripts/dev/pre-run-files.sh '/cancel' | tr '\n' ' ')
expected='tests/integration/direct.test.ts tests/integration/handed-on.test.ts tests/integration/helper.test.ts tests/integration/nested/transitive.test.ts '
check '(1)–(6), (10) the files listed for /cancel' "$expected" "$listed"
listed=$(PRE_RUN_FILES_ROOT=$tmp scripts/dev/pre-run-files.sh 'const actor' | tr '\n' ' ')
check '(5) a const of a body stays in its helper' 'tests/integration/handed-on.test.ts tests/integration/helper.test.ts tests/integration/nested/transitive.test.ts ' "$listed"
status=0; PRE_RUN_FILES_ROOT=$tmp scripts/dev/pre-run-files.sh 'no-such-route' >/dev/null || status=$?
check '(7) no match exits 1' 1 "$status"
status=0; PRE_RUN_FILES_ROOT=$tmp scripts/dev/pre-run-files.sh 2>/dev/null || status=$?
check '(7) no pattern exits 2' 2 "$status"
listed=$( (PRE_RUN_FILES_ROOT=$tmp scripts/dev/pre-run-files.sh allowed_count 2>"$tmp/stderr" || true) | tr '\n' ' ')
check '(8) a service field lists the callers of its GET routes' 'tests/integration/list-read.test.ts tests/integration/whole-read.test.ts ' "$listed"
check '(8) stderr names the paths added' 'pre-run-files.sh: routes/item.routes.ts imports item-read.service; added GET /stock-items/:id /stock-items' "$(cat "$tmp/stderr")"
for pattern in comment_only import_only; do
  status=0; PRE_RUN_FILES_ROOT=$tmp scripts/dev/pre-run-files.sh "$pattern" >/dev/null 2>&1 || status=$?
  check "(9) $pattern adds no route" 1 "$status"
done
exit "$failed"
