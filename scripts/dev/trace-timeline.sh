#!/usr/bin/env bash
# Prints a Playwright trace as one timeline, in the trace's own milliseconds (#241 retro). The timeline holds:
#   - the test's browser calls, such as goto, addCookies and each expect, with the time each ended, and its steps;
#   - each failed call or step (✘), with the test runner's message for a failed expect;
#   - the page's requests, each when it was sent (→) and when its response ended (←); a document or a websocket
#     is marked so, and every other one is the page's fetch.
# Session and CSRF values are cut to 6 characters, and query strings stay out. The first line ties the trace's
# milliseconds to the wall clock, for matching a CI log.
#
#   scripts/dev/trace-timeline.sh <trace.zip or its unpacked folder> [--last <n>]
#
#   --last <n>  prints only the last n lines after the first; a failed test's step is at the end.
#
# A Set-Cookie comes with its response's headers, which arrive before the ← line by the body's receive time:
# 0.9 to 1.7 ms for the API's JSON in the traces read for the #241 retro.
# A trace.zip is unpacked next to itself, once. scripts/ci/e2e.sh keeps a failed local run's traces in
# ~/.cache/s2-assets-e2e-failures/<commit>-<UTC>/journeys/<test>/trace.zip, and scripts/dev/ci-failure.sh
# prints each trace of a failed CI run with this script.
# Exits 2 for a usage error or a folder that holds no Playwright trace, and 1 when a trace file cannot be read.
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
plain = lambda text: re.sub(r'\x1b\[[0-9;]*m', '', text)
# A URL's path alone: its query string can carry a value worth keeping out of a log.
path_of = lambda url: urlsplit(url).path if '://' in url else url
lines = []

def read_events(path):
    befores, afters = {}, {}
    for raw in open(path, encoding='utf-8'):
        event = json.loads(raw)
        if event.get('type') == 'before':
            befores[event['callId']] = event
        elif event.get('type') == 'after':
            afters[event['callId']] = event
    return befores, afters

# The browser calls come from the library's trace files.
for path in sorted(glob.glob(folder + '/*.trace')):
    if path.endswith('/test.trace'):
        continue
    befores, afters = read_events(path)
    for call_id, event in befores.items():
        params = event.get('params', {})
        if 'cookies' in params:
            detail = ' '.join(cut(f"{c.get('name')}={c.get('value', '')}") for c in params['cookies'])
        else:
            detail = ' '.join(path_of(str(params['url'])) if key == 'url' else str(params[key])
                              for key in ('url', 'selector', 'expression') if key in params)
        title = event.get('title') or event.get('method', '')
        after = afters.get(call_id, {})
        ended = f" [ended {after['endTime']:.1f}]" if 'endTime' in after else ''
        lines.append((event['startTime'], f"call {title} {detail}".rstrip() + ended))
        # A failed expect is told below, with the test runner's message.
        if after.get('error') and event.get('method') != 'expect':
            lines.append((after['endTime'], f"✘ {title} failed"))

# The test's own steps and expects come from test.trace, on the same clock: an expect on a value has no browser call.
test_trace = folder + '/test.trace'
if glob.glob(test_trace):
    befores, afters = read_events(test_trace)
    for call_id, event in befores.items():
        method, params, title = event.get('method'), event.get('params', {}), event.get('title', '')
        if method == 'test.step' or (method == 'expect' and 'locator' not in params):
            lines.append((event['startTime'], f"step {title}" if method == 'test.step' else f"call {title}"))
        error = afters.get(call_id, {}).get('error')
        if error and method in ('expect', 'test.step'):
            message = ' | '.join(line.strip() for line in plain(error.get('message', '')).splitlines() if line.strip())
            lines.append((afters[call_id]['endTime'], cut(f"✘ {title} failed: {message}")[:240]))

# The page's requests, less the dev server's own files: the ones with a file extension or a Vite path.
first_request = None
for path in glob.glob(folder + '/*.network'):
    for raw in open(path, encoding='utf-8'):
        snapshot = json.loads(raw).get('snapshot', {})
        request, response = snapshot.get('request', {}), snapshot.get('response', {})
        route = urlsplit(request.get('url', '')).path
        if '.' in route.rsplit('/', 1)[-1] or route.startswith(('/@', '/node_modules', '/src/')):
            continue
        start = snapshot.get('_monotonicTime', 0)
        if first_request is None or start < first_request[0]:
            first_request = (start, snapshot.get('startedDateTime', ''))
        kind = snapshot.get('_resourceType', 'fetch')
        what = f"{request.get('method')} {route}" + ('' if kind in ('fetch', 'xhr') else f" ({kind})")
        sent = [f"cookie: {cut(h['value'])}" for h in request.get('headers', []) if h['name'].lower() == 'cookie']
        sent += [f"x-csrf-token: {h['value'][:6]}…" for h in request.get('headers', []) if h['name'].lower() == 'x-csrf-token']
        lines.append((start, f"→ {what} {' '.join(sent)}".rstrip()))
        status = response.get('status', -1)
        got = [f"set-cookie: {cut(h['value']).split(';')[0]}" for h in response.get('headers', []) if h['name'].lower() == 'set-cookie']
        answer = 'no response' if status == -1 else str(status)
        lines.append((start + snapshot.get('time', 0), f"← {answer} {what} {' '.join(got)}".rstrip()))

if first_request:
    print(f"== trace ms {first_request[0]:.1f} is {first_request[1]}")
lines.sort(key=lambda line: line[0])
for at, text in lines[-last:] if last else lines:
    print(f"{at:12.1f}  {text}")
EOF
