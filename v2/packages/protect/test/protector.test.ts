import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Type } from '@sinclair/typebox';
import { akField, defineResourceContract, err, ok } from '@accesskit/contract';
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
