#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { newPresidioFixture } from './integration/presidio/fixture.mjs';
import { fixture } from './examples/reference-host/test/detail-fixture.mjs';

const services = newPresidioFixture();
try {
  const { provider, calls } = services.start();
  const host = await fixture(provider);
  try {
    const safe = await host.get(1);
    assert.equal(safe.status, 200);
    assert.equal(await safe.text() === '{"id":"ticket-1","title":"Repair ticket 1","status":"open"}', true);
    const blocked = await host.get(9);
    assert.equal(blocked.status, 404);
    assert.deepEqual(Object.keys(await blocked.json()).sort(), ['code', 'correlationId']);
    assert.equal((await host.get(3)).status, 404);
    assert.equal(calls.analyzed, 2);
    assert.equal(calls.anonymized, 1);
    services.stopAnalyzer();
    const offline = await host.get(1);
    assert.equal(offline.status, 503);
    assert.deepEqual(Object.keys(await offline.json()).sort(), ['code', 'correlationId']);
    assert.equal(calls.analyzed, 3);
    const decisions = host.db.prepare('SELECT decision FROM ticket_read_decisions ORDER BY rowid').all();
    assert.deepEqual(decisions.map(d => d.decision), ['allow', 'deny', 'deny', 'error']);
    console.log('Ticket detail / real Presidio: clean, blocked, restricted, outage and four decisions passed');
  } finally { await host.close(); }
} finally { services.close(); }
JS
