// Runtime check run inside the throwaway consumer of scripts/package-check.mjs (Q03, ADR-011).
// It imports the packages the way an application does, from the installed tarballs, and runs the
// frozen fixtures through them. Usage: node app.mjs <fixtures-dir>   (exit 1 on any failure)
import assert from 'node:assert/strict';
import surface from './public-surface.json' with { type: 'json' };
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkStructuredConsumer } from './structured.mjs';
import { ticketGateway } from './ticket-http.ts';
import { Kind, Type } from '@sinclair/typebox';
import * as contract from '@accesskit/contract';
import * as core from '@accesskit/core';
import * as casl from '@accesskit/provider-casl';
import * as protector from '@accesskit/protector-json';
import * as enforcement from '@accesskit/enforcement';
import * as audit from '@accesskit/audit';
import * as retraced from '@accesskit/audit/retraced';
import * as dlp from '@accesskit/dlp';
import * as dlpEmail from '@accesskit/dlp-detectors/email';
import * as dlpPhone from '@accesskit/dlp-detectors/phone';
import * as dlpOffsets from '@accesskit/dlp-detectors/offsets';
import * as dlpSecretlint from '@accesskit/dlp-secretlint';
import * as planKysely from '@accesskit/plan-kysely';
import * as planKyselyCursor from '@accesskit/plan-kysely/cursor';
import * as planKyselyList from '@accesskit/plan-kysely/list';
import * as auditKysely from '@accesskit/audit-kysely';
import * as identityJose from '@accesskit/identity-jose';
import * as identityJwks from '@accesskit/identity-jose/jwks';
import * as gateway from '@accesskit/gateway';
import * as gatewayJson from '@accesskit/gateway/json';
import * as facade from '@accesskit/gateway/facade';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';

/** A result without its evidence (E1-03), for comparing the E1-01/E1-02 shape. */
const bare = ({ evidence, ...rest }) => rest;

const fx = process.argv[2];
const load = (f) => JSON.parse(readFileSync(join(fx, f), 'utf8'));
const catalog = load('catalog.example.json');
const policy = load('policy.example.json');
const policyRef = { id: policy.id, revision: policy.revision, digest: 'sha256:consumer-policy', semanticsVersion: 'strict/1' };
const catalogRef = { id: catalog.id, revision: catalog.revision, digest: 'sha256:consumer-catalog' };

// The packages resolve to this consumer's node_modules, never to the workspace sources.
const resolveHere = createRequire(join(process.cwd(), 'package.json')).resolve;
for (const name of ['@accesskit/contract', '@sinclair/typebox', '@accesskit/core', '@accesskit/provider-casl', '@accesskit/protector-json', '@accesskit/enforcement', '@accesskit/audit', '@accesskit/audit/retraced', '@accesskit/dlp', '@accesskit/dlp-detectors/email', '@accesskit/dlp-detectors/phone', '@accesskit/dlp-detectors/offsets', '@accesskit/dlp-secretlint', '@accesskit/plan-kysely', '@accesskit/plan-kysely/cursor', '@accesskit/plan-kysely/list', '@accesskit/audit-kysely', '@accesskit/identity-jose', '@accesskit/identity-jose/jwks', '@accesskit/gateway', '@accesskit/gateway/json', '@accesskit/gateway/upstream', '@accesskit/gateway/facade', 'kysely']) {
  const real = realpathSync(resolveHere(name));
  assert.ok(real.startsWith(realpathSync(process.cwd())), `${name} resolved outside the consumer: ${real}`);
}

for (const [pkg, { entries }] of Object.entries(surface)) {
  for (const [key, expected] of Object.entries(entries)) {
    const name = key === '.' ? pkg : pkg + key.slice(1);
    assert.deepEqual(Object.keys(await import(name)).sort(), expected.values, name + ': runtime exports');
  }
}

assert.deepEqual(Object.keys(contract).sort(), ['akField', 'defineResourceContract', 'stripAkMeta']);
const resource = contract.defineResourceContract({
  name: 'Ticket', version: '1', tenantColumn: 'tenant_id', versionColumn: 'version',
  fieldMappings: [{ id: 'id', path: 'id', column: 'id' }],
  readSchema: Type.Object({ id: contract.akField(Type.String({ minLength: 1, pattern: '^.$' }), { sensitivity: 'INTERNAL' }) }),
});
assert.deepEqual(resource.readFields, ['id']);
await checkStructuredConsumer();
assert.deepEqual(resource.publicSchemas.read, contract.stripAkMeta(resource.readSchema));
assert.equal(JSON.stringify(resource.publicSchemas).includes('x-ak'), false);

// R-07/R-08: a second installed copy must understand the first one's validation tree.
const idNode = resource.readSchema.properties.id;
assert.equal(idNode[Kind], 'Intersect');
assert.equal(idNode.type, undefined);
assert.equal(idNode.allOf[1].flags, 'u');
const nested = mkdtempSync(join(process.cwd(), 'second-'));
try {
  cpSync(dirname(resolveHere('@accesskit/contract/package.json')), join(nested, 'node_modules/@accesskit/contract'),
    { recursive: true, filter: path => basename(path) !== 'node_modules' });
  const entry = createRequire(join(nested, 'app.mjs')).resolve('@accesskit/contract');
  const second = await import(pathToFileURL(entry));
  assert.notEqual(second.stripAkMeta, contract.stripAkMeta);
  assert.deepEqual(second.stripAkMeta(resource.readSchema), resource.publicSchemas.read);
  const partial = second.stripAkMeta(Type.Partial(resource.readSchema));
  assert.equal(partial.required, undefined);
  assert.deepEqual(partial.properties.id, { type: 'string', minLength: 1, pattern: '^.$' });
  const redefined = second.defineResourceContract({
    name: 'Ticket', version: '2', tenantColumn: 'tenant_id', versionColumn: 'version',
    fieldMappings: [{ id: 'id', path: 'id', column: 'id' }],
    readSchema: Type.Partial(resource.readSchema),
  });
  assert.deepEqual(redefined.publicSchemas.read, partial);
  assert.deepEqual(redefined.readProtection.schema.properties.id, resource.readProtection.schema.properties.id);
  assert.deepEqual(contract.stripAkMeta(redefined.readSchema), partial);

  // R-11: a second installation also checks bounds on a previously unbounded string.
  const plain = contract.defineResourceContract({
    name: 'Code', version: '1', tenantColumn: 'tenant_id', versionColumn: 'revision',
    fieldMappings: [{ id: 'code', path: 'code', column: 'code' }],
    readSchema: Type.Object({ code: contract.akField(Type.String(), { sensitivity: 'PUBLIC' }) }),
  });
  const code = plain.readSchema.properties.code;
  assert.throws(() => second.stripAkMeta(Type.Object({ code: { ...code, minLength: 3, maxLength: 1 } })), TypeError);
  assert.deepEqual(second.stripAkMeta({ ...code, maxLength: 0 }), { type: 'string', maxLength: 0 });
} finally {
  rmSync(nested, { recursive: true, force: true });
}

