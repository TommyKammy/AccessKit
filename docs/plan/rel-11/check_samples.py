"""Cross-check formal HTTP samples offline. The candidate decides the HTTP gate."""
import json
import sys
from pathlib import Path

LEGACY = 'ADR-064-HTTP-1'
PREVIEW = 'ADR-072-HTTP-1'
ORDERS = ('AD', 'AD', 'DA', 'AD')


def require(ok, label):
    if not ok:
        raise SystemExit("Evidence mismatch: " + label)


def duration(x):
    return type(x) in (int, float) and 0 < x <= sys.float_info.max


def durations(values, count):
    return isinstance(values, list) and len(values) == count and all(map(duration, values))


def shape(row):
    warm, n, size = (3, 25, 10) if row['arm'] == 'live' else (30, 300, 20)
    return warm, n, size if row['route'] == 'list' else 1


def consistent(row, j, calls, warm, width):
    if not durations(calls, width):
        return False
    if j < warm:
        return True  # Warmups have no recorded HTTP or DLP interval.
    i = j - warm
    http, spans = row.get('ms'), row.get('dlpMs')
    if not all(isinstance(a, list) and i < len(a) and duration(a[i]) for a in (http, spans)):
        return False
    return max(calls) <= spans[i] <= http[i] and (width > 1 or calls[0] == spans[i])


def inspection_overdue(row):
    # Inspect valid requests even when another request or series is missing.
    if not isinstance(row, dict) or row.get('realPresidio') is not True:
        return False
    pair, arm, resource = row.get('pair'), row.get('arm'), row.get('resource')
    if type(pair) is not int or row.get('route') not in ('list', 'detail', 'patch'):
        return False
    if arm == 'live':
        if pair not in range(1, 4) or resource not in ('Ticket', 'Project'):
            return False
    elif arm not in ('A', 'D') or pair not in range(4) or resource != 'Ticket':
        return False
    warm, n, width = shape(row)
    inspections = row.get('inspections')
    if row.get('warmup') != warm or row.get('attempts') != n or not isinstance(inspections, list):
        return False
    return any(consistent(row, j, calls, warm, width) and max(calls) > 300
               for j, calls in enumerate(inspections[:warm + n]))


