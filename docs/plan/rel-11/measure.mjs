// Only the dedicated workflow may produce formal evidence.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from './candidate.mjs';
import { measure, parity, schedule } from './trial.mjs';

const revisionFlag = process.argv[3];
assert.ok(process.argv.length === 3 ||
  (process.argv.length === 4 && (revisionFlag === '--rel-13' || revisionFlag === '--rel-14' || revisionFlag === '--rel-14-f315bf9')));
const verifier = revisionFlag === '--rel-14-f315bf9' ? '../rel-14-f315bf9/verify.sh'
  : revisionFlag === '--rel-14' ? '../rel-14/verify.sh'
  : revisionFlag === '--rel-13' ? '../rel-13/verify.sh' : '../rel-09/verify.sh';
const external = fileURLToPath(new URL('.', import.meta.url));
const verify = () => execFileSync('bash', [join(external, verifier), '--inputs']);
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const output = resolve(process.argv[2]);
const { GITHUB_SHA, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_ACTIONS } = process.env;
assert.equal(GITHUB_ACTIONS, 'true');
assert.equal(GITHUB_RUN_ATTEMPT, '1');
assert.equal(process.platform, 'linux');
assert.equal(process.arch, 'x64');
assert.equal(process.env.AK_PG_HOST, '127.0.0.1');
assert.equal(process.env.AK_PG_DATABASE, 'accesskit');
assert.ok(!output.startsWith(process.cwd() + sep));
assert.equal(git(external, 'rev-parse', 'HEAD'), GITHUB_SHA);
assert.equal(git(external, 'status', '--porcelain'), '');
verify();
mkdirSync(output);
const report = {
  protocol: 'ADR-064-HTTP-1', candidate: { commit: git('.', 'rev-parse', 'HEAD'),
    lock: createHash('sha256').update(readFileSync('pnpm-lock.yaml')).digest('hex') },
  harness: GITHUB_SHA, run: GITHUB_RUN_ID, node: process.versions.node, pnpm: '12.23.0', pg: '17.12',
  platform: process.platform, arch: process.arch, timeoutMs: 300, complete: false, series: [],
};
const save = () => writeFileSync(join(output, 'report.json'), JSON.stringify(report) + '\n');
const { newPresidioFixture } = await load('integration/presidio/fixture.mjs');
const fixture = newPresidioFixture();
save();
try {
  const services = fixture.start();
  try {
    await parity(services);
    assert.deepEqual(services.calls, { analyzed: 102, anonymized: 0 });
    report.parity = true;
  } catch {
    report.parity = false;
    throw new Error('Parity failed. Timed requests were not started.');
  } finally { save(); }
  for (const spec of schedule()) {
    console.log('Series', report.series.length + 1, spec.pair, spec.arm, spec.resource, spec.route);
    try {
      await measure(spec, services, row => { report.series.push(row); save(); });
    } catch {
      // Preserve the failed row. Never replay a request or an incomplete series.
      console.log('Series stopped. Continuing with a new database for the next series.');
    }
  }
  report.calls = services.calls;
  verify();
  report.complete = report.series.length === 42 && report.series.every(r => !r.errors.length) &&
    services.calls.analyzed === 102 + report.series.reduce((n, r) => n + r.analyzer, 0) &&
    services.calls.anonymized === 0;
  save();
} finally {
  fixture.close();
}