// V2-13: strict/1 has no delegated principal kind or MCP entry point.
assert.equal(core.SEMANTICS_VERSION, 'strict/1');
assert.deepEqual(core.PRINCIPAL_KINDS, ['human', 'service']);
assert.throws(() => resolveHere('@accesskit/adapter-mcp'), { code: 'MODULE_NOT_FOUND' });
assert.deepEqual(Object.keys(core).sort(), [
  'ATTRIBUTE_TYPES', 'CATALOG_VERSION', 'CONDITION_OPS', 'PRINCIPAL_KINDS', 'REASON_CODES', 'SCHEMA_VERSION', 'SEMANTICS_VERSION',
  'authorize', 'compilePolicy', 'describeAction', 'planAccess',
]);
assert.deepEqual(Object.keys(casl).sort(), ['CASL_VERSION', 'PACKAGE_VERSION', 'PROVIDER_VERSION', 'createCaslProvider']);
assert.deepEqual(Object.keys(protector).sort(), [
  'MAX_DETECTOR_VERSIONS', 'MAX_MASK_LENGTH', 'MAX_OUTPUT_BYTES', 'PROFILE_ERROR_DETAILS', 'PROJECTION_ERROR_CODES', 'PROTECTION_ERROR_CODES',
  'WRITE_ERROR_CODES', 'compileProtectionProfile', 'outputSchemaOf', 'projectRead', 'protectRead', 'protectedSchemaOf', 'validateWrite', 'writeSchemaOf',
]);

assert.deepEqual(Object.keys(enforcement).sort(), ['ENFORCEMENT_REASON_CODES', 'METRIC_NAMES', 'createOwner', 'enforceRead', 'enforceWrite', 'listPresenterOf']);

// I1-07: the audit port and the Retraced adapter.
assert.deepEqual(Object.keys(audit).sort(), ['validateAuditEvent']);
assert.deepEqual(Object.keys(retraced).sort(), ['DEFAULT_CRUD', 'RETRACED_API', 'createRetracedSink', 'retracedEventOf', 'retracedTargetIdOf']);

await assert.rejects(import('@accesskit/facade'), { code: 'ERR_MODULE_NOT_FOUND' });
for (const deep of ['@accesskit/contract/dist/schema.js', '@accesskit/gateway/dist/index.js', '@accesskit/gateway/dist/route.js', '@accesskit/gateway/dist/json.js', '@accesskit/gateway/dist/bearer.js', '@accesskit/gateway/dist/mark.js', '@accesskit/gateway/route', '@accesskit/gateway/dist/facade/read.js', '@accesskit/gateway/dist/facade/fixed.js', '@accesskit/gateway/dist/facade/response.js', '@accesskit/identity-jose/dist/jwks.js', '@accesskit/identity-jose/dist/keys.js', '@accesskit/identity-jose/dist/profile.js', '@accesskit/audit-kysely/dist/index.js', '@accesskit/plan-kysely/dist/index.js', '@accesskit/plan-kysely/dist/cursor.js', '@accesskit/plan-kysely/dist/list.js', '@accesskit/plan-kysely/dist/names.js', '@accesskit/dlp-secretlint/dist/port.js', '@accesskit/dlp-detectors', '@accesskit/dlp-detectors/dist/fold.js', '@accesskit/dlp/dist/scan.js', '@accesskit/audit/dist/event.js', '@accesskit/audit/dist/retraced.js', '@accesskit/enforcement/dist/common.js', '@accesskit/core/dist/authorize.js', '@accesskit/core/dist/compiled-registry.js', '@accesskit/provider-casl/dist/provider.js', '@accesskit/protector-json/dist/project.js', '@accesskit/protector-json/dist/protect.js', '@accesskit/protector-json/testing']) {
  await assert.rejects(import(deep), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }, deep);
}