def check(report, decision, rel13=False, origin=None, protocol=LEGACY):
    require(report['protocol'] == protocol, 'protocol')
    if origin is None and rel13:
        origin = ('23a07c32fccb500d1ff964e39c59c7893ffd9901',
                  'f2be58c8a626ad4adafcdb7739e0e216f749c9c5', '50956712188')
    elif origin is None:
        origin = ('80ec071c4ea72ef9b491b4a6c540e0c195deac59',
                  '5a92b602f0af670ae99e703ef4cc54976fb87ae3', '50948659137')
    require((report['candidate']['commit'], report['harness'], report['run']) == origin
            and report['platform'] == 'linux' and report['arch'] == 'x64', 'workflow')
    require(report['complete'] is True and report['parity'] is True
            and report['candidate'] == decision['candidate'] and not decision['missing'], 'coverage')
    # Pair order and candidate inputs are checked by the original CLI before this pass.
    rows = report['series']
    require(len(rows) == 42, 'series count')
    if protocol == PREVIEW:
        runs = [(pair, arm, 'Ticket') for pair, order in enumerate(ORDERS) for arm in order]
        runs += [(pair, 'live', res) for pair in range(1, 4) for res in ('Ticket', 'Project')]
        expected = [(pair, arm, res, route) for pair, arm, res in runs
                    for route in ('list', 'detail', 'patch')]
        require([(r['pair'], r['arm'], r['resource'], r['route']) for r in rows] == expected,
                'series order')
    p95 = {}
    total = audits = scans = 0
    longest = 0
    for i, row in enumerate(rows):
        arm, resource, route = row['arm'], row['resource'], row['route']
        key = (row['pair'], arm, resource, route)
        label = 'series ' + str(i + 1)
        warm, n, width = shape(row)
        issued = warm + n if route == 'list' else 0
        require(row['issued'] == issued and row['retained'] == min(100, issued), label)
        require(key not in p95 and not row['errors'] and row['realPresidio'] is True
                and row['warmup'] == warm and row['attempts'] == n
                and row['audits'] == warm + n and row['analyzer'] == (warm + n) * width
                and len(row['inspections']) == warm + n
                and durations(row['ms'], n) and durations(row['dlpMs'], n), label)
        for j, calls in enumerate(row['inspections']):
            at = label + ' request ' + str(j + 1)
            require(consistent(row, j, calls, warm, width) and max(calls) <= 300, at)
            longest = max(longest, max(calls))
        p95[key] = sorted(row['ms'])[(95 * n - 1) // 100]
        total += n
        audits += row['audits']
        scans += row['analyzer']

    require((total, audits, scans) == (7650, 8424, 60096)
            and report['calls'] == {'analyzed': scans + 102, 'anonymized': 0}, 'totals')
    routes = ['list', 'detail', 'patch']
    deltas, disclosures = [], []
    for pair in range(4):
        for route in routes:
            a, d = (p95[pair, arm, 'Ticket', route] for arm in 'AD')
            deltas.append(dict(pair=pair, route=route, ms=d-a))
            if protocol == PREVIEW and route == 'list' and d-a > 5:
                disclosures.append(dict(pair=pair, order=ORDERS[pair], aP95=a, dP95=d, ms=d-a))
            print(f'| {pair} | {route} | {a:.3f} | {d:.3f} | {d-a:+.3f} |')
    live = []
    for pair in range(1, 4):
        for resource in ['Ticket', 'Project']:
            values = [p95[pair, 'live', resource, route] for route in routes]
            live.extend(dict(key=f'{pair}/live/{resource}/{route}', ms=v)
                        for route, v in zip(routes, values))
            print(f'| {pair} | {resource} | ' + ' | '.join(f'{v:.3f}' for v in values) + ' |')
    require(deltas == decision['deltas'] and live == decision['live'], 'p95 comparisons')
    if protocol == PREVIEW:
        # Recompute from raw samples before allowing the job to publish a GO.
        failed = ['/'.join(map(str, key)) for key, ms in p95.items() if key[1] != 'A' and ms > 300]
        failed.extend(f"{item['pair']}/{item['route']}" for item in deltas
                      if item['ms'] > (10 if item['route'] == 'list' else 5))
        print(f'Ticket list (20) above +5 ms: {len(disclosures)}')
        for item in disclosures:
            print('pair {pair} {order} A={aP95} ms D={dP95} ms delta=+{ms} ms'.format(**item))
    print(f'{total} timed, {audits} audits, {scans} inspections, longest {longest:.3f} ms')
    if protocol == PREVIEW:
        return failed, disclosures


def workflow(folder, origin, status, protocol=LEGACY):
    # Read the Git/Actions identity supplied by the job, never infer it from the report.
    primary = 'INCOMPLETE'
    complete = overdue = limit_exceeded = False
    try:
        report = json.loads((folder / 'report.json').read_text())
        decision = json.loads((folder / 'decision.json').read_text())
        require((report['candidate']['commit'], report['harness'], report['run']) == origin
                and report['candidate'] == decision['candidate']
                and report['platform'] == 'linux' and report['arch'] == 'x64', 'workflow')
        require(status in ('0', '1', '2') and decision['decision'] ==
                {'0': 'GO', '1': 'NO-GO', '2': 'INCOMPLETE'}[status], 'primary status')
        require(protocol in (LEGACY, PREVIEW) and report['protocol'] == protocol
                and (decision.get('protocol') == protocol if protocol == PREVIEW else 'protocol' not in decision)
                and report['timeoutMs'] == 300
                and report['node'] == '26.13.0' and report['pg'] == '17.12'
                and report['pnpm'] == '12.23.0' and isinstance(report['series'], list), 'conditions')
        primary = decision['decision']
        overdue = any(inspection_overdue(row) for row in report['series'])
        comparisons = check(report, decision, origin=origin, protocol=protocol)
        if protocol == PREVIEW:
            failed, disclosures = comparisons
            # A contradictory decision cannot erase a violation established from complete samples.
            limit_exceeded = bool(failed)
            require(decision['failed'] == failed and primary == ('NO-GO' if failed else 'GO'),
                    'HTTP limits')
            require(decision['listOverTarget'] == disclosures, 'list disclosures')
        complete = True
    except SystemExit as error:
        print(error)
    except (OSError, ValueError, KeyError, TypeError, IndexError, OverflowError) as error:
        print('Missing or malformed evidence', type(error).__name__)
    verdict = ('NO-GO' if primary == 'NO-GO' or overdue or limit_exceeded else
               'GO' if complete and primary == 'GO' else 'INCOMPLETE')
    gate = dict(decision=verdict, primary=primary, samplesVerified=complete,
                inspectionOverDeadline=overdue)
    if protocol == PREVIEW:
        gate.update(protocol=protocol, listOverTarget=disclosures if complete else None)
    result = json.dumps(gate)
    (folder / 'gate.json').write_text(result + '\n')
    print(result)
    return {'GO': 0, 'NO-GO': 1, 'INCOMPLETE': 2}[verdict]


if __name__ == '__main__':
    if len(sys.argv) == 7 and sys.argv[2] in ('--workflow', '--workflow-072'):
        protocol = PREVIEW if sys.argv[2] == '--workflow-072' else LEGACY
        raise SystemExit(workflow(Path(sys.argv[1]), tuple(sys.argv[3:6]), sys.argv[6], protocol))
    require(len(sys.argv) == 2 or (len(sys.argv) == 3 and sys.argv[2] == '--rel-13'), 'arguments')
    folder = Path(sys.argv[1])
    check(json.loads((folder / 'report.json').read_text()),
          json.loads((folder / 'decision.json').read_text()), rel13=len(sys.argv) == 3)
