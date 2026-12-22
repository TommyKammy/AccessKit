"""Cross-check complete REL-11 or REL-13 samples offline. The candidate decides the HTTP gate."""
import json
import math
import sys
from pathlib import Path


def require(ok, label):
    if not ok:
        raise SystemExit("Evidence mismatch: " + label)


def durations(values, count):
    return (isinstance(values, list) and len(values) == count
            and all(type(x) in (int, float) and math.isfinite(x) and x > 0 for x in values))


def check(report, decision, rel13=False):
    if rel13:
        origin = ('23a07c32fccb500d1ff964e39c59c7893ffd9901',
                  'f2be58c8a626ad4adafcdb7739e0e216f749c9c5', '50956712188')
    else:
        origin = ('80ec071c4ea72ef9b491b4a6c540e0c195deac59',
                  '5a92b602f0af670ae99e703ef4cc54976fb87ae3', '50948659137')
    require((report['candidate']['commit'], report['harness'], report['run']) == origin
            and report['platform'] == 'linux' and report['arch'] == 'x64', 'workflow')
    require(report['complete'] is True and report['parity'] is True
            and report['candidate'] == decision['candidate'] and not decision['missing'], 'coverage')
    # Pair order and candidate inputs are checked by the original CLI before this pass.
    rows = report['series']
    require(len(rows) == 42, 'series count')
    p95 = {}
    total = audits = scans = 0
    longest = 0
    for i, row in enumerate(rows):
        arm, resource, route = row['arm'], row['resource'], row['route']
        key = (row['pair'], arm, resource, route)
        label = 'series ' + str(i + 1)
        warm, n, size = (3, 25, 10) if arm == 'live' else (30, 300, 20)
        width = size if route == 'list' else 1
        issued = warm + n if route == 'list' else 0
        require(row['issued'] == issued and row['retained'] == min(100, issued), label)
        require(key not in p95 and not row['errors'] and row['realPresidio'] is True
                and row['warmup'] == warm and row['attempts'] == n
                and row['audits'] == warm + n and row['analyzer'] == (warm + n) * width
                and len(row['inspections']) == warm + n
                and durations(row['ms'], n) and durations(row['dlpMs'], n), label)
        for j, calls in enumerate(row['inspections']):
            at = label + ' request ' + str(j + 1)
            require(durations(calls, width) and max(calls) <= 300, at)
            longest = max(longest, max(calls))
            if j >= warm:
                span = row['dlpMs'][j - warm]
                require(max(calls) <= span <= row['ms'][j - warm]
                        and (width > 1 or calls[0] == span), at)
        p95[key] = sorted(row['ms'])[(95 * n - 1) // 100]
        total += n
        audits += row['audits']
        scans += row['analyzer']

    require((total, audits, scans) == (7650, 8424, 60096)
            and report['calls'] == {'analyzed': scans + 102, 'anonymized': 0}, 'totals')
    routes = ['list', 'detail', 'patch']
    deltas = []
    for pair in range(4):
        for route in routes:
            a, d = (p95[pair, arm, 'Ticket', route] for arm in 'AD')
            deltas.append(dict(pair=pair, route=route, ms=d-a))
            print(f'| {pair} | {route} | {a:.3f} | {d:.3f} | {d-a:+.3f} |')
    live = []
    for pair in range(1, 4):
        for resource in ['Ticket', 'Project']:
            values = [p95[pair, 'live', resource, route] for route in routes]
            live.extend(dict(key=f'{pair}/live/{resource}/{route}', ms=v)
                        for route, v in zip(routes, values))
            print(f'| {pair} | {resource} | ' + ' | '.join(f'{v:.3f}' for v in values) + ' |')
    require(deltas == decision['deltas'] and live == decision['live'], 'p95 comparisons')
    print(f'{total} timed, {audits} audits, {scans} inspections, longest {longest:.3f} ms')


if __name__ == '__main__':
    require(len(sys.argv) == 2 or (len(sys.argv) == 3 and sys.argv[2] == '--rel-13'), 'arguments')
    folder = Path(sys.argv[1])
    check(json.loads((folder / 'report.json').read_text()),
          json.loads((folder / 'decision.json').read_text()), rel13=len(sys.argv) == 3)