const r = core.compilePolicy(policy, policyRef, catalog, catalogRef, casl.createCaslProvider());
assert.equal(r.status, 'ok', JSON.stringify(r));
const profile = protector.compileProtectionProfile(r.compiled, {
  profileId: 'consumer', revision: 1, resourceType: 'Ticket', action: 'read', mask: '***', rules: [{ field: 'internalNote', effect: 'mask' }],
});
assert.equal(profile.status, 'ok', JSON.stringify(profile));
let n = 0;
let projected = 0;
let sealed = 0;
let written = 0;
let enforced = 0;
let cancelled = 0;
for (const c of load('authorization-cases.json').cases) {
  const d = core.authorize(r.compiled, { principal: c.principal, resource: c.resource, action: c.action, expectedAccessEpoch: c.expectedAccessEpoch });
  assert.equal(d.outcome, c.expected.outcome, c.id);
  if (c.expected.reasonCode) assert.equal(d.reasonCode, c.expected.reasonCode, c.id);
  if (c.expected.fields) assert.deepEqual([...d.fields].sort(), [...c.expected.fields].sort(), c.id);
  // Projection through the installed protector-json: it must see the consumer's single core
  // instance (a second copy would not know this CompiledPolicy and would refuse every decision).
  if (d.outcome === 'allow' && c.action === 'read') {
    const values = { id: c.resource.id, title: 'synthetic title', status: 'open', internalNote: 'synthetic note' };
    const p = protector.projectRead(r.compiled, d, { type: c.resource.type, id: c.resource.id, tenantId: c.resource.tenantId, version: c.resource.version, values });
    assert.equal(p.status, 'ok', `${c.id} ${JSON.stringify(p)}`);
    assert.deepEqual(Object.keys(p.dto).sort(), [...d.fields].sort(), c.id);
    projected++;
    // Sealed bytes from the installed package: valid UTF-8 JSON, the mask applied.
    const s = protector.protectRead(profile.protection, d, { type: c.resource.type, id: c.resource.id, tenantId: c.resource.tenantId, version: c.resource.version, values });
    assert.equal(s.status, 'protected', `${c.id} ${JSON.stringify(s)}`);
    const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(s.response.copyBytes()));
    if (d.fields.includes('internalNote')) assert.equal(body.internalNote, '***', c.id);
    // The installed entry owns the snapshot and seal even with async inspection.
    const source = { type: c.resource.type, id: c.resource.id, tenantId: c.resource.tenantId, version: c.resource.version, values };
    const inspected = await protector.protectRead(profile.protection, d, source, async fields => {
      assert.deepEqual(fields.map(f => f.field).sort(), d.fields.filter(f => f !== 'internalNote').sort());
      return { mask: '***', redactions: [], detectorVersions: ['test@1'], findingCount: 0 };
    });
    assert.equal(inspected.status, 'protected', c.id);
    assert.deepEqual(inspected.response.copyBytes(), s.response.copyBytes(), c.id);
    assert.deepEqual(inspected.response.evidence.detectorVersions, ['test@1']);
    const failed = await protector.protectRead(profile.protection, d, source, async () => undefined);
    assert.deepEqual(failed, { status: 'error', reasonCode: 'INVALID_DETECTION' });
    sealed++;
    // The same read through the installed enforcement: exactly the same sealed bytes (one core and
    // one protector-json instance shared by all three packages).
    const e = await enforcement.enforceRead({
      compiled: r.compiled, protection: profile.protection, resourceId: c.resource.id, principal: c.principal, expectedAccessEpoch: c.expectedAccessEpoch,
      load: () => ({ resource: c.resource, values }),
    });
    assert.equal(e.status, 'deliver', `${c.id} ${JSON.stringify(e)}`);
    assert.deepEqual(Buffer.from(e.response.copyBytes()), Buffer.from(s.response.copyBytes()), c.id);
    // I3-04d: a list page's presenter gives the same bytes for the same decision and row.
    const presented = await enforcement.listPresenterOf({ protection: profile.protection }).present({ decision: d, source: { type: c.resource.type, id: c.resource.id, tenantId: c.resource.tenantId, version: c.resource.version, values } });
    assert.equal(presented.status, 'deliver', `${c.id} ${JSON.stringify(presented)}`);
    assert.deepEqual(Buffer.from(presented.item.copyBytes()), Buffer.from(s.response.copyBytes()), c.id);
    enforced++;
    // E1-02 with the platform's own AbortController and AbortSignal.timeout: the latest claim
    // owns the result; a superseded read is aborted and delivers nothing.
    const owner = enforcement.createOwner();
    const runs = [0, 1].map(() => {
      const controller = new AbortController();
      const claim = owner.claim(() => controller.abort());
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const running = enforcement.enforceRead({
        compiled: r.compiled, protection: profile.protection, resourceId: c.resource.id, principal: c.principal, expectedAccessEpoch: c.expectedAccessEpoch,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        load: () => gate.then(() => ({ resource: c.resource, values })),
        finalCheck: ({ accessEpoch, resourceVersion }) => accessEpoch === c.expectedAccessEpoch && resourceVersion === c.resource.version,
      });
      return { claim, release, running };
    });
    for (const run of runs) run.release();
    const [old, latest] = await Promise.all(runs.map((run) => run.running));
    assert.deepEqual(bare(old), { status: 'refused', stage: 'load', reasonCode: 'ABORTED', staleRetry: false }, c.id);
    assert.equal(latest.status, 'deliver', c.id);
    // E1-03: the evidence through the installed package: the confirmation point, and no IDs.
    assert.deepEqual([old.evidence.outcome, old.evidence.reasonCode, latest.evidence.confirmedBy], ['refused', 'ABORTED', 'final_check'], c.id);
    for (const id of [c.principal.id, c.resource.id, c.resource.tenantId]) assert.ok(!JSON.stringify(latest.evidence).includes(`"${id}"`), c.id);
    assert.equal(owner.settle(runs[0].claim, () => {}), false);
    assert.equal(owner.settle(runs[1].claim, () => {}), true);
    cancelled++;
  }
  // Write validation through the installed package: the allowed fields pass, a read-only one does not.
  if (d.outcome === 'allow' && c.action === 'update') {
    const target = { type: c.resource.type, id: c.resource.id, tenantId: c.resource.tenantId, version: c.resource.version, action: 'update' };
    const changes = Object.fromEntries(d.fields.map((f) => [f, `synthetic ${f}`]));
    const w = protector.validateWrite(r.compiled, d, target, changes);
    assert.equal(w.status, 'ok', `${c.id} ${JSON.stringify(w)}`);
    assert.deepEqual({ ...protector.validateWrite(r.compiled, d, target, { ...changes, internalNote: 'x' }) }, { status: 'error', reasonCode: 'FIELD_NOT_ALLOWED' }, c.id);
    written++;
    // A guarded write through the installed enforcement: the commit sees only the validated changes.
    const commits = [];
    const counted = [];
    const e = await enforcement.enforceWrite({
      compiled: r.compiled, resourceType: 'Ticket', action: 'update', resourceId: c.resource.id, principal: c.principal, expectedAccessEpoch: c.expectedAccessEpoch,
      input: { ...changes }, load: () => c.resource, commit: (command) => { commits.push(command); return { status: 'committed' }; },
      metrics: { increment: (name, labels) => { counted.push(name); if (counted.length === 1) throw new Error('metrics down'); } },
    });
    assert.deepEqual(bare(e), { status: 'committed', staleRetry: false }, c.id);
    // E1-03: the counters went to the port; the one it failed to take is in the evidence.
    assert.deepEqual(counted, ['authz_decision', 'enforcement_result'], c.id);
    assert.deepEqual([e.evidence.outcome, e.evidence.metricsFailures], ['committed', 1], c.id);
    assert.deepEqual({ ...commits[0].changes }, changes, c.id);
    assert.equal(commits[0].accessEpoch, c.expectedAccessEpoch, c.id);
  }
  n++;
}
assert.ok(projected > 0 && sealed === projected && enforced === projected && cancelled === projected);
assert.ok(protector.outputSchemaOf(r.compiled, 'Ticket', 'read'));
// I1-02 (ADR-038): a list plan from the installed core; an agent's read plan has the restricted deny.
const plan = core.planAccess(r.compiled, { id: 'u-agent', kind: 'human', tenantId: policy.tenantId, active: true, membershipActive: true, roles: ['agent'], accessEpoch: 'e1' }, 'Ticket', 'read', 'e1');
assert.equal(plan.status, 'ok');
assert.deepEqual(plan.noDeny, [[{ field: 'restricted', op: 'eq', value: true }]]);
assert.ok(Object.isFrozen(plan) && Object.isFrozen(plan.anyGrant));
assert.ok(written > 0 && protector.writeSchemaOf(r.compiled, 'Ticket', 'update'));
// No provider: compile fails closed (A01).
assert.deepEqual({ ...core.compilePolicy(policy, policyRef, catalog, catalogRef, undefined) }, { status: 'error', reasonCode: 'INVALID_POLICY', stage: 'provider' });
// I1-07: an audit event through the installed port and adapter, to an in-process fetch.
const auditEvent = {
  eventId: 'e-consumer', type: 'ticket.update', occurredAt: '2026-12-05T00:00:00.000Z',
  scope: { tenantId: policy.tenantId, resourceType: 'Ticket', resourceId: 't-1' },
  decision: { subjectId: 'u-1', subjectKind: 'human', action: 'update', outcome: 'allow', policyRef: { id: policy.id, revision: policy.revision, digest: `sha256:${'0'.repeat(64)}` } },
  operation: { operationId: 'o-1', decisionId: 'd-1', status: 'committed', resourceVersion: '2', changedFields: ['title'] },
};
const checked = audit.validateAuditEvent(auditEvent);
assert.equal(checked.status, 'ok');
const sent = [];
const sink = retraced.createRetracedSink({
  baseUrl: 'https://audit.example.invalid', projectId: 'p1', token: 'consumer-token',
  fetch: async (url, init) => { sent.push({ url, init }); return new Response('{"id":"a1","hash":"h1"}', { status: 201 }); },
});
assert.deepEqual(await sink.deliver(checked.event, { signal: AbortSignal.timeout(1000) }), { status: 'delivered', receipt: { id: 'a1', hash: 'h1' } });
assert.equal(sent[0].url, 'https://audit.example.invalid/publisher/v1/project/p1/event');
assert.equal(JSON.parse(sent[0].init.body).fields.eventId, 'e-consumer');

