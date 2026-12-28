// ADR-069. The expected results are independent of the product projection.
import { compileProtectionProfile, protectRead, protectedSchemaOf } from '@accesskit-js/protector-json';
import { enforceRead, listPresenterOf } from '@accesskit-js/enforcement';
import { compileDlpProfile, createScanner } from '@accesskit-js/dlp';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Ajv from 'ajv';
import masks from './v2-16-masks.json' with { type: 'json' };
import { Type } from '@sinclair/typebox';
import { authorize } from '@accesskit-js/core';
import { all, clean, compile, contact, decode, options, prepare, principal, profile, resource, row, source } from '../consumer/structured.mjs';
import { Value } from '@sinclair/typebox/value';
import { akField, defineResourceContract } from '@accesskit-js/contract';

// Expected strings are test vectors shared with the isolated comparison, not a mask implementation.
function expectedMask(key, input) {
  const strategy = contact.index['entries[].' + key].meta.mask;
  const match = masks.find(([name, value]) => name === strategy && input === value);
  assert.ok(match, 'Missing fixture for ' + key);
  return match[2];
}

// Hand-written projection for the synthetic Contact fixture only.
async function expected(input, grants, inspect) {
  const compiled = compile(grants);
  if (compiled.status !== 'ok') return undefined;
  const decision = authorize(compiled.compiled, {
    principal: { id: 'user', tenantId: 'org-a', kind: 'human', roles: ['agent'],
      active: true, membershipActive: true, accessEpoch: '1' },
    resource: { type: 'Contact', id: 'one', version: '1', tenantId: 'org-a', attributes: {} },
    action: 'read', expectedAccessEpoch: '1',
  });
  if (decision.outcome !== 'allow') return undefined;
  const data = structuredClone(input);
  if (!Value.Check(contact.readSchema, data)) return undefined;
  const allowed = id => decision.fields.includes(id);
  const fields = [];
  const output = {};
  if (['body', 'name', 'phone', 'email'].some(allowed)) {
    output.entries = data.entries.map(item => {
      const entry = {};
      if (allowed('body')) {
        fields.push(item.body);
        entry.body = item.body;
      }
      if (allowed('email') && item.email !== undefined) {
        entry.email = expectedMask('email', item.email);
      }
      if (allowed('phone') && item.phone !== undefined) {
        entry.phone = expectedMask('phone', item.phone);
      }
      if (allowed('name')) entry.name = expectedMask('name', item.name);
      return entry;
    });
  }
  if (allowed('tag')) {
    fields.push(...data.tags);
    output.tags = data.tags;
  }
  if (allowed('ready')) output.flags = { ready: data.flags.ready };
  try {
    for (const text of fields) if (await inspect?.(text) !== true) return undefined;
  } catch {
    return undefined;
  }
  return output;
}

async function example(input, grants, inspect) {
  const setup = prepare(grants);
  if (!setup) return;
  const { protection, decision } = setup;
  const result = inspect ? await protectRead(protection, decision, source(input), async fields => {
    for (const { text } of fields) if (await inspect(text) !== true) return;
    return clean();
  }) : protectRead(protection, decision, source(input));
  return result.status === 'protected' ? decode(result.response) : undefined;
}

test('V2-16: the generated leaf IDs, masks and mandatory inspections match the independent table', async () => {
  assert.deepEqual(contact.readFields, all);
  assert.equal(compile(all).status, 'ok');
  for (const id of ['entries', 'note', 'unknown']) assert.notEqual(compile([id]).status, 'ok');
  assert.deepEqual(Object.values(contact.index).map(f => [f.path, f.meta.mask, f.meta.freeText]), [
    ['entries[].body', 'none', true], ['entries[].email', 'mask_email', false],
    ['entries[].phone', 'mask_phone_last4', false], ['entries[].name', 'redact_fixed', false],
    ['entries[].note', 'remove', false], ['tags[]', 'none', true], ['flags.ready', 'none', false],
  ]);
  const calls = [];
  const source = row();
  const pending = example(source, all, text => { calls.push(text); return true; });
  source.entries[1].body = 'changed';
  source.tags[1] = 'changed';
  const output = await pending;
  const validate = new Ajv().compile(contact.publicSchemas.read);
  assert.ok(validate(output));
  assert.equal(validate(row()), false);
  assert.deepEqual(calls, ['first', 'second', 'third', 'last']);
  assert.deepEqual(output, {
    entries: [
      { body: 'first', email: 'a***@example.test', phone: '***-****-4567', name: '***' },
      { body: 'second', name: '***' },
    ],
    tags: ['third', 'last'], flags: { ready: false },
  });
});

