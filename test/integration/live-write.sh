#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
node packages/plan-kysely/test/run-postgres.mjs --run --input-type=module - <<'JS'
import assert from 'node:assert/strict';
import { newPresidioFixture } from './integration/presidio/fixture.mjs';
import { writePg } from './packages/plan-kysely/test/ticket-write-fixture.mjs';
const services = newPresidioFixture();
let host;
try {
  const { provider, calls } = services.start();
  host = await writePg(provider);
  const headers = { authorization: 'Bearer ' + await host.token('staff'), 'content-type': 'application/json' };
  const patch = (operationId, title) => fetch(host.base + '/v1/tickets/ticket-1', {
    method: 'PATCH', headers, body: JSON.stringify({ operationId, expectedVersion: '1', patch: { title } }),
  });
  const blocked = await patch('blocked', 'Contact Alice Johnson');
  assert.equal(blocked.status, 404);
  assert.deepEqual(Object.keys(await blocked.json()).sort(), ['code', 'correlationId']);
  assert.equal(calls.anonymized, 1);
  const safe = await patch('clean', 'Repair complete');
  assert.equal(safe.status, 200);
  assert.equal((await safe.json()).item.title, 'Repair complete');
  assert.equal(calls.analyzed, 2);
  services.stopAnalyzer();
  const offline = await fetch(host.base + '/v1/tickets/ticket-1', {
    method: 'PATCH', headers, body: JSON.stringify({ operationId: 'offline', expectedVersion: '2', patch: { status: 'closed' } }),
  });
  assert.equal(offline.status, 503);
  assert.deepEqual(Object.keys(await offline.json()).sort(), ['code', 'correlationId']);
  // A new host can reconcile the committed operation while the detector is
  // still down. A receipt needs no text inspection. A replayed item does.
  await host.restart();
  const lookup = await fetch(host.base + '/v1/operations/clean', { headers });
  assert.equal(lookup.status, 200);
  const saved = await lookup.json();
  assert.deepEqual(Object.keys(saved), ['receipt']);
  assert.equal(saved.receipt.resourceVersion, '2');
  assert.equal(calls.analyzed, 3);
  const replay = await patch('clean', 'Repair complete');
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), saved);
  assert.equal(replay.headers.get('etag'), null);
  assert.equal(calls.analyzed, 4);
  assert.equal((await host.rows("select version from tickets where id='ticket-1'"))[0].version, 2);
  assert.equal((await host.rows('select event_id from audit_outbox')).length, 1);
  assert.equal((await host.rows('select operation_id from operation_receipts')).length, 1);
  const deliveries = [];
  const sink = { deliver(event) { deliveries.push(event.eventId); return { status: 'delivered' }; } };
  const delivered = await host.deliver(sink);
  assert.equal(delivered.result, 'delivered');
  await host.restart();
  assert.equal(await host.deliver(sink), undefined);
  assert.deepEqual(deliveries, [delivered.eventId]);
  console.log('Ticket write / real Presidio: blocked, clean, outage rollback, restart, receipt-only replay and delivery passed');
} finally {
  await host?.close();
  services.close();
}
JS
