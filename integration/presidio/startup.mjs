// Run through the dedicated PostgreSQL 17 harness. No application warm-up or request retry.
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { verifyStartup } from '../../test/gate/startup.mjs';
import { compileDlpProfile, createScanner } from '@accesskit-js/dlp';
import { listPresenterOf } from '@accesskit-js/enforcement';
import { authorize } from '@accesskit-js/core';
import { newPresidioFixture } from './fixture.mjs';
import { presidioDetector } from '../../examples/reference-host/test/presidio-detector.mjs';
import { prepare, principal, resource, source, decode } from '../../test/consumer/structured.mjs';
import { createPgTicketHost } from '../../examples/reference-host/src/ticket-detail/pg-host.mjs';
import { bindings, openTicketPg, seedTicketPg } from '../../packages/plan-kysely/test/ticket-http-fixture.mjs';
import { testIdentity, issue } from '../../examples/reference-host/test/idp.mjs';

const analyzer = 'presidio-analyzer';
const anonymizer = 'presidio-anonymizer';
const scenarios = [
  ['cold', []], ['both1', [analyzer, anonymizer]], ['both2', [analyzer, anonymizer]],
  ['analyzer', [analyzer]], ['anonymizer', [anonymizer]],
];
const contacts = prepare(['body', 'tag']);
async function firstPage(config, calls) {
  const detector = presidioDetector({ ...config, entities: ['EMAIL_ADDRESS', 'PHONE_NUMBER'] });
  const { id, version } = detector;
  const spec = compileDlpProfile({ profileId: 'contacts', revision: 1, direction: 'output',
    detectors: [{ id, version, required: true }], mask: '[MASK]',
    classifications: { 'contact.email': 'redact', 'contact.phone': 'redact' } });
  assert.equal(spec.status, 'ok');
  const { compiled, protection } = contacts;
  const presenter = listPresenterOf({ protection, dlp: createScanner(spec.profile, [detector]), signal: AbortSignal.timeout(300) });
  const start = performance.now();
  const page = [];
  for (let n = 0; n < 10; n++) {
    const row = { ...resource, id: 'row-' + n };
    const decision = authorize(compiled, { principal, resource: row, action: 'read', expectedAccessEpoch: '1' });
    const values = {
      entries: [{ body: 'Case ' + n + ': accesskit.ready@example.com', name: 'hidden', note: 'hidden' }],
      tags: ['Call +1-202-555-0147'], flags: { ready: false },
    };
    const item = await presenter.present({ decision, source: { ...source(values), id: row.id } });
    assert.equal(item.status, 'deliver', item.reasonCode);
    page.push(item.item);
  }
  const ms = performance.now() - start;
  assert.ok(ms <= 300);
  assert.deepEqual(calls, { analyzed: 20, anonymized: 20 });
  for (const [n, item] of page.entries()) {
    // Do not print raw detector output on a mismatch.
    const expected = { entries: [{ body: 'Case ' + n + ': [MASK]' }], tags: ['Call [MASK]'] };
    assert.ok(JSON.stringify(decode(item)) === JSON.stringify(expected), 'Unexpected projected page');
    assert.equal(item.evidence.findingCount, 2);
  }
  return Math.ceil(ms);
}

// Write before each attempt so a failed or interrupted first request is visible in CI.
// Only fixed scenario names and checked counts go to the summary.
function summary(line) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, line + '\n');
}
summary('### Presidio first requests');
const services = newPresidioFixture();
const { owner, db } = await openTicketPg();
let host;
try {
  await seedTicketPg(owner);
  const extra = Array.from({ length: 8 }, (_, i) => ({ tenant_id: 'org-a', id: 'ticket-' + (10 + i),
    owner_id: 'other', assignee_id: 'staff', restricted: false, title: 'Repair ticket ' + (10 + i), status: 'open' }));
  await owner.insertInto('tickets').values(extra).execute();
  const expected = ['1', '10', '11', '12', '13', '14', '15', '16', '17', '4'].map(n =>
    ({ id: 'ticket-' + n, title: 'Repair ticket ' + n, status: n === '4' ? 'resolved' : 'open' }));
  let next;
  host = await createPgTicketHost({ db, bindings, identity: testIdentity(), corpusLanguage: 'en',
    provider: { anonymizeText: (text, signal) => next.anonymizeText(text, signal) } });
  const url = await host.listen() + '/v1/tickets';
  const headers = { authorization: 'Bearer ' + await issue('staff') };
  let audits = 0;
  const results = [];
  for (const [scenario, restart] of scenarios) {
    summary('- Started ' + scenario);
    const { config, calls, provider } = services.start(restart);
    next = provider;
    const pageMs = await firstPage(config, calls);
    const response = await fetch(url + '?limit=10', { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const page = await response.json();
    assert.ok(JSON.stringify(page) === JSON.stringify({ items: expected }), 'Unexpected Ticket page');
    const detail = await fetch(url + '/ticket-1', { headers });
    assert.equal(detail.status, 200);
    assert.ok(JSON.stringify(await detail.json()) === JSON.stringify(expected[0]));
    assert.deepEqual(calls, { analyzed: 31, anonymized: 20 });
    const records = await owner.selectFrom('ticket_decisions').select(['operation', 'decision']).execute();
    audits++;
    for (const operation of ['read', 'list']) {
      assert.equal(records.filter(r => r.operation === operation && r.decision === 'allow').length, audits);
    }
    assert.equal(records.length, audits * 2);
    const result = { scenario, pageMs, ...calls, list: response.status, detail: detail.status,
      audits: records.length - 2 * (audits - 1) };
    results.push(result);
    summary('  - Completed ' + scenario + ' in ' + pageMs + ' ms for the first page, list/detail 200, two decisions');
    console.log('[startup]', JSON.stringify(result));
  }
  verifyStartup(results);
  summary('All five startup scenarios passed.');
} finally {
  try { await host?.close(); await db.destroy(); await owner.destroy(); }
  finally { services.close(); }
}