test('V2-16: each element excludes denied leaves, no parent or hidden grant, empty arrays survive', async () => {
  const calls = [];
  const inspect = text => { calls.push(text); return true; };
  assert.deepEqual(await example(row(), ['name', 'ready'], inspect),
    { entries: [{ name: '***' }, { name: '***' }], flags: { ready: false } });
  for (const id of ['entries', 'note', 'unknown']) assert.equal(await example(row(), [id], inspect), undefined);
  const short = row();
  short.entries[0].email = 'a@example.test';
  short.entries[0].phone = '123';
  assert.deepEqual(await example(short, ['email', 'phone'], inspect), { entries: [{ email: '***', phone: '***' }, {}] });
  const empty = { entries: [], tags: [], flags: { ready: true } };
  assert.deepEqual(await example(empty, all, inspect), empty);
  assert.deepEqual(calls, []);
});

test('V2-16: invalid last element refuses the entire input before inspection', async () => {
  for (const change of [
    r => { delete r.entries[1].body; }, r => { delete r.entries[1].note; },
    r => { r.entries[1].extra = 0; }, r => { r.entries[1].phone = null; },
    r => { r.tags[1] = 1; }, r => { delete r.tags[1]; }, r => { r.flags.extra = false; },
  ]) {
    const source = row();
    change(source);
    let calls = 0;
    assert.equal(await example(source, all, () => { calls++; return true; }), undefined);
    assert.equal(calls, 0);
  }
});

test('V2-16: missing inspection, refusal or failure on the final element yields no candidate', async () => {
  for (const inspect of [undefined, text => text !== 'last', text => {
    if (text === 'last') throw new Error('unavailable');
    return true;
  }]) assert.equal(await example(row(), all, inspect), undefined);
});

test('V2-16: all 63 nonempty leaf grants agree with the independent projection and inspection order', async () => {
  for (let bits = 1; bits < 2 ** all.length; bits++) {
    const grants = all.filter((_, i) => (bits & (1 << i)) !== 0);
    const actualCalls = [];
    const expectedCalls = [];
    const actual = await example(row(), grants, text => { actualCalls.push(text); return true; });
    const oracle = await expected(row(), grants, text => { expectedCalls.push(text); return true; });
    assert.deepEqual(actual, oracle, grants.join(','));
    assert.deepEqual(actualCalls, expectedCalls);
  }
  for (const [strategy, value, masked] of masks) {
    const key = { mask_email: 'email', mask_phone_last4: 'phone', redact_fixed: 'name' }[strategy];
    const input = row();
    input.entries[1][key] = value;
    assert.equal((await example(input, [key])).entries[1][key], masked);
  }
  const ambiguous = row();
  ambiguous.entries[0].email = 'a@b@example.test';
  ambiguous.entries[0].phone = 'ext: 1234';
  assert.deepEqual((await example(ambiguous, ['email', 'phone'])).entries[0], { email: '***', phone: '***' });
});

test('V2-16: reject drift, unsupported constraints, missing metadata and unsafe masks at startup', () => {
  const { compiled } = compile(all);
  for (const edit of [
    c => { c.version = '2'; }, c => { c.name = 'Other'; },
    c => { c.schema.additionalProperties = true; },
    c => { c.schema.properties.entries.items.additionalProperties = true; },
    c => { c.schema.properties.tags.items = { type: 'array', items: c.schema.properties.tags.items }; },
    c => { c.schema.properties.flags.properties.ready = { type: 'object', properties: {}, additionalProperties: false }; },
    c => { delete c.index['tags[]']; }, c => { c.index.extra = c.index['tags[]']; },
    c => { c.index['tags[]'].id = 'body'; }, c => { c.index['tags[]'].id = 'unknown'; },
    c => { c.index['tags[]'].path = 'flags.ready'; }, c => { c.index['tags[]'].type = 'integer'; },
    c => { delete c.schema.properties.tags.items['x-ak']; },
    c => { c.schema.properties.tags.items.pattern = '.'; },
    c => { c.index['entries[].email'].meta.freeText = true; c.schema.properties.entries.items.properties.email['x-ak'].freeText = true; },
    c => { c.schema.properties.entries.items.properties.email.maxLength = 2; },
    c => { c.schema.properties.entries.items.properties.email['x-ak'].writable = true; },
    c => { c.index['entries[].email'].meta.mask = 'none'; },
    c => { c.schema.properties.entries.items.properties.note['x-ak'].mask = 'none'; },
    c => { c.index['tags[]'].column = 'contacts'; },
  ]) {
    const changed = JSON.parse(JSON.stringify(options));
    edit(changed.structured.contract);
    assert.equal(compileProtectionProfile(compiled, profile, changed).reasonCode, 'INVALID_PROFILE', String(edit));
  }
  const copy = structuredClone(options);
  const { protection, decision } = prepare(all, copy);
  copy.structured.contract.schema.properties.entries.items.required.length = 0;
  const input = row();
  delete input.entries[0].body;
  assert.equal(protectRead(protection, decision, source(input)).reasonCode, 'INVALID_SOURCE');
  assert.doesNotMatch(JSON.stringify(protectedSchemaOf(protection)), /x-ak|RESTRICTED|note|contacts/);
});

