#!/usr/bin/env bash
# Lists the integration files of the pre-run (CLAUDE.md, Checks) for the routes and response fields a change touches.
#
#   scripts/dev/pre-run-files.sh <pattern>...
#
# Each <pattern> is an extended regular expression, as grep -E reads it, such as '/cancel' or 'can_cancel'. A file is
# listed when it holds a pattern, or calls a helper of tests/integration/support whose body holds one: a helper is a
# function defined there (const, let or function), its body the lines up to the next definition at its indent or less,
# and a helper that calls such a helper holds the pattern too. In #309 a grep of the route missed two files that
# Cancelled through material-request-helpers.ts's cancelItem and cancelRequest (review P1, retro decision 7470430272).
#
# A pattern in a file of apps/api/src/services (import and comment lines aside), such as a response field a read
# service builds, also lists the files that call a GET route of each route file importing that service directly: the
# script adds those paths as patterns and names them on stderr. In #310 a pattern of the changed field missed a test
# that read the Stock Material whole through materialOf (all.sh, retro decision 7484981048).
#
# It prints one path per line as scripts/ci/integration.sh reads them, tests/integration/<file>, so the list can be
# passed on whole: scripts/ci/integration.sh $(scripts/dev/pre-run-files.sh '/cancel' can_cancel). It exits 1 when no
# file matches, and 2 with no pattern.
#
# PRE_RUN_FILES_ROOT=<dir> reads that directory in place of apps/api/tests/integration, and PRE_RUN_FILES_SRC=<dir> in
# place of apps/api/src, for the script's own test.
set -euo pipefail
cd "$(dirname "$0")/../.."

if [ "$#" -eq 0 ]; then
  sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//' >&2
  exit 2
fi

root=${PRE_RUN_FILES_ROOT:-apps/api/tests/integration}
src=${PRE_RUN_FILES_SRC:-apps/api/src}
python3 -I - "$root" "$src" "$@" <<'PY'
import os, re, sys

root, src, patterns = sys.argv[1], sys.argv[2], [re.compile(p) for p in sys.argv[3:]]
support = os.path.join(root, 'support')
DEFINITION = re.compile(r'^(\s*)(?:export\s+)?(?:const|let|(?:async\s+)?function)\s+([A-Za-z_$][\w$]*)')
NOT_CODE = re.compile(r'^\s*(?:import\b|//|/?\*)|\bfrom\s+[\'"]')
GET = re.compile(r'\.get\(\s*([\'"`])(/[^\'"`]*)\1')

def ts_files(directory):
    return sorted(f for f in os.listdir(directory) if f.endswith('.ts')) if os.path.isdir(directory) else []

def path_pattern(path):
    """'/stock-materials/:id' as a test writes it, `/stock-materials/${id}`, ended by a quote, a backtick or a '?'."""
    segments = [r'[^/`\'"?]+' if segment.startswith(':') else re.escape(segment) for segment in path.split('/')]
    return re.compile('/'.join(segments) + r'(?=[`\'"?])')

services, routes = os.path.join(src, 'services'), os.path.join(src, 'routes')
holders = [f[:-3] for f in ts_files(services)
           if any(p.search(line) for p in patterns
                  for line in open(os.path.join(services, f), encoding='utf-8') if not NOT_CODE.search(line))]
added = []
for file in ts_files(routes):
    text = open(os.path.join(routes, file), encoding='utf-8').read()
    read = [name for name in holders if re.search(r'from\s+[\'"]\.\./services/' + re.escape(name) + r'(?:\.ts)?[\'"]', text)]
    paths = [found.group(2) for found in GET.finditer(text)]
    if read and paths:
        print(f'pre-run-files.sh: routes/{file} imports {", ".join(read)}; added GET {" ".join(paths)}', file=sys.stderr)
        added.extend(paths)
patterns += [path_pattern(path) for path in dict.fromkeys(added)]

def helpers(path):
    """(name, body lines) for each function defined in a support file; a nested one is its own helper."""
    lines = open(path, encoding='utf-8').read().split('\n')
    starts = []
    for number, line in enumerate(lines):
        found = DEFINITION.match(line)
        if found and ('=>' in line or 'function' in line):
            starts.append((number, len(found.group(1)), found.group(2)))
    out = []
    for k, (number, indent, name) in enumerate(starts):
        end = next((later for later, later_indent, _ in starts[k + 1:] if later_indent <= indent), len(lines))
        # The innermost helper owns a line: lines of a nested helper are left out of the one around it.
        nested = [(later, next((x for x, xi, _ in starts[j + 1:] if xi <= li), end))
                  for j, (later, li, _) in enumerate(starts) if number < later < end and li > indent]
        own = [line for i, line in enumerate(lines[number:end], number) if not any(a <= i < b for a, b in nested)]
        out.append((name, own))
    return out

bodies = []
if os.path.isdir(support):
    for file in sorted(os.listdir(support)):
        if file.endswith('.ts'):
            bodies.extend(helpers(os.path.join(support, file)))

matched = {name for name, body in bodies if any(p.search(line) for p in patterns for line in body)}
while True:
    calls = re.compile(r'\b(?:' + '|'.join(map(re.escape, sorted(matched))) + r')\(') if matched else None
    more = {name for name, body in bodies if calls and name not in matched and any(calls.search(line) for line in body)}
    if not more:
        break
    matched |= more

listed = []
for directory, subdirs, files in os.walk(root):
    subdirs[:] = sorted(d for d in subdirs if os.path.join(directory, d) != support)
    for file in sorted(files):
        if not file.endswith('.test.ts'):
            continue
        path = os.path.join(directory, file)
        text = open(path, encoding='utf-8').read()
        if any(p.search(text) for p in patterns) or (calls and calls.search(text)):
            listed.append(os.path.relpath(path, root))
for path in sorted(listed):
    print(f'tests/integration/{path}')
sys.exit(0 if listed else 1)
PY
