import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Type } from '@sinclair/typebox';
import { akField, defineResourceContract, err, freezeSecurityContext, ok } from '@accesskit/contract';
import { CaslAuthzProvider } from '@accesskit/authz-casl';
import { JsonProtector, type DlpProvider } from '../src/index.js';
import {
  ALL_TOP_FIELDS,
  makeDirective,
  makeSampleRecord,
  parseProtectedJson,
  TestTicketContract,
  TestTicketReadSchema,
  ticketArrayFilters,
} from './fixtures.js';

describe('JsonProtector: 0msバイパス・Fail-closed・未宣言破棄・重複排除・Blast Radius', () => {
  it('0ms バイパス証明: runDlpOnFreeText=false では DlpProvider を 1 回も呼ばない', async () => {
    const bombDlp: DlpProvider = {
      async anonymizeText() {
        assert.fail('DlpProvider must NEVER be called when runDlpOnFreeText is false');
      },
    };
    const protector = new JsonProtector(bombDlp);
    const res = await protector.protectRead(
      TestTicketContract,
      makeSampleRecord(),
      makeDirective({ allowRawPii: true, runDlpOnFreeText: false, allowInternalComments: true }),
      { arrayItemFilters: ticketArrayFilters },
    );

    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.value.evidence.dlpApplied, false);
    assert.equal(res.value.evidence.dlpCalls, 0);
  });

  it('DLP 障害・タイムアウト・未設定時は原文を一切返さず Fail-closed (503)', async () => {
    const agentDirective = makeDirective({
      allowedFields: new Set(ALL_TOP_FIELDS.filter((f) => f !== 'internal_note')),
      allowRawPii: false,
      runDlpOnFreeText: true,
    });

    const noDlpRes = await new JsonProtector(undefined).protectRead(
      TestTicketContract,
      makeSampleRecord(),
      agentDirective,
    );
    assert.equal(noDlpRes.ok, false);
    if (!noDlpRes.ok) assert.equal(noDlpRes.error.reasonTag, 'dlp.provider_missing');

    const failDlp: DlpProvider = {
      async anonymizeText() {
        return err({
          code: 'DLP_UNAVAILABLE',
          publicMessage: 'DLP failed',
          httpStatus: 503,
          reasonTag: 'dlp.presidio.analyze_http_500',
        });
      },
    };
    const failRes = await new JsonProtector(failDlp).protectRead(
      TestTicketContract,
      makeSampleRecord(),
      agentDirective,
    );
    assert.equal(failRes.ok, false);
    if (!failRes.ok) assert.equal(failRes.error.httpStatus, 503);
  });

  it('未宣言カラム破棄: トップ・深度2・配列内の余剰キーが 1 つも出力されない', async () => {
    const stubDlp: DlpProvider = {
      async anonymizeText(text) {
        return ok({ anonymizedText: text.replace(/John Miller/g, '<PERSON>'), entitiesDetected: 1 });
      },
    };
    const protector = new JsonProtector(stubDlp);
    const polluted = {
      ...makeSampleRecord(),
      password_hash: 'LEAK-TOP-SECRET',
      contact_meta: { phone: '090-1234-5678', memo: 'Direct line for John Miller.', ssn: 'LEAK-D2' },
      comments: [
        {
          id: 'cm-1',
          author_id: 'u1',
          is_internal: false,
          body: 'Public note for John Miller.',
          created_at: new Date('2026-12-20T01:00:00.000Z'),
          author_ip: 'LEAK-ARR',
        },
        {
          id: 'cm-2',
          author_id: 'mgr',
          is_internal: true,
          body: 'INTERNAL-ONLY-LEAK',
          created_at: new Date('2026-12-20T02:00:00.000Z'),
        },
      ],
    };

    const res = await protector.protectRead(
      TestTicketContract,
      polluted,
      makeDirective({ allowedFields: new Set(ALL_TOP_FIELDS.filter((f) => f !== 'internal_note')) }),
      { arrayItemFilters: ticketArrayFilters },
    );

    assert.equal(res.ok, true);
    if (!res.ok) return;
    const raw = new TextDecoder().decode(res.value.bytes);
    for (const s of ['LEAK-TOP-SECRET', 'LEAK-D2', 'LEAK-ARR', 'INTERNAL-ONLY-LEAK', 'John Miller']) {
      assert.equal(raw.includes(s), false, `Leaked ${s}`);
    }
  });

  it('重複排除と並列上限、および Blast Radius 超過拒否が機能する', async () => {
    let calls = 0;
    const protector = new JsonProtector({
      async anonymizeText(text) {
        calls += 1;
        return ok({ anonymizedText: text.replace(/Alice/g, '<PERSON>'), entitiesDetected: 1 });
      },
    });
    const dir = makeDirective({ maxItemsPerCall: 10, stripRestricted: true });
    const entries = Array.from({ length: 10 }, (_, i) => ({
      directive: dir,
      record: {
        ...makeSampleRecord(`t-${i}`),
        description: 'Same desc Alice',
        contact_meta: { phone: '090-1111-2222', memo: 'Same memo Alice' },
        comments: [{ id: 'c1', author_id: 'u1', is_internal: false, body: 'Same cm Alice', created_at: '2026-12-20T00:00:00.000Z' }],
      },
    }));

    const okRes = await protector.protectList(TestTicketContract, entries, 'next', 10, {
      arrayItemFilters: ticketArrayFilters,
      dlpMaxConcurrency: 2,
    });
    assert.equal(okRes.ok, true);
    assert.equal(calls, 3);

    const overflowRes = await protector.protectList(TestTicketContract, [...entries, entries[0]!], null, 10);
    assert.equal(overflowRes.ok, false);
    if (!overflowRes.ok) assert.equal(overflowRes.error.reasonTag, 'protect.list.blast_radius_exceeded');
  });

  it('契約1箇所変更の自動伝播: 新規 RESTRICTED 項目がコード変更なしで除去される', async () => {
    const Extended = defineResourceContract({
      ...TestTicketContract,
      readSchema: Type.Object(
        {
          ...TestTicketReadSchema.properties,
          legal_hold_reason: akField(Type.String(), { sensitivity: 'RESTRICTED', mask: 'remove' }),
        },
        { additionalProperties: false },
      ),
    });

    const protector = new JsonProtector({
      async anonymizeText(text) {
        return ok({ anonymizedText: text, entitiesDetected: 0 });
      },
    });
    const res = await protector.protectRead(
      Extended,
      { ...makeSampleRecord(), legal_hold_reason: 'TOP-SECRET' },
      makeDirective({ allowedFields: new Set([...ALL_TOP_FIELDS, 'legal_hold_reason']), stripRestricted: true }),
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      const json = parseProtectedJson(res.value);
      assert.equal('legal_hold_reason' in json, false);
    }
  });
});