test('V2-16: only unmasked concrete paths may change, with a bound row, safe copies and a final byte cap', async () => {
  const { protection, decision } = prepare();
  for (const key of ['id', 'version', 'tenantId', 'type']) {
    assert.equal(protectRead(protection, decision, { ...source(row()), [key]: 'other' }).reasonCode, 'BINDING_MISMATCH');
  }
  let calls = 0;
  const input = row();
  Object.defineProperty(input.entries[1], 'note', { enumerable: true, get() { calls++; return 'hidden'; } });
  assert.equal(protectRead(protection, decision, source(input)).reasonCode, 'INVALID_SOURCE');
  assert.equal(calls, 0);
  for (const field of ['body', 'entries[].body', 'entries[0].email', 'entries[0].note', 'tags[2]']) {
    const r = await protectRead(protection, decision, source(row()), async () => clean([{ field, ranges: [[0, 1]] }]));
    assert.deepEqual(r, { status: 'error', reasonCode: 'INVALID_DETECTION' });
  }
  const noEvidence = await protectRead(protection, decision, source(row()), async () => ({ ...clean(), detectorVersions: [] }));
  assert.equal(noEvidence.reasonCode, 'INVALID_DETECTION');
  const inspect = async () => clean([{ field: 'tags[1]', ranges: [[1, 3]] }]);
  const unicode = row();
  unicode.entries[1].body = '日本語📕"\n';
  const r = await protectRead(protection, decision, source(unicode), inspect);
  assert.deepEqual(decode(r.response).tags, ['third', 'l***t']);
  const length = r.response.copyBytes().length;
  r.response.copyBytes().fill(0);
  assert.equal(decode(r.response).entries[1].body, unicode.entries[1].body);
  for (const maxOutputBytes of [length, length - 1]) {
    const up = prepare(all, { ...options, maxOutputBytes });
    const result = await protectRead(up.protection, up.decision, source(unicode), inspect);
    assert.equal(result.status === 'protected' ? 'ok' : result.reasonCode, maxOutputBytes === length ? 'ok' : 'LIMIT_EXCEEDED');
  }
});

function scanner(calls, fail = false, required = true) {
  const spec = { id: 'text', version: '1', required };
  const result = compileDlpProfile({ profileId: 'text', revision: 1, direction: 'output', detectors: [spec],
    classifications: { 'contact.phone': 'redact' }, mask: '[MASK]' });
  assert.equal(result.status, 'ok');
  return createScanner(result.profile, [{ id: spec.id, version: spec.version, port: {
    async detect(text) {
      calls.push(text);
      if (fail && text === 'last') throw new Error('down');
      const findings = text === 'second' ? [{ detectorId: spec.id, detectorVersion: spec.version,
        classification: 'contact.phone', start: 0, end: 6 }] : [];
      return { status: 'ok', findings };
    },
  } }]);
}

