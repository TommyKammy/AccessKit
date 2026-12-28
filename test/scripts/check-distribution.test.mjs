import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareDistribution } from '../../scripts/check-distribution.mjs';
import { PACKAGES } from '../../scripts/product-packages.mjs';
import reviews from '../consumer/locks/review.json' with { type: 'json' };

const hash = 'a'.repeat(64);
const lock = profile => ({ profile, sha256: hash, reviewed: reviews[profile] });
const report = profile => ({
  mode: 'private', ok: true,
  release: { sbom: hash, notice: hash },
  packages: Object.fromEntries(Object.values(PACKAGES).map(spec => [spec.name, { sha256: hash }])),
  consumer: {
    quickstart: 'ok',
    surface: { entries: 20, values: 128, types: 229 },
    lock: lock(profile), gatewayLock: lock('gateway-only'), gatewayOnly: 'ok',
    web: { node: 'ok', browserBundle: 'ok', workerd: '2026-12-03' },
  },
});

test('CI accepts matching archives and rejects incomplete or mixed consumer evidence', () => {
  const standard = report('standard');
  assert.match(compareDistribution(standard, report('postgres')), /gateway-only/);
  for (const change of [
    r => { r.ok = false; },
    r => { r.mode = 'candidate'; },
    r => { delete r.release; },
    r => { r.release.sbom = 'b'.repeat(64); },
    r => { r.release.notice = 'b'.repeat(64); },
    r => { delete r.consumer.quickstart; },
    r => { r.consumer.quickstart = 'skipped'; },
    r => { delete r.consumer.surface; },
    r => { r.consumer.surface.types--; },
    r => { r.packages['@accesskit-js/core'].sha256 = 'b'.repeat(64); },
    r => { delete r.packages['@accesskit-js/audit']; },
    r => { r.consumer.lock = lock('standard'); },
    r => { r.consumer.gatewayLock.sha256 = 'b'.repeat(64); },
    r => { r.consumer.web.workerd = 'skipped'; },
    r => { r.consumer.lock.reviewed = 'b'.repeat(64); },
  ]) {
    const candidate = report('postgres');
    change(candidate);
    assert.throws(() => compareDistribution(standard, candidate), assert.AssertionError);
  }
});