// D2-01: a scan through the installed DLP package, with an in-process detector.
assert.deepEqual(Object.keys(dlp).sort(), ['DLP_LIMITS', 'compileDlpProfile', 'createScanner']);
const dlpProfile = dlp.compileDlpProfile({
  profileId: 'consumer', revision: 1, direction: 'output', detectors: [{ id: 'phone', version: '1', required: true }],
  classifications: { 'contact.phone': 'redact' }, mask: '[REDACTED]',
});
assert.equal(dlpProfile.status, 'ok');
const phone = { id: 'phone', version: '1', port: { detect: async (text) => ({ status: 'ok', findings: [{ detectorId: 'phone', detectorVersion: '1', classification: 'contact.phone', start: 5, end: 18 }] }) } };
const scanned = await dlp.createScanner(dlpProfile.profile, [phone]).scan('call 090-0000-0000 now', { signal: AbortSignal.timeout(1000) });
assert.deepEqual([scanned.status, scanned.text], ['redact', 'call [REDACTED] now']);
assert.deepEqual(scanned.ranges.map((x) => [...x]), [[5, 18]]);

// D2-01b: a read through the installed enforcement with an output scanner of the installed dlp
// (one protector-json instance: the draft of enforcement is sealed by the same package).
const allowedRead = load('authorization-cases.json').cases.find((c) => c.action === 'read' && c.expected.outcome === 'allow');
const seenByDetector = [];
const quiet = { id: 'quiet', version: '1', port: { detect: async (text) => { seenByDetector.push(text); return { status: 'ok', findings: [] }; } } };
const outProfile = dlp.compileDlpProfile({
  profileId: 'consumer-read', revision: 1, direction: 'output', detectors: [{ id: 'quiet', version: '1', required: true }],
  classifications: { 'contact.phone': 'redact' }, mask: '[REDACTED]',
});
assert.equal(outProfile.status, 'ok');
const withDlp = await enforcement.enforceRead({
  compiled: r.compiled, protection: profile.protection, resourceId: allowedRead.resource.id, principal: allowedRead.principal, expectedAccessEpoch: allowedRead.expectedAccessEpoch,
  signal: AbortSignal.timeout(1000), dlp: dlp.createScanner(outProfile.profile, [quiet]),
  load: () => ({ resource: allowedRead.resource, values: { id: allowedRead.resource.id, title: 'synthetic title', status: 'open', internalNote: 'synthetic note' } }),
});
assert.equal(withDlp.status, 'deliver', JSON.stringify(withDlp));
assert.deepEqual([withDlp.evidence.dlp.outcome, withDlp.evidence.dlp.scanned, [...withDlp.response.evidence.detectorVersions]], ['allow', seenByDetector.length, ['quiet@1']]);
assert.ok(!seenByDetector.includes('synthetic note'), 'a field the profile masks is not scanned');

