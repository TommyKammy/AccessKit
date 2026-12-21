#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
node packages/plan-kysely/test/run-postgres.mjs --run --input-type=module - <<'JS'
import assert from 'node:assert/strict';
import { newPresidioFixture } from './integration/presidio/fixture.mjs';
import { createPgTicketHost } from './examples/reference-host/src/ticket-detail/pg-host.mjs';
import { bindings, openTicketPg, seedTicketPg } from './packages/plan-kysely/test/ticket-http-fixture.mjs';
import { testIdentity, issue } from './examples/reference-host/test/idp.mjs';

const services = newPresidioFixture();
const { owner, db } = await openTicketPg();
let host;
try {
  await seedTicketPg(owner);
  const { provider, calls } = services.start();
  host = await createPgTicketHost({ db, bindings, identity: testIdentity(), provider, corpusLanguage: 'en' });
  const url = await host.listen() + '/v1/tickets';
  const headers = { authorization: 'Bearer ' + await issue('staff') };
  const all = await fetch(url, { headers });
  assert.equal(all.status, 200);
  assert.deepEqual((await all.json()).items.map(t => t.id), ['ticket-1', 'ticket-4']);
  assert.equal(calls.analyzed, 2);
  await owner.updateTable('tickets').set({ title: 'Contact Alice Johnson' }).where('id', '=', 'ticket-4').execute();
  async function withheld(limit) {
    const result = await fetch(url + '?limit=' + limit, { headers });
    assert.equal(result.status, 503);
    assert.deepEqual(Object.keys(await result.json()).sort(), ['code', 'correlationId']);
    assert.equal((await owner.selectFrom('list_cursors').selectAll().execute()).length, 0);
  }
  await withheld(2);
  assert.equal(calls.analyzed, 4);
  assert.equal(calls.anonymized, 1);
  services.stopAnalyzer();
  await withheld(1);
  assert.equal(calls.analyzed, 5);
  assert.deepEqual((await owner.selectFrom('ticket_decisions').select('decision').orderBy('recorded_at').execute())
    .map(row => row.decision), ['allow', 'error', 'error']);
  console.log('Ticket list / PostgreSQL and real Presidio: clean page, second-item refusal and outage passed');
} finally {
  await host?.close();
  await db.destroy();
  await owner.destroy();
  services.close();
}
JS