test('V2-16: real detail and list composition, required detector failure and shared page budget', async () => {
  const { compiled, protection, decision } = prepare();
  const signal = new AbortController().signal;
  const read = dlp => enforceRead({ compiled, protection, resourceId: 'one', principal, expectedAccessEpoch: '1',
    signal, dlp, load: () => ({ resource, values: row() }) });
  const input = { decision, source: source(row()) };
  const calls = [];
  const dlp = scanner(calls);
  const one = await read(dlp);
  assert.equal(one.status, 'deliver', JSON.stringify(one));
  assert.deepEqual(calls, ['first', 'second', 'third', 'last']);
  const page = listPresenterOf({ protection, dlp, signal });
  assert.deepEqual(page.shownFields, []);
  const item = await page.present(input);
  assert.equal(item.status, 'deliver');
  assert.deepEqual(one.response.copyBytes(), item.item.copyBytes());
  assert.equal(decode(one.response).entries[1].body, '[MASK]');
  for (const missing of [undefined, scanner([], true), scanner([], false, false)]) {
    const detail = await read(missing);
    assert.ok(!('response' in detail));
    const failed = await listPresenterOf({ protection, dlp: missing, signal }).present(input);
    assert.equal(failed.status, 'refuse');
    assert.ok(!('item' in failed));
  }
  const large = row();
  large.entries[0].body = 'a'.repeat(33000);
  const shared = listPresenterOf({ protection, dlp, signal });
  assert.equal((await shared.present({ decision, source: source(large) })).status, 'deliver');
  assert.equal((await shared.present({ decision, source: source(large) })).reasonCode, 'TEXT_TOO_LARGE');
});

test('V2-16: nullable scalars, nested arrays, Unicode bounds and final validation after replacement', async () => {
  const definition = defineResourceContract({
    name: 'Contact', version: '1', tenantColumn: 'tenant_id', versionColumn: 'revision',
    readSchema: Type.Object({
      groups: Type.Array(Type.Object({
        labels: Type.Array(akField(Type.Union([Type.String({ maxLength: 2 }), Type.Null()]),
          { sensitivity: 'INTERNAL', freeText: true }), { maxItems: 2 }),
        count: Type.Optional(akField(Type.Integer({ minimum: 0, maximum: 2 }), { sensitivity: 'PUBLIC' })),
        state: akField(Type.Union([Type.Literal('on'), Type.Literal('off')]), { sensitivity: 'PUBLIC' }),
      }), { minItems: 1 }),
      private: Type.Object({ note: akField(Type.String(), { sensitivity: 'RESTRICTED' }) }),
    }),
    fieldMappings: [
      { id: 'label', path: 'groups[].labels[]', column: 'groups' },
      { id: 'count', path: 'groups[].count', column: 'groups' },
      { id: 'state', path: 'groups[].state', column: 'groups' },
      { id: 'note', path: 'private.note', column: 'private' },
    ],
  });
  const { compiled } = compile(definition.readFields, definition);
  const decision = authorize(compiled, { principal, resource, action: 'read', expectedAccessEpoch: '1' });
  const setup = compileProtectionProfile(compiled, profile, { structured: { version: '1', contract: definition.readProtection } });
  assert.equal(setup.status, 'ok');
  const read = (groups, inspect = async () => clean()) => protectRead(setup.protection, decision, source({
    groups, private: { note: 'hidden' },
  }), inspect);
  const first = { labels: [null, '📕a'], state: 'on' };
  const second = { labels: [], count: 0, state: 'off' };
  const result = await read([first, second]);
  assert.deepEqual(decode(result.response), { groups: [first, second] });
  for (const groups of [[], [{ ...first, labels: ['a', 'b', 'c'] }], [{ ...first, labels: ['xxx'] }],
    [first, { ...second, count: 3 }], [{ ...second, count: 0.5 }], [{ ...second, state: 'maybe' }]]) {
    assert.equal((await read(groups)).reasonCode, 'INVALID_SOURCE');
  }
  const change = end => async () => clean([{ field: 'groups[0].labels[1]', ranges: [[0, end]] }]);
  assert.equal((await read([first], change(1))).reasonCode, 'INVALID_DETECTION');
  assert.equal((await read([first], change(2))).reasonCode, 'OUTPUT_INVALID');
});

test('V2-16: writable and identifier masks fail at startup, DLP cannot redact a writable value', async () => {
  const make = (id, writable = false, mask = 'none') => defineResourceContract({
    name: 'Contact', version: '1', tenantColumn: 'tenant_id', versionColumn: 'revision',
    readSchema: Type.Object({ [id]: akField(Type.String(), { sensitivity: 'INTERNAL', freeText: false, mask, writable }) }),
    fieldMappings: [{ id, path: id, column: id }],
  });
  const init = def => {
    const { compiled } = compile(def.readFields, def);
    return { compiled, ...compileProtectionProfile(compiled, profile, { structured: { version: '1', contract: def.readProtection } }) };
  };
  for (const def of [make('id', false, 'mask_email'), make('title', true, 'redact_fixed')]) {
    assert.equal(init(def).reasonCode, 'INVALID_PROFILE');
  }
  const { compiled, protection } = init(make('title', true));
  const decision = authorize(compiled, { principal, resource, action: 'read', expectedAccessEpoch: '1' });
  const r = await protectRead(protection, decision, source({ title: 'text' }),
    async () => clean([{ field: 'title', ranges: [[0, 1]] }]));
  assert.equal(r.reasonCode, 'REDACT_WRITABLE');
});