// D2-02a: the fixed detectors from the installed package, through the installed scanner.
assert.deepEqual(Object.keys(dlpEmail).sort(), ['EMAIL_CLASSIFICATION', 'EMAIL_DETECTOR_ID', 'EMAIL_DETECTOR_VERSION', 'emailDetector', 'findEmails']);
assert.deepEqual(Object.keys(dlpPhone).sort(), ['PHONE_CLASSIFICATION', 'PHONE_DETECTOR_ID', 'PHONE_DETECTOR_VERSION', 'findPhones', 'phoneDetector', 'phoneFold']);
assert.deepEqual(Object.keys(dlpOffsets).sort(), ['codePointRangeToUtf16', 'isRangeOf', 'widthFold']);
// The library the installed phone detector loads (its own dependency, not the consumer's).
const libphonenumber = JSON.parse(readFileSync(createRequire(resolveHere('@accesskit/dlp-detectors/phone')).resolve('libphonenumber-js/package.json'), 'utf8')).version;
assert.equal(dlpPhone.PHONE_DETECTOR_VERSION.split('+libphonenumber-js.')[1], libphonenumber);
const contacts = dlp.compileDlpProfile({
  profileId: 'consumer-contacts', revision: 1, direction: 'output',
  detectors: [{ id: 'email', version: dlpEmail.EMAIL_DETECTOR_VERSION, required: true }, { id: 'phone', version: dlpPhone.PHONE_DETECTOR_VERSION, required: true }],
  classifications: { 'contact.email': 'redact', 'contact.phone': 'redact' }, mask: '[REDACTED]',
});
assert.equal(contacts.status, 'ok', JSON.stringify(contacts));
const contactScan = await dlp.createScanner(contacts.profile, [dlpEmail.emailDetector(), dlpPhone.phoneDetector()])
  .scan('mail user@example.invalid or call ０９０−１２３４−５６７８.', { signal: AbortSignal.timeout(2000) });
assert.deepEqual([contactScan.status, contactScan.text], ['redact', 'mail [REDACTED] or call [REDACTED].']);
assert.deepEqual(dlpOffsets.codePointRangeToUtf16('\u{1F600}ab', 1, 3), [2, 4]);

// D2-02b: the Secretlint adapter from the installed package (its offsets come from the installed
// dlp-detectors tarball), through the installed scanner.
assert.deepEqual(Object.keys(dlpSecretlint).sort(), ['SECRETLINT_CLASSIFICATION', 'SECRETLINT_DETECTOR_ID', 'SECRETLINT_DETECTOR_VERSION', 'SECRETLINT_RULE_IDS', 'secretlintDetector']);
const secretlintHere = createRequire(resolveHere('@accesskit/dlp-secretlint'));
const secretlintLib = JSON.parse(readFileSync(secretlintHere.resolve('@secretlint/core/package.json'), 'utf8')).version;
assert.equal(dlpSecretlint.SECRETLINT_DETECTOR_VERSION.split('+secretlint.')[1], secretlintLib);
assert.ok(realpathSync(secretlintHere.resolve('@accesskit/dlp-detectors/offsets')).startsWith(realpathSync(process.cwd())));
const secrets = dlp.compileDlpProfile({
  profileId: 'consumer-secrets', revision: 1, direction: 'output',
  detectors: [{ id: 'secretlint', version: dlpSecretlint.SECRETLINT_DETECTOR_VERSION, required: true }],
  classifications: { 'secret.credential': 'redact' }, mask: '[REDACTED]',
});
assert.equal(secrets.status, 'ok', JSON.stringify(secrets));
const syntheticToken = ['gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join(''); // synthetic, assembled at run time
const secretScan = await dlp.createScanner(secrets.profile, [dlpSecretlint.secretlintDetector()])
  .scan(`😀 token ${syntheticToken} end`, { signal: AbortSignal.timeout(2000) });
assert.deepEqual([secretScan.status, secretScan.text], ['redact', '😀 token [REDACTED] end']);

// I3-01a: the plan adapter with the consumer's own Kysely (one instance: the adapter's peer resolves
// to it), compiled for PostgreSQL without a connection. The plan comes from the installed core.
assert.deepEqual(Object.keys(planKysely).sort(), ['attributesOf', 'checkMapping', 'checkRls', 'pageOf', 'whereOf', 'withAuthzContext']);
// I3-04a: the shared cursor store.
assert.deepEqual(Object.keys(planKyselyCursor).sort(), [
  'checkCursorTable', 'cursorTableStatements', 'findCursor', 'forgetCursor', 'issueCursor', 'refusalAfterPlan', 'refusalBeforePlan', 'sweepExpired',
]);
assert.equal(planKyselyCursor.cursorTableStatements().length, 6);
// I3-04b: the list page and the confirmation after a decision.
assert.deepEqual(Object.keys(planKyselyList).sort(), ['MAX_LIST_LIMIT', 'checkListResource', 'epochConfirmed', 'listPage', 'policyHolds', 'rowsChanged']);
assert.equal(planKyselyList.policyHolds({ accessEpoch: 't3.p1' }, 3), true);
const kyselyHere = realpathSync(resolveHere('kysely'));
assert.equal(realpathSync(createRequire(resolveHere('@accesskit/plan-kysely')).resolve('kysely')), kyselyHere);
const pgDb = new Kysely({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (k) => new PostgresIntrospector(k), createQueryCompiler: () => new PostgresQueryCompiler() } });
const listPlan = core.planAccess(r.compiled, { id: 'user-a', kind: 'human', tenantId: 'org-a', roles: ['employee'], active: true, membershipActive: true, accessEpoch: '1' }, 'Ticket', 'read', '1');
assert.equal(listPlan.status, 'ok', JSON.stringify(listPlan));
const ticketMapping = { tenantColumn: 'tenant_id', idColumn: 'id', attributes: {
  ownerId: { column: 'owner_id', type: 'string', columnType: 'text' }, restricted: { column: 'restricted', type: 'boolean', columnType: 'boolean' },
  status: { column: 'status', type: 'string', columnType: 'text' }, priority: { column: 'priority', type: 'integer', columnType: 'bigint' },
} };
const listPage = planKysely.pageOf(pgDb.selectFrom('tickets').select('id'), listPlan, ticketMapping, { limit: 21 });
assert.equal(listPage.status, 'ok');
const listSql = listPage.query.compile();
assert.match(listSql.sql, /^select "id" from "tickets" where \(.*\) order by "id" collate "C" limit \$[0-9]+$/);
assert.ok(listSql.parameters.includes('org-a') && listSql.parameters.includes('user-a') && !listSql.sql.includes('user-a'));
// I3-04c: the audit outbox, its peers the consumer's own Kysely and audit package; an invalid event
// is refused before any query (the dummy driver never answers one).
assert.deepEqual(Object.keys(auditKysely).sort(), [
  'checkOutboxTable', 'claimNext', 'deliverOnce', 'enqueueAuditEvent', 'markDead', 'markDelivered', 'markRetry', 'outboxGrantStatements', 'outboxTableStatements', 'release',
]);
assert.equal(auditKysely.outboxTableStatements({ tenantsTable: 'tenants' }).length, 5);
assert.equal(realpathSync(createRequire(resolveHere('@accesskit/audit-kysely')).resolve('kysely')), kyselyHere);
assert.equal(realpathSync(createRequire(resolveHere('@accesskit/audit-kysely')).resolve('@accesskit/audit')), realpathSync(resolveHere('@accesskit/audit')));
let enqueued;
await pgDb.transaction().execute(async (t) => {
  enqueued = await auditKysely.enqueueAuditEvent(t, { eventId: 'e-1' }).then(() => 'written', (e) => (e instanceof TypeError ? 'refused' : String(e)));
});
assert.equal(enqueued, 'refused');
await pgDb.destroy();

