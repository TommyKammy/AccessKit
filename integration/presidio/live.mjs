// Real local services, synthetic English only. Aggregate counters only, never detector output.
import assert from 'node:assert/strict';
import { compileDlpProfile, createScanner } from '@accesskit-js/dlp';
import { fixedDetectors } from '../../examples/reference-host/src/dlp.mjs';
import { newPresidioFixture } from './fixture.mjs';
import { presidioDetector, ticketProvider } from '../../examples/reference-host/test/presidio-detector.mjs';
import { fixture } from '../../examples/reference-host/test/detail-fixture.mjs';

const services = newPresidioFixture();
const cases = [
  ['PERSON', 'Contact ', 'Alice Johnson', 'person.name'],
  ['EMAIL_ADDRESS', '📦 Contact ', 'accesskit.ready@example.com', 'contact.email'],
  ['PHONE_NUMBER', 'Call ', '+1-202-555-0147', 'contact.phone'],
];

try {
  const { config, calls } = services.start();
  for (const [type, prefix, match, classification] of cases) {
    const { port } = presidioDetector({ ...config, entities: [type] });
    const inspect = text => port.detect(text, { direction: 'output', profileId: 'english' }, AbortSignal.timeout(1000));
    const found = await inspect(prefix + match);
    assert.equal(found.status, 'ok');
    assert.equal(found.findings.length, 1);
    const [f] = found.findings;
    assert.equal(f.classification, classification);
    assert.ok(f.start === prefix.length && f.end === prefix.length + match.length);
    const clean = await inspect('Repair ticket 1');
    assert.deepEqual(clean, { status: 'ok', findings: [] });
  }
  assert.deepEqual(calls, { analyzed: 6, anonymized: 3 });

  // The external detector adds a veto. Omitting it on a separately configured route
  // must leave the fixed checks intact, including when its own transport is unavailable.
  const external = presidioDetector(config);
  const check = async (input, mode) => {
    const ports = fixedDetectors();
    if (mode !== 'none') ports.push(external);
    const spec = compileDlpProfile({
      profileId: 'combined', direction: 'output', revision: 1, mask: '[MASK]',
      detectors: ports.map(({ id, version }) => ({ id, version, required: id !== external.id || mode === 'required' })),
      classifications: { 'contact.email': 'redact', 'contact.phone': 'redact', 'secret.credential': 'block', 'person.name': 'block' },
    });
    assert.equal(spec.status, 'ok');
    return createScanner(spec.profile, ports).scan(input, { signal: AbortSignal.timeout(2000) });
  };
  const veto = await check('Contact Alice Johnson', 'required');
  assert.equal(veto.reasonCode, 'BLOCK_FINDING');
  assert.ok(!('text' in veto));

  // Inject at the response boundary only after the real server answered. Verify the HTTP
  // outcome and decision, not just the port's return value. A timeout must cancel the adapter.
  let fault;
  let injected = 0;
  const observed = [];
  const injectedProvider = ticketProvider({
    ...config,
    async fetchImpl(url, init) {
      const response = await config.fetchImpl(url, init);
      if (fault && url.endsWith(fault.endpoint)) {
        await response.arrayBuffer();
        if (response.status !== 200) throw new Error('Service did not answer');
        injected++;
        if (fault.timeout) {
          observed.push(init.signal);
          return new Promise(() => {});
        }
        return Response.json(fault.payload);
      }
      return response;
    },
  });
  const host = await fixture(injectedProvider);
  try {
    const unavailable = async n => {
      const r = await host.get(n);
      assert.equal(r.status, 503);
      assert.equal(r.headers.get('cache-control'), 'no-store');
      const body = await r.json();
      assert.deepEqual(Object.keys(body).sort(), ['code', 'correlationId']);
      assert.equal(body.code, 'unavailable');
      assert.ok(typeof body.correlationId === 'string' && !/Alice|Repair|Johnson/.test(body.correlationId));
    };
    for (const endpoint of ['/analyze', '/anonymize']) {
      fault = { endpoint, payload: endpoint === '/analyze' ? [{ entity_type: 'PERSON', start: -1, end: 1, score: 1 }] :
        { text: 'untrusted replacement', items: [] } };
      await unavailable(9);
      fault = { endpoint, timeout: true };
      await unavailable(9);
    }
    assert.equal(injected, 4);
    assert.equal(observed.length, 2);
    assert.ok(observed.every(signal => signal.aborted));
    fault = undefined;
    const before = calls.analyzed;
    assert.equal((await host.get(8)).status, 404); // fixed email detector, no external call
    assert.equal(calls.analyzed, before);
    assert.equal((await host.get(1)).status, 200);
    services.stopAnonymizer();
    await unavailable(9);
    services.stopAnalyzer();
    await unavailable(1);
    const input = 'sample@example.com';
    const required = await check(input, 'required');
    assert.equal(required.reasonCode, 'DETECTOR_FAILED');
    assert.ok(!('text' in required));
    const optional = await check(input, 'optional');
    assert.equal(optional.status, 'redact');
    assert.ok(optional.text === '[MASK]');
    assert.deepEqual(optional.evidence.skipped, ['presidio']);
    const beforeFixed = calls.analyzed;
    const fixed = await check(input, 'none');
    assert.equal(fixed.status, 'redact');
    assert.ok(fixed.text === '[MASK]');
    assert.equal(calls.analyzed, beforeFixed);
    assert.deepEqual(host.db.prepare('SELECT decision FROM ticket_read_decisions ORDER BY rowid').all().map(r => r.decision),
      ['error', 'error', 'error', 'error', 'deny', 'allow', 'error', 'error']);
    console.log('[presidio-live]', JSON.stringify({ positives: cases.length, negatives: cases.length,
      malformed: 2, deadlines: observed.length, outages: 2, audits: 8 }));
  } finally { await host.close(); }
} finally { services.close(); }