it('rejects a provider exception and cancellation even if the provider ignores its signal', async () => {
  const directive = makeDirective({ allowedFields: new Set(ALL_TOP_FIELDS), runDlpOnFreeText: true });
  for (const reject of [false, true]) {
    const ctl = new AbortController();
    const protector = new JsonProtector({
      async anonymizeText() {
        if (reject) throw new Error('private provider error');
        ctl.abort();
        return new Promise<never>(() => {});
      },
    });
    const res = await protector.protectRead(TestTicketContract, makeSampleRecord(), directive, { signal: ctl.signal });
    assert.ok(!res.ok && res.error.code === 'DLP_UNAVAILABLE');
  }
});

describe('array projection follows the classified item paths', () => {
  const internal = { sensitivity: 'INTERNAL' } as const;
  const texts = Type.Array(akField(Type.String(), { ...internal, freeText: true }));
  const values = ['alpha', 'beta', 'alpha'];
  const converted = ['A', 'B', 'A'];
  const shapes = [
    { name: 'primitive array', schema: texts, input: values, expected: converted, path: 'field[]' },
    { name: 'nested array', schema: Type.Object({ notes: akField(texts, internal) }),
      input: { notes: values }, expected: { notes: converted }, path: 'field.notes[]' },
    { name: 'array inside object array', schema: Type.Array(Type.Object({ notes: texts })),
      input: [{ notes: values }], expected: [{ notes: converted }], path: 'field[].notes[]' },
  ];
  const directive = makeDirective({ allowedFields: new Set(['field']), stripRestricted: true });
  for (const { name, schema, input, expected, path } of shapes) {
    const contract = defineResourceContract({ ...TestTicketContract, readSchema: Type.Object({ field: schema }) });
    const record = { field: input };
    for (const mode of ['read', 'list']) {
      const project = (p: JsonProtector) => mode === 'read'
        ? p.protectRead(contract, record, directive)
        : p.protectList(contract, [{ record, directive }, { record, directive }], null, 2);

      it(`${mode} protects ${name}, including repeated values`, async () => {
        let calls = 0;
        const result = await project(new JsonProtector({
          async anonymizeText(text) {
            calls++;
            // Resolve the second distinct value first.
            if (text === 'alpha') await Promise.resolve();
            return ok({ anonymizedText: text === 'alpha' ? 'A' : 'B', entitiesDetected: 1 });
          },
        }));
        assert.ok(result.ok);
        assert.equal(calls, 2);
        assert.equal(result.value.evidence.dlpApplied, true);
        assert.deepEqual(result.value.evidence.redactedFields, [path + '[dlp]']);
        const row = { field: expected };
        assert.deepEqual(parseProtectedJson(result.value), mode === 'read' ? row : { items: [row, row], nextCursor: null });
        assert.deepEqual(values, ['alpha', 'beta', 'alpha']);
      });

      it(`${mode} fails closed on missing or failed DLP for ${name}`, async () => {
        const interrupted: DlpProvider = {
          async anonymizeText(text) {
            if (text === 'alpha') return ok({ anonymizedText: 'A', entitiesDetected: 1 });
            return err({ code: 'DLP_UNAVAILABLE', httpStatus: 503, reasonTag: 'dlp.failed', publicMessage: 'Unavailable' });
          },
        };
        for (const provider of [undefined, interrupted, { async anonymizeText() { throw new Error('unavailable'); } }]) {
          const result = await project(new JsonProtector(provider));
          assert.ok(!result.ok);
          assert.equal(result.error.code, 'DLP_UNAVAILABLE');
          assert.equal(result.error.httpStatus, 503);
          assert.equal('value' in result, false);
        }
      });
    }
  }

  it('masks and removes nested elements even without array container metadata', async () => {
    const contract = defineResourceContract({ ...TestTicketContract, readSchema: Type.Object({
      field: Type.Object({
        contacts: Type.Array(akField(Type.String(), { sensitivity: 'PII' })),
        private: akField(Type.Array(akField(Type.String(), { sensitivity: 'RESTRICTED' })), internal),
        hidden: akField(texts, { sensitivity: 'RESTRICTED' }),
        notes: texts,
      }),
    }) });
    const record = { field: { contacts: ['a', 'b'], private: ['c'], hidden: ['d'], notes: values, extra: 1 } };
    const result = await new JsonProtector().protectRead(contract, record, { ...directive, runDlpOnFreeText: false });
    assert.ok(result.ok);
    assert.equal(result.value.evidence.dlpCalls, 0);
    assert.deepEqual(parseProtectedJson(result.value), { field: { contacts: ['***', '***'], private: [], notes: values } });
  });
});