// G1-01b: the identity adapter (ADR-058) with jose from its own dependency; a synthetic ES256 key and
// token made here with Web Crypto.
assert.deepEqual(Object.keys(identityJose).sort(), [
  'ACCESS_TOKEN_ALGORITHMS', 'MAX_AUDIENCES', 'MAX_CLOCK_TOLERANCE_SECONDS', 'MAX_KEYS', 'MAX_PROFILES', 'MAX_SUBJECT_LENGTH', 'MAX_TOKEN_AGE_SECONDS', 'MAX_TOKEN_LENGTH',
  'REJECT_REASONS', 'compileTokenProfiles', 'createKeySet', 'isTokenProfiles', 'verifyAccessToken',
]);
const idp = 'https://idp.example.test';
const tokenProfiles = identityJose.compileTokenProfiles([{ id: 'idp', issuer: idp, audience: ['https://api.example.test'], algorithms: ['ES256'], tokenType: { typ: 'at+jwt' }, jwks: { url: `${idp}/jwks` } }]);
assert.equal(tokenProfiles.status, 'ok');
const es = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', es.publicKey);
const keySet = identityJose.createKeySet({ keys: [{ kty, crv, x, y, kid: 'k-1' }] }, tokenProfiles.profiles.profiles[0]);
assert.equal(keySet.status, 'ok');
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const input = `${b64({ alg: 'ES256', kid: 'k-1', typ: 'at+jwt' })}.${b64({ iss: idp, sub: 'svc-1', aud: 'https://api.example.test', exp: 2000000000 })}`;
const sig = Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, es.privateKey, new TextEncoder().encode(input))).toString('base64url');
const verified = await identityJose.verifyAccessToken(`${input}.${sig}`, { profiles: tokenProfiles.profiles, keys: new Map([['idp', keySet.keySet]]), now: new Date(1900000000000) });
assert.deepEqual(verified, { status: 'verified', profileId: 'idp', issuer: idp, subject: 'svc-1' });
// G1-01c: ./jwks with a fetch of the consumer's own that answers once (no network).
assert.deepEqual(Object.keys(identityJwks).sort(), ['JWKS_DEFAULTS', 'JWKS_OUTCOMES', 'createJwksVerifier']);
const asked = [];
const jwksVerifier = identityJwks.createJwksVerifier({
  profiles: tokenProfiles.profiles,
  fetch: async (url, init) => { asked.push([url, init.redirect, init.headers['accept-encoding']]); return new Response(JSON.stringify({ keys: [{ kty, crv, x, y, kid: 'k-1' }] }), { headers: { 'content-type': 'application/jwk-set+json' } }); },
});
assert.deepEqual(await jwksVerifier.verify(`${input}.${sig}`, new Date(1900000000000)), verified);
assert.deepEqual(await jwksVerifier.verify(`${input}.${sig}`, new Date(1900000001000)), verified);
// G1-01d: a signal ends only a wait for keys; with the keys cached, an aborted one changes nothing.
assert.deepEqual(await jwksVerifier.verify(`${input}.${sig}`, new Date(1900000001500), AbortSignal.abort()), verified);
// G1-01e: the fetch asks for identity (DOC-14 option A); the closed outcomes include `encoding`.
assert.deepEqual(asked, [[`${idp}/jwks`, 'manual', 'identity']]);
assert.deepEqual([...identityJwks.JWKS_OUTCOMES], ['ok', 'timeout', 'too_large', 'bad_status', 'encoding', 'bad_type', 'bad_json', 'bad_key', 'network']);