test('V2-16: profile removal and blocking apply by ID, never by the JSON parent', async () => {
  const read = async rules => {
    const { protection, decision } = prepare(all, options, { ...profile, rules, mask: '[fixed]' });
    return protectRead(protection, decision, source(row()), async fields => {
      assert.deepEqual(fields.map(f => f.field), ['tags[0]', 'tags[1]']);
      return clean();
    });
  };
  const result = await read([{ field: 'body', effect: 'remove' }, { field: 'email', effect: 'mask' }]);
  assert.deepEqual(decode(result.response).entries, [{ email: '[fixed]', phone: '***-****-4567', name: '***' }, { name: '***' }]);
  assert.equal((await read([{ field: 'tag', effect: 'block' }])).reasonCode, 'BLOCKED_FIELD');
});

function scalarContact(schema, freeText = false) {
  const definition = defineResourceContract({
    name: 'Contact', version: '1', tenantColumn: 'tenant_id', versionColumn: 'revision',
    readSchema: Type.Object({ label: akField(schema, { sensitivity: 'INTERNAL', writable: true, freeText }) }),
    fieldMappings: [{ path: 'label', id: 'label', column: 'label' }],
  });
  const { compiled } = compile(definition.readFields, definition);
  const decision = authorize(compiled, { principal, resource, action: 'read', expectedAccessEpoch: '1' });
  const setup = compileProtectionProfile(compiled, profile, { structured: { version: '1', contract: definition.readProtection } });
  assert.equal(setup.status, 'ok');
  return { definition, compiled, decision, protection: setup.protection };
}

test('R-01: internal, public and structured validation agree on Unicode and safe integer bounds', () => {
  for (const [schema, cases] of [
    [Type.String({ maxLength: 2 }), [['📕a', true], ['📕📕', true], ['📕ab', false], ['', true]]],
    [Type.Union([Type.String({ minLength: 2 }), Type.Null()]), [['📕', false], ['📕a', true], [null, true]]],
    [Type.Integer(), [[2 ** 53, false], [-(2 ** 53), false], [Number.MAX_SAFE_INTEGER, true], [Number.MIN_SAFE_INTEGER, true]]],
    [Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]), [[0, false], [1, true], [2 ** 53, false], [null, true]]],
    [Type.Integer({ maximum: -1 }), [[0, false], [-1, true], [-(2 ** 53), false]]],
  ]) {
    const { definition: c, decision, protection } = scalarContact(schema);
    const checks = [
      [c.readSchema, c.publicSchemas.read, row => row],
      [c.listEnvelopeSchema, c.publicSchemas.list, row => ({ items: [row] })],
      [c.patchSchema, c.publicSchemas.patch, row => ({ operationId: 'op', expectedVersion: '1', patch: row })],
    ].map(([internal, external, wrap]) => [internal, new Ajv().compile(external), wrap]);
    for (const [label, accept] of cases) {
      for (const [internal, validate, wrap] of checks) {
        const input = wrap({ label });
        assert.equal(Value.Check(internal, input), accept);
        assert.equal(validate(input), accept);
      }
      const result = protectRead(protection, decision, source({ label }));
      if (accept) assert.deepEqual(decode(result.response), { label });
      else assert.equal(result.reasonCode, 'INVALID_SOURCE');
    }
  }
});

test('R-10: deriving a contract preserves classification and structured protection', () => {
  const { definition: first } = scalarContact(Type.String({ maxLength: 5 }));
  const label = { ...first.readSchema.properties.label, maxLength: 1 };
  const definition = defineResourceContract({
    name: 'Contact', version: '1', tenantColumn: 'tenant_id', versionColumn: 'revision',
    readSchema: Type.Partial(Type.Object({ label })),
    fieldMappings: [{ path: 'label', id: 'label', column: 'label' }],
  });
  const { compiled } = compile(definition.readFields, definition);
  const decision = authorize(compiled, { principal, resource, action: 'read', expectedAccessEpoch: '1' });
  const setup = compileProtectionProfile(compiled, profile, { structured: { version: '1', contract: definition.readProtection } });
  assert.equal(setup.status, 'ok');
  for (const row of [{}, { label: '📕' }]) {
    assert.deepEqual(decode(protectRead(setup.protection, decision, source(row)).response), row);
  }
  assert.equal(protectRead(setup.protection, decision, source({ label: 'AB' })).reasonCode, 'INVALID_SOURCE');
});

