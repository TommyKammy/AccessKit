import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Type } from '@sinclair/typebox';
import { generateKeyPair, SignJWT } from 'jose';
import {
  akField,
  defineResourceContract,
  JwtContextFactory,
  stripAkMeta,
} from '../src/index.js';

const DEFAULT_CHANNELS = {
  http: { maxItemsPerCall: 50, forceStripRestricted: false, forceDlpOnFreeText: false },
  mcp: { maxItemsPerCall: 10, forceStripRestricted: true, forceDlpOnFreeText: true },
  batch: { maxItemsPerCall: 200, forceStripRestricted: true, forceDlpOnFreeText: false },
  export: { maxItemsPerCall: 1000, forceStripRestricted: true, forceDlpOnFreeText: true },
};

describe('@accesskit/contract: スキーマ不変条件・メタ非漏洩・JWT検証・不変性', () => {
  it('未分類リーフ項目や深度3以上のネストは起動時に即拒否される', () => {
    assert.throws(() => {
      defineResourceContract({
        name: 'BadUnclassified',
        version: '1',
        tenantColumn: 'tenant_id',
        versionColumn: 'version',
        readSchema: Type.Object({
          id: akField(Type.String(), { sensitivity: 'INTERNAL' }),
          oops: Type.String(),
        }),
        channelDefaults: DEFAULT_CHANNELS,
      });
    }, /missing x-ak classification/);

    assert.throws(() => {
      defineResourceContract({
        name: 'BadDeep',
        version: '1',
        tenantColumn: 'tenant_id',
        versionColumn: 'version',
        readSchema: Type.Object({
          a: Type.Object({
            b: Type.Object({
              c: akField(Type.String(), { sensitivity: 'INTERNAL' }),
            }),
          }),
        }),
        channelDefaults: DEFAULT_CHANNELS,
      });
    }, /depth > 2/);
  });

  it('stripAkMeta と publicPatchJsonSchema から x-ak / RESTRICTED が完全除去される', () => {
    const contract = defineResourceContract({
      name: 'Sample',
      version: '1',
      tenantColumn: 'tenant_id',
      versionColumn: 'version',
      readSchema: Type.Object({
        id: akField(Type.String(), { sensitivity: 'INTERNAL' }),
        secret: akField(Type.String(), { sensitivity: 'RESTRICTED', writable: true }),
      }),
      channelDefaults: DEFAULT_CHANNELS,
    });

    const pubPatch = JSON.stringify(contract.publicPatchJsonSchema);
    assert.equal(pubPatch.includes('x-ak'), false);
    assert.equal(pubPatch.includes('RESTRICTED'), false);

    const strippedRead = JSON.stringify(stripAkMeta(contract.readSchema));
    assert.equal(strippedRead.includes('x-ak'), false);
    assert.equal(strippedRead.includes('RESTRICTED'), false);
  });

  it('JWT ダウングレード・tid欠落・チャネル不一致・多段委任を Fail-closed で拒否し、正常コンテキストを凍結する', async () => {
    const { publicKey, privateKey } = await generateKeyPair('EdDSA');
    const factory = new JwtContextFactory({
      issuer: 'https://auth.local',
      audience: 'ak',
      keyResolver: publicKey,
      algorithms: ['EdDSA'],
      policyVersion: 'v1',
    });

    // 1. HS256 ダウングレード試行 → AUTH_INVALID_TOKEN
    const hsToken = await new SignJWT({ tid: 't1', roles: ['manager'] })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('https://auth.local')
      .setAudience('ak')
      .setSubject('u1')
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(new TextEncoder().encode('super-secret-hmac-key-for-test-only'));
    const hsRes = await factory.fromBearerToken(hsToken, 'http');
    assert.equal(hsRes.ok, false);
    if (!hsRes.ok) assert.equal(hsRes.error.code, 'AUTH_INVALID_TOKEN');

    // 2. tid 欠落 → AUTH_MISSING_TENANT
    const noTid = await new SignJWT({ roles: ['manager'] })
      .setProtectedHeader({ alg: 'EdDSA' })
      .setIssuer('https://auth.local')
      .setAudience('ak')
      .setSubject('u1')
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(privateKey);
    const noTidRes = await factory.fromBearerToken(noTid, 'http');
    assert.equal(noTidRes.ok, false);
    if (!noTidRes.ok) assert.equal(noTidRes.error.code, 'AUTH_MISSING_TENANT');

    // 3. チャネル不一致 → AUTH_CHANNEL_FORBIDDEN
    const httpOnly = await new SignJWT({ tid: 't1', roles: ['agent'], ak_ch: ['http'] })
      .setProtectedHeader({ alg: 'EdDSA' })
      .setIssuer('https://auth.local')
      .setAudience('ak')
      .setSubject('u1')
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(privateKey);
    const wrongCh = await factory.fromBearerToken(httpOnly, 'mcp');
    assert.equal(wrongCh.ok, false);
    if (!wrongCh.ok) assert.equal(wrongCh.error.code, 'AUTH_CHANNEL_FORBIDDEN');

    // 4. 多段委任 act.act → AUTH_INVALID_DELEGATION
    const nestedAct = await new SignJWT({
      tid: 't1',
      roles: ['manager'],
      act: { sub: 'ai-1', ak_kind: 'ai_agent', roles: ['manager'], act: { sub: 'ai-2' } },
    })
      .setProtectedHeader({ alg: 'EdDSA' })
      .setIssuer('https://auth.local')
      .setAudience('ak')
      .setSubject('u1')
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(privateKey);
    const nestedRes = await factory.fromBearerToken(nestedAct, 'mcp');
    assert.equal(nestedRes.ok, false);
    if (!nestedRes.ok) assert.equal(nestedRes.error.code, 'AUTH_INVALID_DELEGATION');

    // 5. 正常コンテキストのディープフリーズ検証
    const okRes = await factory.fromBearerToken(`Bearer ${httpOnly}`, 'http');
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.throws(() => {
        (okRes.value as { tenantId: string }).tenantId = 'evil';
      }, TypeError);
      assert.throws(() => {
        (okRes.value.principal.roles as string[]).push('admin');
      }, TypeError);
    }
  });
});