// G1-02b: the gateway with Hono from its own dependency, through fetch(Request) only (no server).
// G1-03c: its routes are built by the installed @accesskit/gateway/facade (ADR-060 §2); an unmarked one is refused.
assert.deepEqual(Object.keys(gateway).sort(), ['ANSWER_STATUSES', 'ERROR_CODES', 'GATEWAY_EVENT_KINDS', 'GATEWAY_LIMITS', 'METHODS', 'UNMATCHED_ROUTE', 'bearerToken', 'createBearerAuthenticator', 'createGateway']);
assert.deepEqual(Object.keys(facade).sort(), ['COMMIT_REJECTIONS', 'MAX_FIXED_BYTES', 'UPSTREAM_USES', 'fixedRoute', 'listRoute', 'readRoute', 'receiptRoute', 'upstreamLoad', 'writeRoute']);
const okAuth = async (headers) => (headers.get('authorization') === 'Bearer ok' ? { status: 'authenticated', principal: 'svc-1' } : { status: 'rejected' });
assert.throws(() => gateway.createGateway({ routes: [{ method: 'GET', path: '/v1/raw', handle: async () => ({ status: 200, body: {} }) }], authenticate: okAuth }), TypeError);
const original = facade.fixedRoute({ path: '/v1/health', body: { ok: true } });
for (const copy of [{ ...original }, { ...original, handle: async () => ({ status: 200, body: {} }) }]) {
  assert.throws(() => gateway.createGateway({ routes: [copy], authenticate: okAuth }), TypeError);
}
const answers = [];
const committedChanges = [];
const allowedUpdate = load('authorization-cases.json').cases.find((c) => c.action === 'update' && c.expected.outcome === 'allow' && c.resource.id === allowedRead.resource.id);
const gw = gateway.createGateway({
  routes: [facade.readRoute({
    path: '/v1/tickets/:id',
    prepare: ({ id }) => (id !== allowedRead.resource.id ? undefined : {
      compiled: r.compiled, protection: profile.protection, principal: allowedRead.principal, expectedAccessEpoch: allowedRead.expectedAccessEpoch,
      load: () => ({ resource: allowedRead.resource, values: { id: allowedRead.resource.id, title: 'synthetic title', status: 'open', internalNote: 'synthetic note' } }),
      finalCheck: () => true,
    }),
  }), facade.receiptRoute({
    path: '/v1/operations/:id',
    prepare: () => ({ lookup: () => undefined, visible: () => true }),
  }), facade.listRoute({
    path: '/v1/tickets', statuses: ['open'],
    prepare: () => ({
      compiled: r.compiled, protection: profile.protection, principal: allowedRead.principal,
      expectedAccessEpoch: allowedRead.expectedAccessEpoch,
      select: () => ({ status: 'ok', rows: [] }), checkItem: () => true, finish: status => ({ status }),
    }),
  }), facade.fixedRoute({ path: '/v1/health', body: { ok: true } }),
  // G1-03d: a PATCH by writeRoute (ADR-060 §3): the commit gets only the validated changes; the answer
  // is the receipt and the item authorized again. RV-01: confirm (the decision still stands now, the
  // host's own authorization included) is what lets a 400 or 409 be answered; without it they are 404.
  facade.writeRoute({
    path: '/v1/tickets/:id',
    prepare: ({ id }) => (id !== allowedUpdate.resource.id ? undefined : {
      compiled: r.compiled, action: 'update', protection: profile.protection, principal: allowedUpdate.principal, expectedAccessEpoch: allowedUpdate.expectedAccessEpoch,
      load: () => ({ resource: allowedUpdate.resource, values: { id: allowedUpdate.resource.id, title: 'synthetic title', status: 'open', internalNote: 'synthetic note' } }),
      commit: (command) => {
        committedChanges.push({ ...command.changes });
        return { status: 'committed', after: { resource: { ...allowedUpdate.resource, version: 'v-next' }, values: { id: allowedUpdate.resource.id, title: 'synthetic title', status: 'open', internalNote: 'synthetic note' } }, receipt: { operationId: 'op-consumer' } };
      },
      finalCheck: () => true, prior: () => undefined, visible: () => true,
      confirm: ({ resourceVersion, accessEpoch }) => resourceVersion === allowedUpdate.resource.version && accessEpoch === allowedUpdate.expectedAccessEpoch,
    }),
  })],
  authenticate: okAuth,
  metrics: { increment: (name, labels) => answers.push([name, labels.route, labels.status]) },
});
const at = (method, path, headers = { authorization: 'Bearer ok' }) => gw.fetch(new Request(`http://consumer.test${path}`, { method, headers }));
// G1-02e: a 200 carries the decision's version as its etag (DOC-10 (b)); 401 is unauthenticated (DOC-10 (d)).
const tag = await at('GET', `/v1/tickets/${allowedRead.resource.id}`);
assert.equal(tag.status, 200);
assert.equal(tag.headers.get('etag'), `"${allowedRead.resource.version}"`);
assert.equal((await tag.json()).id, allowedRead.resource.id);
assert.equal((await (await at('GET', `/v1/tickets/${allowedRead.resource.id}`, {})).json()).code, 'unauthenticated');
assert.deepEqual(await (await at('GET', '/v1/health')).json(), { ok: true });
assert.deepEqual(await (await at('GET', '/v1/tickets')).json(), { items: [] });
assert.equal((await at('GET', '/v1/operations/unknown')).status, 404);
assert.deepEqual(answers.slice(0, 3), [['gateway_answer', 'GET /v1/tickets/:id', '200'], ['gateway_answer', 'GET /v1/tickets/:id', '401'], ['gateway_answer', 'GET /v1/health', '200']]);
// G1-02e: the strict JSON check on its own (DOC-10 (c)).
assert.deepEqual(Object.keys(gatewayJson).sort(), ['parseStrictJson', 'withinJsonLimits']);
assert.equal(gatewayJson.parseStrictJson(new TextEncoder().encode('{"a":1,"a":2}'), { maxDepth: 16, maxNodes: 10000 }).status, 'invalid');
assert.equal(gatewayJson.withinJsonLimits('{"a":{"b":1}}', { maxDepth: 2, maxNodes: 10 }), false);
assert.equal((await at('GET', '/v1/tickets/t-none')).status, 404);
assert.equal((await at('HEAD', '/v1/tickets/t-1')).headers.get('allow'), 'GET, PATCH');
const patched = await gw.fetch(new Request(`http://consumer.test/v1/tickets/${allowedUpdate.resource.id}`, {
  method: 'PATCH', headers: { authorization: 'Bearer ok', 'content-type': 'application/json' },
  body: JSON.stringify({ operationId: 'op-consumer', expectedVersion: allowedUpdate.resource.version, patch: { title: 'renamed' } }),
}));
assert.equal(patched.status, 200, await patched.clone().text());
assert.equal(patched.headers.get('etag'), '"v-next"');
assert.deepEqual((await patched.json()).receipt, { operationId: 'op-consumer' });
assert.equal(committedChanges.length, 1);
assert.equal((await at('GET', '/v1/tickets/%74-1')).status, 404);
assert.equal((await at('GET', '/v1/tickets/t-1', {})).status, 401);
// G1-02c: Bearer authentication with the JWKS verifier above (its keys are cached: no new fetch).
const bearerGw = gateway.createGateway({
  routes: [facade.fixedRoute({ path: '/v1/me', body: { authenticated: true } })],
  authenticate: gateway.createBearerAuthenticator({
    verify: (token, time, signal) => jwksVerifier.verify(token, time, signal),
    now: () => new Date(1900000002000),
    resolve: async ({ profileId, subject }) => ({ status: 'authenticated', principal: { id: `${profileId}:${subject}` } }),
  }),
  limits: { maxConcurrent: 4 },
});
const me = (authorization) => bearerGw.fetch(new Request('http://consumer.test/v1/me', { headers: authorization === undefined ? {} : { authorization } }));
const meOk = await me(`Bearer ${input}.${sig}`);
assert.equal(meOk.status, 200);
assert.deepEqual(await meOk.json(), { authenticated: true });
assert.equal((await me(`Basic ${input}.${sig}`)).status, 401);
assert.equal((await me(`Bearer ${input}.${sig}x`)).status, 401);
assert.equal(asked.length, 1);

