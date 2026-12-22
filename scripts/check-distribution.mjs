// ADR-064: the two clean consumer builds must use identical product archives.
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkPreview, checkPreviewFiles } from './preview.mjs';
import { PACKAGES } from './product-packages.mjs';

import surface from '../test/consumer/public-surface.json' with { type: 'json' };

import privateReviews from '../test/consumer/locks/review.json' with { type: 'json' };
import candidateReviews from '../test/consumer/locks/candidate-review.json' with { type: 'json' };

const entries = Object.values(surface).flatMap(pkg => Object.values(pkg.entries));
const expectedSurface = {
  entries: entries.length,
  values: entries.flatMap(e => e.values).length,
  types: entries.flatMap(e => e.types).length,
};

const names = Object.values(PACKAGES).map(spec => spec.name).sort();

export function compareDistribution(standard, postgres, candidateDirs) {
  const mode = candidateDirs ? 'candidate' : 'private';
  const reviews = candidateDirs ? candidateReviews : privateReviews;
  const lines = ['### Tested archives, consumer locks and release inventory', '', '```'];
  if (candidateDirs) {
    assert.notEqual(realpathSync(candidateDirs.standard), realpathSync(candidateDirs.postgres));
    const plan = checkPreview();
    lines[0] = '### Candidate rehearsal only (' + plan.version + ', ' + plan.tag + ')';
    for (const pkg of plan.packages) lines.push(pkg + '@' + plan.version);
  }
  for (const [report, profile] of [[standard, 'standard'], [postgres, 'postgres']]) {
    assert.equal(report.mode, mode);
    assert.equal(report.ok, true);
    if (candidateDirs) {
      assert.deepEqual(report.preview, checkPreview());
      assert.equal(report.prepare, false);
      assert.deepEqual(report.failures, []);
      assert.equal(report.consumer.typecheck, 'ok');
      assert.equal(report.consumer.ticket, profile === 'postgres' ? 'generated + PostgreSQL HTTP + delivery' : 'generated + loaded');
      assert.equal(report.consumer.project, profile === 'postgres' ? 'generated + PostgreSQL HTTP + classification change + delivery' : 'generated + loaded');
      checkPreviewFiles(candidateDirs[profile], report);
    }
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
  const args = process.argv.slice(2);
  const candidate = args[0] === '--candidate';
  if (args.length !== (candidate ? 5 : 2)) throw new Error('Expected two reports, plus two directories for --candidate');
  if (candidate) args.shift();
  const [standard, postgres, a, b] = args;
  console.log(compareDistribution(read(standard), read(postgres), candidate ? { standard: a, postgres: b } : undefined));
}