describe('verified authority admission', () => {
  it('uses only signed IDs, retains the frozen ceiling and checks expiry after the authority returns', async (t) => {
    const { publicKey, privateKey } = await generateKeyPair('EdDSA');
    const now = 1_800_000_000;
    t.mock.timers.enable({ apis: ['Date'], now: now * 1000 });
    const issue = (jti?: string) => new SignJWT({ tid: 'a', jti, roles: ['agent'] })
      .setProtectedHeader({ alg: 'EdDSA' }).setIssuer('issuer').setAudience('test')
      .setSubject('agent').setIssuedAt(now).setExpirationTime(now + 5).sign(privateKey);
    let calls = 0;
    const factory = new JwtContextFactory({
      issuer: 'issuer', audience: 'test', keyResolver: publicKey, policyVersion: '1', clockToleranceSec: 0,
      isCurrent: async (ctx, id) => {
        calls++;
        if (!Object.isFrozen(ctx.principal.roles)) return false;
        if (id === 'down') throw new Error('not public');
        if (id === 'late') t.mock.timers.tick(5000);
        return id === 'late' || id === 'active';
      },
    });
    for (const [id, expected] of [[undefined, 401], [' ', 401], ['revoked', 403], ['down', 503],
      ['active', 200], ['late', 401], ['active', 401]] as const) {
      const res = await factory.fromBearerToken(await issue(id), 'http', 'active');
      assert.equal(res.ok ? 200 : res.error.httpStatus, expected);
    }
    assert.equal(calls, 4);
  });
});

describe('ResourceContract union leaves', () => {
  const meta = { sensitivity: 'INTERNAL' } as const;
  const compile = (readSchema: ReturnType<typeof Type.Object>) => defineResourceContract({
    name: 'UnionFields', version: '1', tenantColumn: 'tenant_id', versionColumn: 'version',
    channelDefaults: DEFAULT_CHANNELS, readSchema,
  });

  it('accepts classified nullable scalars and literal unions', () => {
    const { index } = compile(Type.Object({
      label: akField(Type.Union([Type.String(), Type.Null()]), { ...meta, freeText: true }),
      state: akField(Type.Union([Type.Literal('open'), Type.Literal('closed')]), meta),
    }));
    assert.deepEqual([...index.fields.keys()], ['label', 'state']);
    assert.deepEqual(index.freeTextPaths, ['label']);
  });

  it('rejects untraversed intersection and record shapes instead of indexing them as leaves', () => {
    const combined = Type.Intersect([
      Type.Object({ label: akField(Type.String(), meta) }),
      Type.Object({ notes: Type.Array(Type.String()) }),
    ]);
    for (const field of [combined, Type.Record(Type.String(), Type.String())]) {
      assert.throws(() => compile(Type.Object({ value: akField(field, meta) })), /unsupported.*"value"/);
    }
  });

  it('rejects composite variants at startup, including nested unions and array items', () => {
    const object = Type.Object({ label: akField(Type.String(), meta) });
    for (const variant of [object, Type.Array(akField(Type.String(), meta)),
      Type.Union([Type.String(), object]), Type.Object({ unclassified: Type.String() })]) {
      const value = akField(Type.Union([variant, Type.Null()]), meta);
      assert.throws(() => compile(Type.Object({ value })), /unsupported union.*"value"/);
      assert.throws(() => compile(Type.Object({ rows: Type.Array(value) })), /unsupported union.*"rows\[\]"/);
    }
  });
});
