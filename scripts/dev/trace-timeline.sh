#!/usr/bin/env bash
# Prints a Playwright trace as one timeline, in the trace's own milliseconds (#241 retro). The timeline holds:
#   - the test's browser calls, such as goto, addCookies and each expect, and which of them failed (✘);
#   - the page's API requests, each when it was sent (→) and when its response ended (←).
# Session and CSRF values are cut to 6 characters.
#
#   scripts/dev/trace-timeline.sh <trace.zip or its unpacked folder> [--last <n>]
#
#   --last <n>  prints only the last n lines; a failed test's step is at the end.
#
# A response's Set-Cookie takes effect when the response ends, so a cookie question is read against the ← lines.
# A trace.zip is unpacked next to itself, once. scripts/ci/e2e.sh keeps a failed local run's traces in
# ~/.cache/s2-assets-e2e-failures/<commit>-<UTC>/journeys/<test>/trace.zip, and scripts/dev/ci-failure.sh
# prints each trace of a failed CI run with this script.
# Exits 2 for a usage error.
set -euo pipefail

note() { echo "${0##*/}: $*" >&2; }
usage() {
  note 'usage: trace-timeline.sh <trace.zip or its unpacked folder> [--last <n>]'
  exit 2
}

(($# == 1 || $# == 3)) || usage
trace=$1
last=0
if (($# == 3)); then
  [[ $2 == --last && $3 =~ ^[1-9][0-9]*$ ]] || usage
  last=$3
fi
if [[ -f $trace && $trace == *.zip ]]; then
  folder=${trace%.zip}
  [[ -d $folder ]] || unzip -oq "$trace" -d "$folder"
elif [[ -d $trace ]]; then
  folder=$trace
else
  usage
fi
compgen -G "$folder/*.network" >/dev/null || { note "$folder holds no *.network file, so it is no Playwright trace"; exit 2; }

python3 -I - "$folder" "$last" <<'EOF'
import glob, json, re, sys
from urllib.parse import urlsplit

folder, last = sys.argv[1], int(sys.argv[2])
cut = lambda value: re.sub(r'=([^;=\s]{6})[^;\s]*', r'=\1…', value)
lines = []

# The browser calls come from the library's trace files; test.trace repeats them as the runner's steps.
for path in sorted(glob.glob(folder + '/*.trace')):
    if path.endswith('/test.trace'):
        continue
    titles = {}
    for raw in open(path, encoding='utf-8'):
        event = json.loads(raw)
        if event.get('type') == 'before':
            params = event.get('params', {})
            if 'cookies' in params:
                detail = ' '.join(cut(f"{c.get('name')}={c.get('value', '')}") for c in params['cookies'])
            else:
                detail = ' '.join(str(params[key]) for key in ('url', 'selector', 'expression') if key in params)
            titles[event['callId']] = event.get('title') or event.get('method', '')
            lines.append((event['startTime'], f"call {titles[event['callId']]} {detail}".rstrip()))
        elif event.get('type') == 'after' and event.get('error'):
            lines.append((event['endTime'], f"✘ {titles.get(event['callId'], 'call')} failed"))

# The page's API requests: no file extension and none of the dev server's own paths. The query string stays out.
for path in glob.glob(folder + '/*.network'):
    for raw in open(path, encoding='utf-8'):
        snapshot = json.loads(raw).get('snapshot', {})
        request, response = snapshot.get('request', {}), snapshot.get('response', {})
        route = urlsplit(request.get('url', '')).path
        if '.' in route.rsplit('/', 1)[-1] or route.startswith(('/@', '/node_modules', '/src/')):
            continue
        sent = [f"cookie: {cut(h['value'])}" for h in request.get('headers', []) if h['name'].lower() == 'cookie']
        sent += [f"x-csrf-token: {h['value'][:6]}…" for h in request.get('headers', []) if h['name'].lower() == 'x-csrf-token']
        start = snapshot.get('_monotonicTime', 0)
        status = response.get('status', -1)
        if status == -1:
            lines.append((start, f"→ {request.get('method')} {route} (no response recorded) {' '.join(sent)}".rstrip()))
            continue
        got = [f"set-cookie: {cut(h['value']).split(';')[0]}" for h in response.get('headers', []) if h['name'].lower() == 'set-cookie']
        lines.append((start, f"→ {request.get('method')} {route} {' '.join(sent)}".rstrip()))
        lines.append((start + snapshot.get('time', 0), f"← {status} {request.get('method')} {route} {' '.join(got)}".rstrip()))

lines.sort(key=lambda line: line[0])
for at, text in lines[-last:] if last else lines:
    print(f"{at:12.1f}  {text}")
EOF
