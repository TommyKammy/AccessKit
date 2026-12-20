import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPair } from 'jose';
import { createReferenceApp } from '../../examples/v2-mvp/src/app.js';
import { TicketContract } from '../../examples/v2-mvp/src/ticket.contract.js';
import { openDisposablePool } from '../../scripts/disposable-db.js';
import { agent, Meter } from './d07-host.js';
import { AUDIENCE, ISSUER, mintJwt } from './ticket-identities.js';
import { checkStartupProjection, type Replacement, type StartupRow } from './startup-projection.js';

class StartupMeter extends Meter {
  readonly replacements: Replacement[] = [];

  override async anonymizeText(text: string, signal: AbortSignal) {
    const result = await super.anonymizeText(text, signal);
    if (result.ok) this.replacements.push({ input: text, output: result.value.anonymizedText });
    return result;
  }
}

// Run in a fresh process immediately after Compose --wait. No application warmup or retry.
test('first agent list after Presidio readiness protects ten tickets within the DLP deadline', async (t) => {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA');
  const correlation = crypto.randomUUID();
  const token = await mintJwt(privateKey, agent, '10m', correlation);
  const meter = new StartupMeter();
  const pool = await openDisposablePool(process.env.DATABASE_URL, 2);
  t.after(async () => {
    try { await pool.query('DELETE FROM audit_outbox WHERE correlation_id=$1', [correlation]); }
    finally { await pool.end(); }
  });
  const { app } = createReferenceApp(pool, { issuer: ISSUER, audience: AUDIENCE, keyResolver: publicKey,
    algorithms: ['EdDSA'], policyVersion: TicketContract.version }, meter);
  const start = performance.now();
  const response = await app.request('/v1/tickets?limit=10', { headers: { authorization: 'Bearer ' + token } });
  const bytes = await response.arrayBuffer();
  const elapsedMs = performance.now() - start;
  const audit = await pool.query(
    'SELECT action, decision, dlp_applied FROM audit_outbox WHERE correlation_id=$1', [correlation]);
  const dlpMs = meter.last >= meter.first && meter.first > 0 ? meter.last - meter.first : null;
  // Record only aggregate counters before asserting. Never forward the child TAP or payload.
  console.log('[startup-observation]', response.status, Math.round(elapsedMs), Math.round(dlpMs ?? -1),
    meter.calls, meter.analyzer, meter.anonymizer);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.ok(dlpMs !== null && dlpMs > 0 && dlpMs <= 300);
  assert.equal(meter.calls, 20);
  assert.equal(meter.analyzer, meter.calls);
  assert.equal(meter.anonymizer, meter.calls);
  assert.deepEqual(audit.rows, [{ action: 'ticket:list', decision: 'allow', dlp_applied: true }]);
  const { items } = JSON.parse(new TextDecoder().decode(bytes));
  // Resolve the expected page independently of the application SQL and response IDs.
  const expected = await pool.query<StartupRow>(`
    SELECT t.id, t.description, c.id AS comment_id, c.body
    FROM (SELECT id, tenant_id, description, created_at FROM tickets
          WHERE tenant_id=$1 AND assignee_id=$2 ORDER BY created_at DESC, id DESC LIMIT 10) t
    JOIN ticket_comments c ON c.tenant_id=t.tenant_id AND c.ticket_id=t.id AND NOT c.is_internal
    ORDER BY t.created_at DESC, t.id DESC`, [agent.tid, agent.sub]);
  const changedAndMatched = checkStartupProjection(expected.rows, items, meter.replacements);
  for (const row of items) {
    assert.ok(row.tenant_id === agent.tid && row.assignee_id === agent.sub);
    assert.ok(!Object.hasOwn(row, 'internal_note') && /^.\*{3}@/.test(row.customer_email));
    assert.ok(row.comments.every((c: { is_internal: boolean }) => c.is_internal === false));
  }
  console.log('[presidio-startup]', JSON.stringify({ status: response.status, elapsedMs, dlpMs,
    calls: meter.calls, analyzer: meter.analyzer, anonymizer: meter.anonymizer, audits: audit.rowCount,
    orderedTickets: items.length, changedAndMatched }));
});
