// I1-08e: the shadow comparison report of the I1 Gate (05 §2 "差異は記録してレビューする"; ADR-045
// §4; I1-08c #2). On synthetic Project rows (the distribution of list.mjs, from a fixed seed: 100,000
// in ws-a), for principals of each kind, compareAccess (shadow.mjs) compares AccessKit's decision and the
// existing host's stand-in (host-authz.mjs) over every row, for read and update: the rows both allow,
// the rows only one side allows, and for read whether each side's list form selects the same rows
// as its per-row decision. The output holds counts only (no ID, no value).
//
// Usage: node examples/reference-host/bench/compare.mjs [--rows N] [--json <file>]   (exit 1 if a list form disagrees)
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { createDatabase } from '../src/db.mjs';
import { openDirectory, principalRecords } from '../src/directory.mjs';
import { readDocument } from '../src/policy.mjs';
import { openPolicySource } from '../src/pap.mjs';
import { PROJECT } from '../src/projects.mjs';
import { openProjectMembershipAuthorization } from '../src/host-authz.mjs';
import { compareAccess } from '../src/shadow.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const ROWS = Number(opt('--rows', '100000'));
const here = dirname(fileURLToPath(import.meta.url));
const project = join(here, '../fixtures/workspace-project');
const config = join(here, '../config');

// The generator of list.mjs (xorshift32, a fixed seed; list.mjs draws its tickets first, so the rows
// have the same distribution, not the same values).
let seed = 0x2468ace1;
const rand = () => {
  seed ^= seed << 13; seed >>>= 0;
  seed ^= seed >>> 17;
  seed ^= seed << 5; seed >>>= 0;
  return seed / 0x100000000;
};
const pick = (xs) => xs[Math.floor(rand() * xs.length)];
const pad = (n) => String(n).padStart(6, '0');

const LEADS = Array.from({ length: 100 }, (_, i) => `u-lead-${String(i).padStart(3, '0')}`);
const PRINCIPALS = [
  ...LEADS.map((id) => ({ id, kind: 'human', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['member'] })),
  { id: 'u-maint', kind: 'human', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['maintainer'] },
  { id: 'u-guest', kind: 'human', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['guest'] },
  { id: 'svc-report', kind: 'service', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['reporter'] },
  { id: 'u-gone', kind: 'human', tenantId: 'ws-a', active: true, membershipActive: false, roles: ['maintainer'] },
];
const rows = [];
const members = [];
for (let i = 0; i < ROWS; i++) {
  const id = `p-${pad(i)}`;
  rows.push({
    tenant_id: 'ws-a', id, version: 1, lead_id: pick(LEADS), visibility: rand() < 0.8 ? 'workspace' : 'private',
    archived: rand() < 0.1 ? 1 : 0, status: pick(['planned', 'active', 'done']), name: `name ${i}`, description: `description ${i}`,
  });
  if (rand() < 0.01) members.push({ tenantId: 'ws-a', projectId: id, principalId: 'u-guest', role: 'viewer' });
  if (rand() < 0.02) members.push({ tenantId: 'ws-a', projectId: id, principalId: 'u-lead-007', role: 'editor' });
}

const dir = mkdtempSync(join(tmpdir(), 'ak-bench-compare-'));
let failed = false;
try {
  const path = join(dir, 'projects.sqlite');
  createDatabase(path, {
    projects: rows, projectMembers: members, tenants: { 'ws-a': 1 }, principals: principalRecords(PRINCIPALS),
    policies: [{ tenantId: 'ws-a', policyId: 'project-policy', revision: 1, document: JSON.stringify(readDocument(join(project, 'policy.json')).value), catalogDigest: readDocument(join(project, 'catalog.json')).digest, active: true }],
  });
  const directory = openDirectory(path);
  const source = openPolicySource(path, { catalogPath: join(project, 'catalog.json'), profiles: { 'ws-a': join(config, 'project-read.profile.json') } });
  const authz = openProjectMembershipAuthorization(path);
  const report = { node: process.version, platform: platform(), arch: arch(), rows: ROWS, projectMembers: members.length, principals: {} };
  try {
    const who = [['maintainer', 'u-maint'], ['member (lead, editor of 2%)', 'u-lead-007'], ['member', 'u-lead-042'], ['guest (viewer of 1%)', 'u-guest'], ['reporter service', 'svc-report'], ['inactive member', 'u-gone']];
    for (const [label, id] of who) {
      const principal = directory.snapshotOf(id, 'ws-a');
      for (const action of ['read', 'update']) {
        const t0 = performance.now();
        const r = compareAccess({ path, rowType: PROJECT, compiled: source.policies.get('ws-a'), principal, action, hostAuthorization: authz });
        const entry = {
          both: r.both.length, accesskitOnly: r.accesskitOnly.length, hostOnly: r.hostOnly.length, accesskit: r.accesskit, host: r.host,
          ms: Math.round(performance.now() - t0),
        };
        if (r.listConsistent !== undefined) {
          entry.listConsistent = { accesskit: r.listConsistent.accesskit, host: r.listConsistent.host };
          if (!r.listConsistent.accesskit || !r.listConsistent.host) failed = true;
        }
        (report.principals[label] ??= {})[action] = entry;
      }
    }
  } finally {
    for (const c of [directory, source, authz]) c.close();
  }
  console.log(JSON.stringify(report, null, 2));
  const json = opt('--json');
  if (json !== undefined) writeFileSync(json, `${JSON.stringify(report, null, 2)}\n`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.error(failed ? 'compare: a list form disagrees with its row decision' : 'compare: ok');
process.exit(failed ? 1 : 0);