for (const delegated of [false, true]) {
  it('honors descendant denials before projection and DLP, delegated=' + delegated, async () => {
    const leaf = akField(Type.String(), { sensitivity: 'INTERNAL' });
    const secret = akField(Type.String(), { sensitivity: 'INTERNAL', freeText: true });
    const item = Type.Object({ label: leaf, secret, extra: leaf });
    const contract = defineResourceContract({
      ...TestTicketContract, readSchema: Type.Object({ details: item, rows: Type.Array(item) }),
    });
    const ctx = freezeSecurityContext({
      tenantId: 't', channel: 'http',
      principal: { id: 'p', kind: 'user', roles: ['agent'], scopes: ['read'], attributes: {} },
      actor: delegated ? { id: 'a', kind: 'ai_agent', allowedRoles: ['agent'], allowedScopes: ['read'] } : undefined,
      correlationId: 'test', issuedAt: 1, expiresAt: 2, policyVersion: '1',
    });
    const provider = new CaslAuthzProvider((auth, { can, cannot }) => {
      const tenant = { tenant_id: auth.tenantId };
      can('read', 'Ticket', ['details', 'rows'], tenant);
      if (auth.delegated) cannot('read', 'Ticket', ['details.extra', 'rows.extra'], tenant);
      else cannot('read', 'Ticket', ['details.secret', 'rows[].secret'], tenant);
      cannot('read', 'Ticket', ['details.label'], { tenant_id: 'other' });
    });
    const source = { label: 'label', secret: 'hidden', extra: 'extra' };
    const record = { tenant_id: 't', details: source, rows: [source] };
    const result = provider.authorizeRead(ctx, contract, record);
    assert.ok(result.ok);
    const directive = result.value;
    const protector = new JsonProtector();
    const read = await protector.protectRead(contract, record, directive);
    const list = await protector.protectList(contract, [{ record, directive }], null, 1);
    assert.ok(read.ok && list.ok);
    const visible = delegated ? { label: 'label' } : { label: 'label', extra: 'extra' };
    const expected = { details: visible, rows: [visible] };
    assert.deepEqual(parseProtectedJson(read.value), expected);
    assert.deepEqual(parseProtectedJson(list.value), { items: [expected], nextCursor: null });
  });
}

for (const mode of ['read', 'list']) {
  it('omits invalid scalar values from ' + mode, async () => {
    const internal = { sensitivity: 'INTERNAL' } as const;
    const text = akField(Type.String(), { ...internal, freeText: true });
    const choice = akField(Type.Union([Type.Literal('open'), Type.Null()]), internal);
    const contract = defineResourceContract({
      ...TestTicketContract,
      readSchema: Type.Object({ title: text, status: choice, values: Type.Array(choice), count: akField(Type.Integer(), internal) }),
    });
    const record = { title: { undeclared: 'x' }, status: ['x'], values: ['open', { key: 1 }, null, 'other'], count: 1.5 };
    const directive = makeDirective({ allowedFields: new Set(['title', 'status', 'values', 'count']) });
    const protector = new JsonProtector();
    const result = mode === 'read' ? await protector.protectRead(contract, record, directive)
      : await protector.protectList(contract, [{ record, directive }], null, 1);
    assert.ok(result.ok);
    const expected = { values: ['open', null] };
    assert.deepEqual(parseProtectedJson(result.value), mode === 'read' ? expected : { items: [expected], nextCursor: null });
    assert.deepEqual([...result.value.evidence.redactedFields].sort(), ['count', 'status', 'title', 'values[]']);
  });
}

