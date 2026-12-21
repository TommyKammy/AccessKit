#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../v2"
node --import tsx --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { PresidioDlpProvider } from '@accesskit/protect';
import { newFixture, compose, connectFixture, localPresidio } from './scripts/fixture-services.ts';
import { fixture } from '../examples/reference-host/test/detail-fixture.mjs';

const project = newFixture();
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
  const host = await fixture(provider);
  try {
    const safe = await host.get(1);
    assert.equal(safe.status, 200);
    assert.equal(await safe.text() === '{"id":"ticket-1","title":"Repair ticket 1","status":"open"}', true);
    const blocked = await host.get(9);
    assert.equal(blocked.status, 404);
    assert.deepEqual(Object.keys(await blocked.json()).sort(), ['code', 'correlationId']);
    assert.equal((await host.get(3)).status, 404);
    assert.equal(analyzed, 2);
    assert.equal(anonymized, 1);
    compose(project, 'stop', 'presidio-analyzer');
    const offline = await host.get(1);
    assert.equal(offline.status, 503);
    assert.deepEqual(Object.keys(await offline.json()).sort(), ['code', 'correlationId']);
    assert.equal(analyzed, 3);
    const decisions = host.db.prepare('SELECT decision FROM ticket_read_decisions ORDER BY rowid').all();
    assert.deepEqual(decisions.map(d => d.decision), ['allow', 'deny', 'deny', 'error']);
    console.log('Ticket detail / real Presidio: clean, blocked, restricted, outage and four decisions passed');
  } finally { await host.close(); }
} finally { compose(project, 'down', '-v'); }
JS
