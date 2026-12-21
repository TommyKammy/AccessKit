import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import { JwtContextFactory } from '@accesskit/contract';
import { JsonProtector } from '@accesskit/protect';
import {
  AccessKitEnforcer,
  createHonoAuthMiddleware,
  sendEnforcedResponse,
  type AccessKitHonoEnv,
} from '../src/index.js';
import {
  createTestAuthz,
  failing503Dlp,
  InMemoryTxStore,
  makeSampleTicket,
  maskJohnDlp,
  TestTicketContract,
  ticketArrayFilters,
  type InMemoryTxHandle,
} from './fixtures.js';

const ISSUER = 'https://auth.accesskit.test';
const AUDIENCE = 'accesskit-mvp';

async function mintJwt(
  privateKey: CryptoKey,
  opts: { channels?: string[] } = {},
): Promise<string> {
  return new SignJWT({
    tid: 'tenant-alpha',
    roles: ['agent'],
    scope: 'tickets:read tickets:write',
    ak_ch: opts.channels ?? ['http'],
    ak_pkind: 'user',
  })
    .setProtectedHeader({ alg: 'EdDSA' })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject('user-agt-a1')
    .setJti(crypto.randomUUID())
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(privateKey);
}

describe('Hono Adapter: channel固定・SealedJsonBytes直接応答・エラー非漏洩', () => {
  it('MCP専用トークンを拒否し、成功時は no-store + SealedJsonBytes、障害時は内部 reasonTag 非漏洩', async () => {
    const { publicKey, privateKey } = await generateKeyPair('EdDSA');
    const jwtFactory = new JwtContextFactory({
      issuer: ISSUER,
      audience: AUDIENCE,
      keyResolver: publicKey,
      algorithms: ['EdDSA'],
      policyVersion: '2026-12.1',
    });

    const ticket = makeSampleTicket();
    const store = new InMemoryTxStore([ticket]);
    const okEnforcer = new AccessKitEnforcer<InMemoryTxHandle>(
      createTestAuthz(),
      new JsonProtector(maskJohnDlp),
      { auditSink: store },
    );
    const downEnforcer = new AccessKitEnforcer<InMemoryTxHandle>(
      createTestAuthz(),
      new JsonProtector(failing503Dlp),
      { auditSink: store },
    );

    const app = new Hono<AccessKitHonoEnv>();
    app.use('/v1/*', createHonoAuthMiddleware(jwtFactory));
    app.get('/v1/tickets/:id', async (c) => {
      const enf = c.req.query('fail_dlp') === '1' ? downEnforcer : okEnforcer;
      const res = await enf.enforceRead({
        ctx: c.get('secCtx'),
        contract: TestTicketContract,
        action: 'ticket:read',
        resourceId: c.req.param('id'),
        arrayItemFilters: ticketArrayFilters,
        loadRecord: async () => ticket,
      });
      return sendEnforcedResponse(c, res);
    });

    const mcpToken = await mintJwt(privateKey, { channels: ['mcp'] });
    const forbidden = await app.request(`/v1/tickets/${ticket.id}`, {
      headers: { authorization: `Bearer ${mcpToken}` },
    });
    assert.equal(forbidden.status, 403);

    const httpToken = await mintJwt(privateKey, { channels: ['http'] });
    const okRes = await app.request(`/v1/tickets/${ticket.id}`, {
      headers: { authorization: `Bearer ${httpToken}` },
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('cache-control'), 'no-store');

    const failRes = await app.request(`/v1/tickets/${ticket.id}?fail_dlp=1`, {
      headers: { authorization: `Bearer ${httpToken}` },
    });
    assert.equal(failRes.status, 503);
    assert.equal((await failRes.text()).includes('dlp.presidio'), false);
  });
});
