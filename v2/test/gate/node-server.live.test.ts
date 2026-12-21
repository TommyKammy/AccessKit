import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { serve } from '@hono/node-server';
import { generateKeyPair } from 'jose';
import { createBaselineApp } from '../../examples/baseline-casl/src/app.js';
import { createReferenceApp } from '../../examples/v2-mvp/src/app.js';
import { TicketContract } from '../../examples/v2-mvp/src/ticket.contract.js';
import { openDisposablePool } from '../../scripts/disposable-db.js';
import { manager, Meter } from './d07-host.js';
import { AUDIENCE, ISSUER, mintJwt } from './ticket-identities.js';

// app.request() does not exercise the Node adapter used by the comparison scripts.
test('both apps serve PATCH and GET over loopback and close the Node listener', async (t) => {
  const pool = await openDisposablePool(process.env.DATABASE_URL, 1);
  const ids: string[] = [];
  const correlations: string[] = [];
  t.after(async () => {
    try {
      await pool.query('DELETE FROM audit_outbox WHERE correlation_id = ANY($1::text[])', [correlations]);
      await pool.query('DELETE FROM tickets WHERE id = ANY($1::uuid[])', [ids]);
    } finally { await pool.end(); }
  });
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const common = { issuer: ISSUER, audience: AUDIENCE, policyVersion: TicketContract.version };
  const dlp = new Meter();
  const apps = [
    createBaselineApp({ ...common, pool, publicKey, dlp }),
    createReferenceApp(pool, { ...common, keyResolver: publicKey, algorithms: ['EdDSA'] }, dlp).app,
  ];

  for (const app of apps) {
    const id = crypto.randomUUID();
    await pool.query(`INSERT INTO tickets(id,tenant_id,status,priority,title,customer_email)
      VALUES ($1,$2,'open','medium','sample','example@example.test')`, [id, manager.tid]);
    ids.push(id);
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    try {
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const url = 'http://127.0.0.1:' + address.port + '/v1/tickets/' + id;
      const patch = { title: 'Ticket 更新', priority: 'high' };
      for (const method of ['PATCH', 'GET']) {
        const correlation = crypto.randomUUID();
        correlations.push(correlation);
        const token = await mintJwt(privateKey, manager, '10m', correlation);
        const response = await fetch(url, {
          method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          ...(method === 'PATCH' && { body: JSON.stringify({ version: 1, ...patch }) }),
          signal: AbortSignal.timeout(5000),
        });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        const body = await response.json() as Record<string, unknown>;
        assert.equal(body.id, id);
        assert.equal(body.version, 2);
        assert.equal(body.title, patch.title);
        assert.equal(body.priority, patch.priority);
        const audit = await pool.query('SELECT action, decision FROM audit_outbox WHERE correlation_id=$1', [correlation]);
        assert.deepEqual(audit.rows, [{ action: method === 'PATCH' ? 'ticket:update' : 'ticket:read', decision: 'allow' }]);
      }
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    assert.equal(server.listening, false);
  }
  assert.equal(dlp.calls, 0);
});
