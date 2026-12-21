#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../v2"
node ../packages/plan-kysely/test/run-postgres.mjs --run --import tsx --input-type=module - <<'JS'
import assert from 'node:assert/strict';
import { PresidioDlpProvider } from '@accesskit/protect';
import { newFixture, compose, connectFixture, localPresidio } from './scripts/fixture-services.ts';
import { writePg } from '../packages/plan-kysely/test/ticket-write-fixture.mjs';
const project = newFixture();
let host;
try {
  compose(project, 'up', '-d', '--wait', '--wait-timeout', '180');
  const { analyzer, anonymizer } = localPresidio(connectFixture(project));
  let analyzed = 0, anonymized = 0;
  const provider = new PresidioDlpProvider({
    analyzerUrl: analyzer, anonymizerUrl: anonymizer, language: 'en', entities: ['PERSON'],
    fetchImpl(url, init) {
      if (url === analyzer + '/analyze') analyzed++;
      else if (url === anonymizer + '/anonymize') anonymized++;
      else throw new Error('Unexpected endpoint');
      return fetch(url, { ...init, redirect: 'error' });
    },
  });
  host = await writePg(provider);
  const headers = { authorization: 'Bearer ' + await host.token('staff'), 'content-type': 'application/json' };
  const patch = (operationId, title) => fetch(host.base + '/v1/tickets/ticket-1', {
    method: 'PATCH', headers, body: JSON.stringify({ operationId, expectedVersion: '1', patch: { title } }),
  });
  const blocked = await patch('blocked', 'Contact Alice Johnson');
  assert.equal(blocked.status, 404);
  assert.deepEqual(Object.keys(await blocked.json()).sort(), ['code', 'correlationId']);
  assert.equal(anonymized, 1);
  const safe = await patch('clean', 'Repair complete');
  assert.equal(safe.status, 200);
  assert.equal((await safe.json()).item.title, 'Repair complete');
  assert.equal(analyzed, 2);
  compose(project, 'stop', 'presidio-analyzer');
  const offline = await fetch(host.base + '/v1/tickets/ticket-1', {
    method: 'PATCH', headers, body: JSON.stringify({ operationId: 'offline', expectedVersion: '2', patch: { status: 'closed' } }),
  });
  assert.equal(offline.status, 503);
  assert.deepEqual(Object.keys(await offline.json()).sort(), ['code', 'correlationId']);
  const replay = await patch('clean', 'Repair complete');
  assert.equal(replay.status, 200);
  assert.deepEqual(Object.keys(await replay.json()), ['receipt']);
  assert.equal(replay.headers.get('etag'), null);
  assert.equal(analyzed, 4);
  assert.equal((await host.rows("select version from tickets where id='ticket-1'"))[0].version, 2);
  assert.equal((await host.rows('select event_id from audit_outbox')).length, 1);
  assert.equal((await host.rows('select operation_id from operation_receipts')).length, 1);
  console.log('Ticket write / real Presidio: blocked, clean, outage rollback, receipt-only replay passed');
} finally {
  await host?.close();
  compose(project, 'down', '-v');
}
JS