for (const scope of ['child', 'principal-child', 'actor-child'] as const) {
  it('projects only the granted descendants on read and list: ' + scope, async () => {
    const leaf = akField(Type.String(), { sensitivity: 'INTERNAL' });
    const sibling = akField(Type.String(), { sensitivity: 'INTERNAL', freeText: true });
    const item = Type.Object({ label: leaf, secret: sibling });
    const contract = defineResourceContract({
      ...TestTicketContract, readSchema: Type.Object({ details: item, rows: Type.Array(item) }),
    });
    const ctx = freezeSecurityContext({
      tenantId: 't', channel: 'http',
      principal: { id: 'p', kind: 'user', roles: ['agent'], scopes: ['read'], attributes: {} },
      actor: scope === 'child' ? undefined : { id: 'a', kind: 'ai_agent', allowedRoles: ['agent'], allowedScopes: ['read'] },
      correlationId: 'test', issuedAt: 1, expiresAt: 2, policyVersion: '1',
    });
    const provider = new CaslAuthzProvider((auth, { can }) => {
      const narrow = scope === 'child' || auth.delegated === (scope === 'actor-child');
      can('read', 'Ticket', narrow ? ['details.label', auth.delegated ? 'rows.label' : 'rows[].label']
        : ['details', 'rows'], { tenant_id: auth.tenantId });
    });
    const source = { label: 'ok', secret: 'excluded' };
    const record = { tenant_id: 't', details: source, rows: [source, source] };
    const result = provider.authorizeRead(ctx, contract, record);
    assert.ok(result.ok);
    const directive = result.value;
    assert.equal(directive.allowedFields.has('details'), false);
    const protector = new JsonProtector();
    const read = await protector.protectRead(contract, record, directive);
    const list = await protector.protectList(contract, [{ record, directive }], null, 1);
    assert.ok(read.ok && list.ok);
    const expected = { details: { label: 'ok' }, rows: [{ label: 'ok' }, { label: 'ok' }] };
    assert.deepEqual(parseProtectedJson(read.value), expected);
    assert.deepEqual(parseProtectedJson(list.value), { items: [expected], nextCursor: null });
  });
}

for (const mode of ['read', 'list']) {
  it(mode + ' never evaluates getters for excluded fields or array items', async () => {
    const plain = akField(Type.String(), { sensitivity: 'INTERNAL' });
    const secret = akField(Type.String(), { sensitivity: 'RESTRICTED' });
    const removed = akField(Type.String(), { sensitivity: 'INTERNAL', mask: 'remove' });
    const group = Type.Object({ label: plain, summary: plain, secret, removed });
    const contract = defineResourceContract({
      ...TestTicketContract,
      readSchema: Type.Object({ summary: plain, details: group, rows: Type.Array(group), private: Type.Array(secret) }),
    });
    let excluded = 0;
    let visible = 0;
    function unloaded(): never { excluded++; throw new Error('lazy field must not load'); }
    const data = {
      get label() { visible++; return 'ok'; },
      get summary() { return unloaded(); },
      get secret() { return unloaded(); },
      get removed() { return unloaded(); },
    };
    const items = Object.defineProperty([], '0', { get: unloaded });
    const record = { get summary() { return unloaded(); }, details: data, rows: [data], private: items };
    const directive = makeDirective({
      allowedFields: new Set(['details.label', 'rows', 'private']),
      deniedPaths: new Set(['rows[].summary']), stripRestricted: true,
    });
    const protector = new JsonProtector();
    const result = mode === 'read' ? await protector.protectRead(contract, record, directive)
      : await protector.protectList(contract, [{ record, directive }], null, 1);
    assert.ok(result.ok);
    assert.equal(excluded, 0);
    assert.equal(visible, 2);
    const expected = { details: { label: 'ok' }, rows: [{ label: 'ok' }], private: [] };
    assert.deepEqual(parseProtectedJson(result.value), mode === 'read' ? expected : { items: [expected], nextCursor: null });
    for (const key of ['summary', 'details.summary', 'rows[].summary', 'rows[].secret', 'rows[].removed', 'private[]']) {
      assert.ok(result.value.evidence.redactedFields.includes(key), key);
    }
  });
}
