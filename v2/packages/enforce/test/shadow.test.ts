import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { err, ok } from '@accesskit/contract';
import { sealJsonBytes } from '@accesskit/protect/testing';
import { ShadowModeWrapper, type ShadowDiffSummary } from '../src/index.js';

function makeSealed(obj: unknown) {
  const bytes = sealJsonBytes(new TextEncoder().encode(JSON.stringify(obj)));
  return ok({
    bytes,
    contentType: 'application/json; charset=utf-8' as const,
    evidence: {
      accessedFields: [],
      redactedFields: [],
      dlpApplied: false,
      dlpCalls: 0,
      dlpEntitiesDetected: 0,
      itemCount: 1,
      byteLength: bytes.byteLength,
    },
  });
}

describe('ShadowModeWrapper: 非破壊保証と差分検知', () => {
  const shadow = new ShadowModeWrapper();

  it('既存応答を壊さず legacyOnlyFields のフィールド名だけ検知する', async () => {
    const diffs: ShadowDiffSummary[] = [];
    const legacyPayload = {
      status: 200,
      body: { id: 't-1', title: 'Hello', internal_note: 'SECRET-VALUE-MUST-NOT-BE-LOGGED' },
    };

    const returned = await shadow.execute({
      action: 'ticket:read',
      channel: 'http',
      awaitShadow: true,
      runLegacy: async () => legacyPayload,
      inspectLegacy: (res) => ({ allowed: res.status === 200, topLevelKeys: Object.keys(res.body) }),
      runShadowAccessKit: async () => makeSealed({ id: 't-1', title: 'Hello' }),
      onDiff: (d) => diffs.push(d),
    });

    assert.strictEqual(returned, legacyPayload);
    assert.equal(diffs.length, 1);
    assert.deepEqual(diffs[0]!.legacyOnlyFields, ['internal_note']);
    assert.equal(JSON.stringify(diffs[0]).includes('SECRET-VALUE'), false);
  });

  it('判定不一致および Shadow 例外・遅延でも既存応答は影響を受けない', async () => {
    const diffs: ShadowDiffSummary[] = [];
    await shadow.execute({
      action: 'ticket:read',
      channel: 'http',
      awaitShadow: true,
      runLegacy: async () => ({ status: 200 }),
      inspectLegacy: () => ({ allowed: true }),
      runShadowAccessKit: async () =>
        err({ code: 'AUTHZ_DENIED', publicMessage: 'Denied', httpStatus: 403, reasonTag: 'denied' }),
      onDiff: (d) => diffs.push(d),
    });
    assert.equal(diffs[0]!.decisionMatch, false);

    const r = await shadow.execute({
      action: 'ticket:read',
      channel: 'http',
      awaitShadow: true,
      runLegacy: async () => 'LEGACY_OK',
      inspectLegacy: () => ({ allowed: true }),
      runShadowAccessKit: async () => {
        throw new Error('shadow crash');
      },
    });
    assert.equal(r, 'LEGACY_OK');
  });
});

describe('D11 shadow observation', () => {
  const wrapper = new ShadowModeWrapper();
  const original = { status: 200, bytes: new Uint8Array([0, 128, 255]) };
  const options = {
    action: 'ticket:list', channel: 'http' as const, awaitShadow: true,
    runLegacy: async () => original,
    inspectLegacy: () => ({ allowed: true }),
    runShadowAccessKit: async () => makeSealed({ items: [] }),
  };

  it('compares later rows, order, child keys, masks and cursor without emitting data', async () => {
    const diffs: ShadowDiffSummary[] = [];
    const head = { id: 'private-first' };
    const second = { id: 'private-second', email: 'private-address', children: [{}, { secret: 'private-text' }] };
    const before = { items: [head, second], nextCursor: 'private-cursor' };
    const after = { items: [head, { ...second, email: '***', children: [{}, { added: true }] }], nextCursor: null };
    for (const items of [after.items, [second, head], [], [head, { ...second, children: [{}] }]]) {
      assert.strictEqual(await wrapper.execute({
        ...options, inspectLegacy: () => ({ allowed: true, projection: before, maskKeys: ['email'] }),
        runShadowAccessKit: async () => makeSealed({ ...after, items }), onDiff: (d) => diffs.push(d),
      }), original);
    }
    assert.deepEqual(diffs[0]!.projection, {
      rows: 0, order: 0, elements: 0, legacyOnly: 1, akOnly: 1, values: 0, masks: 1, cursor: 1,
    });
    assert.equal(diffs[1]!.projection!.order, 2);
    assert.equal(diffs[2]!.projection!.rows, 2);
    assert.equal(diffs[3]!.projection!.elements, 1);
    assert.doesNotMatch(JSON.stringify(diffs), /private|secret|added|email/);
  });

  it('isolates synchronous throws, unavailable results, inspection and collector failures', async () => {
    const failures: string[] = [];
    const onError = (kind: string) => { failures.push(kind); throw new Error(); };
    for (const change of [
      { runShadowAccessKit: () => { throw new Error(); } },
      { runShadowAccessKit: async () => err({ code: 'DLP_UNAVAILABLE' as const, httpStatus: 503 as const,
        reasonTag: 'test', publicMessage: 'Unavailable' }) },
      { inspectLegacy: () => { throw new Error(); } },
      { onDiff: async () => { throw new Error(); } },
    ]) assert.strictEqual(await wrapper.execute({ ...options, ...change, onError }), original);
    assert.deepEqual(failures, ['evaluation', 'evaluation', 'inspection', 'recording']);
    await assert.rejects(wrapper.execute({ ...options, runLegacy: async () => { throw new Error('legacy'); } }), /legacy/);
  });

  it('bounds non-cooperative evaluation and drops late results, including detached mode', async () => {
    for (const awaitShadow of [false, true]) {
      const errors: string[] = [];
      let delivered = 0;
      let release!: () => void;
      const pending = new Promise<void>((resolve) => { release = resolve; });
      const returned = await wrapper.execute({
        ...options, awaitShadow, shadowTimeoutMs: 5,
        runShadowAccessKit: async () => { await pending; return makeSealed({}); },
        onDiff: () => delivered++, onError: (kind) => errors.push(kind),
      });
      assert.strictEqual(returned, original);
      if (!awaitShadow) await new Promise((resolve) => setTimeout(resolve, 20));
      release();
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.deepEqual(errors, ['timeout']);
      assert.equal(delivered, 0);
    }
  });
});