test('R-02: optional scans follow the visible free-text requirement on detail and list', async () => {
  const signal = new AbortController().signal;
  for (const freeText of [false, true]) {
    const { compiled, decision, protection } = scalarContact(Type.String(), freeText);
    for (const [required, fails] of [[undefined, false], [false, false], [false, true], [true, false], [true, true]]) {
      const calls = [];
      const values = { label: fails ? 'last' : 'ok' };
      const dlp = required === undefined ? undefined : scanner(calls, fails, required);
      const detail = await enforceRead({ compiled, protection, resourceId: 'one', principal, expectedAccessEpoch: '1',
        signal, dlp, load: () => ({ resource, values }) });
      const item = await listPresenterOf({ protection, dlp, signal }).present({ decision, source: source(values) });
      const allow = required ? !fails : !freeText;
      assert.equal(detail.status, allow ? 'deliver' : 'refused');
      assert.equal(item.status, allow ? 'deliver' : 'refuse');
      if (!allow) {
        assert.ok(!('response' in detail) && !('item' in item));
        if (freeText && required === false) {
          assert.deepEqual(calls, []);
          for (const record of [detail.evidence.dlp, item.dlp]) {
            assert.equal(record.reasonCode, 'DETECTOR_FAILED');
            assert.equal(record.scanned, 0);
            assert.equal(record.findingCount, 0);
            assert.deepEqual(record.detectorVersions, []);
            assert.deepEqual(record.skipped, []);
          }
        }
        continue;
      }
      assert.deepEqual(decode(detail.response), values);
      assert.deepEqual(decode(item.item), values);
      if (dlp) {
        assert.deepEqual(calls, [values.label, values.label]);
        for (const record of [detail.evidence.dlp, item.dlp]) {
          assert.deepEqual(record.skipped, fails ? ['text'] : []);
          assert.deepEqual(record.detectorVersions, fails ? [] : ['text@1']);
        }
      }
    }
  }
});

test('R-02: mixed profile keeps required evidence and reports an optional failure', async () => {
  const { compiled, protection } = scalarContact(Type.String(), true);
  const detectors = [{ id: 'base', version: '1', required: true }, { id: 'extra', version: '1', required: false }];
  const result = compileDlpProfile({ profileId: 'mixed', revision: 1, direction: 'output', detectors,
    classifications: { 'contact.phone': 'redact' }, mask: '[MASK]' });
  assert.equal(result.status, 'ok');
  for (const failed of ['base', 'extra']) {
    const dlp = createScanner(result.profile, detectors.map(({ id, version }) => ({ id, version, port: {
      async detect() { return id === failed ? { status: 'error', code: 'down' } : { status: 'ok', findings: [] }; },
    } })));
    const detail = await enforceRead({ compiled, protection, resourceId: 'one', principal, expectedAccessEpoch: '1',
      signal: new AbortController().signal, dlp, load: () => ({ resource, values: { label: 'ok' } }) });
    if (failed === 'base') {
      assert.equal(detail.status, 'refused');
      assert.equal(detail.reasonCode, 'DETECTOR_FAILED');
    } else {
      assert.equal(detail.status, 'deliver');
      assert.deepEqual(detail.evidence.dlp.detectorVersions, ['base@1']);
      assert.deepEqual(detail.evidence.dlp.skipped, ['extra']);
    }
  }
});

test('REL-13 R-11: profile removal counts only granted fields, contract removal is mandatory', async () => {
  for (const [grants, entries, outcome] of [
    [['ready'], [], 'allow'], [['ready', 'tag'], [], 'redact'], [['ready'], row().entries, 'redact'],
  ]) {
    const { protection, decision } = prepare(grants, options, { ...profile, rules: [{ field: 'tag', effect: 'remove' }] });
    const result = await protectRead(protection, decision, source({ ...row(), entries }));
    assert.equal(result.status, 'protected');
    assert.deepEqual(decode(result.response), { flags: { ready: false } });
    assert.equal(result.response.evidence.outcome, outcome);
  }
});
