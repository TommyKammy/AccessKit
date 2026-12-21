// ADR-064: the two clean consumer builds must use identical product archives.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PACKAGES } from './product-packages.mjs';

import surface from '../test/consumer/public-surface.json' with { type: 'json' };

const entries = Object.values(surface).flatMap(pkg => Object.values(pkg.entries));
const expectedSurface = {
  entries: entries.length,
  values: entries.flatMap(e => e.values).length,
  types: entries.flatMap(e => e.types).length,
};

const reviews = JSON.parse(readFileSync(new URL('../test/consumer/locks/review.json', import.meta.url)));
const names = Object.values(PACKAGES).map(spec => spec.name).sort();

export function compareDistribution(standard, postgres) {
  const lines = ['### Tested archives, consumer locks and release inventory', '', '```'];
  for (const [report, profile] of [[standard, 'standard'], [postgres, 'postgres']]) {
    assert.equal(report.ok, true);
    assert.deepEqual(Object.keys(report.packages).sort(), names);
    const { lock, gatewayLock, web } = report.consumer;
    assert.deepEqual(report.consumer.surface, expectedSurface);
    assert.equal(web.node, 'ok');
    assert.equal(web.browserBundle, 'ok');
    assert.equal(web.workerd, '2026-12-03');
    assert.equal(report.consumer.quickstart, 'ok');
    assert.equal(report.consumer.gatewayOnly, 'ok');
    for (const [record, key] of [[lock, profile], [gatewayLock, 'gateway-only']]) {
      assert.equal(record.profile, key);
      assert.equal(record.reviewed, reviews[key]);
      assert.match(record.sha256, /^[a-f0-9]{64}$/);
    }
    lines.push(lock.sha256 + '  ' + profile);
  }
  assert.equal(standard.consumer.gatewayLock.sha256, postgres.consumer.gatewayLock.sha256);
  lines.push(standard.consumer.gatewayLock.sha256 + '  gateway-only');
  for (const key of ['sbom', 'notice']) {
    assert.match(standard.release?.[key], /^[a-f0-9]{64}$/);
    assert.equal(standard.release[key], postgres.release?.[key], key);
    lines.push(standard.release[key] + '  ' + key);
  }
  for (const name of names) {
    const hash = standard.packages[name].sha256;
    assert.match(hash, /^[a-f0-9]{64}$/);
    assert.equal(postgres.packages[name].sha256, hash, name);
    lines.push(hash + '  ' + name);
  }
  return [...lines, '```'].join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const read = file => JSON.parse(readFileSync(file, 'utf8'));
  console.log(compareDistribution(read(process.argv[2]), read(process.argv[3])));
}