// V2-11: exercise the typed five-route composition with synthetic host state.
// Unknown resources have no write setup. Neither lookup may disclose a
// receipt when the host's final visibility check fails.
const principal = Object.freeze({ ...allowedRead.principal, roles: Object.freeze([...allowedRead.principal.roles]) });
const receipt = Object.freeze({
  operationId: 'op-1', purpose: 'update', status: 'committed', resourceType: 'Ticket',
  resourceId: allowedRead.resource.id, resourceVersion: 'v-next', committedAt: '2026-01-01T00:00:00Z',
});
let receiptVisible = true;
const prepared = [];
const ticketApp = ticketGateway({
  identity: {
    verify: (token, now, signal) => jwksVerifier.verify(token, now, signal),
    now: () => new Date(1900000002000),
    resolve: async ({ profileId, issuer, subject }) => profileId === 'idp' && issuer === idp && subject === 'svc-1'
      ? { status: 'authenticated', principal } : { status: 'rejected' },
  },
  monotonicNow: () => performance.now(),
  detail({ deadlineExpired }) { prepared.push(['detail', deadlineExpired()]); return undefined; },
  write({ deadlineExpired }) { prepared.push(['write', deadlineExpired()]); return undefined; },
  list({ principal: reader, deadlineExpired }) {
    prepared.push(['list', deadlineExpired()]);
    return {
      compiled: r.compiled, protection: profile.protection, principal: reader, expectedAccessEpoch: reader.accessEpoch,
      select: () => ({ status: 'ok', rows: [] }), checkItem: () => false,
      finish: status => ({ status: deadlineExpired() ? 503 : status }),
    };
  },
  receipt({ principal: reader, operationId }) {
    return {
      lookup: () => reader.id === principal.id && reader.tenantId === principal.tenantId &&
        operationId === receipt.operationId ? receipt : undefined,
      visible: () => receiptVisible,
    };
  },
});
const ticketFetch = (path, init) => ticketApp.fetch(new Request('http://consumer.test/v1/' + path, {
  headers: { authorization: `Bearer ${input}.${sig}`, 'content-type': 'application/json' }, ...init,
}));
assert.equal((await ticketFetch('tickets', { headers: {} })).status, 401);
assert.equal((await ticketFetch('tickets/unknown')).status, 404);
const ticketList = await ticketFetch('tickets');
assert.equal(ticketList.status, 200);
assert.deepEqual(await ticketList.json(), { items: [] });
assert.equal((await ticketFetch('tickets/unknown', {
  method: 'PATCH', body: JSON.stringify({ operationId: 'op-2', expectedVersion: '1', patch: { title: 'new' } }),
})).status, 404);
assert.deepEqual(prepared, [['detail', false], ['list', false], ['write', false]]);
const lookups = ['operations/op-1', 'operations?operationId=op-1'];
for (const path of lookups) {
  const response = await ticketFetch(path);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { receipt });
}
receiptVisible = false;
for (const path of lookups) {
  const response = await ticketFetch(path);
  assert.equal(response.status, 404);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const error = await response.json();
  assert.deepEqual(Object.keys(error).sort(), ['code', 'correlationId']);
  assert.equal(error.code, 'not_found');
}

console.log(JSON.stringify({ authorizationCases: n, projected, sealed, enforced, cancelled, written, providerVersion: r.compiled.providerVersion }));
