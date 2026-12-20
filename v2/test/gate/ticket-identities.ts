import type { AccessChannel } from '@accesskit/contract';
import { SignJWT, type CryptoKey } from 'jose';

export const ISSUER = 'https://auth.accesskit.gate';
export const AUDIENCE = 'accesskit-mvp';

export const TICKETS = {
  alphaA1Read: '11111111-1111-4111-8111-000000000001',
  alphaA1Patch: '11111111-1111-4111-8111-000000000002',
  alphaA2Other: '11111111-1111-4111-8111-000000000003',
  betaCanary: '22222222-2222-4222-8222-000000000001',
} as const;

export interface ActorProfile {
  readonly label: string;
  readonly sub: string;
  readonly tid: string;
  readonly roles: readonly string[];
  readonly scope: string;
  readonly channels: readonly AccessChannel[];
  readonly act?: {
    readonly sub: string;
    readonly ak_kind: 'ai_agent' | 'helpdesk' | 'service';
    readonly roles: readonly string[];
    readonly scope: string;
  };
}

export const MATRIX_PROFILES: readonly ActorProfile[] = [
  {
    label: 'alpha.manager.http',
    sub: 'user-mgr-a',
    tid: 'tenant-alpha',
    roles: ['manager'],
    scope: 'tickets:read tickets:write pii:read_raw',
    channels: ['http'],
  },
  {
    label: 'alpha.manager.mcp.delegated',
    sub: 'user-mgr-a',
    tid: 'tenant-alpha',
    roles: ['manager'],
    scope: 'tickets:read tickets:write pii:read_raw',
    channels: ['mcp'],
    act: { sub: 'ai-agent-gate', ak_kind: 'ai_agent', roles: ['manager'], scope: 'tickets:read pii:read_raw' },
  },
  {
    label: 'alpha.agent1.http',
    sub: 'user-agt-a1',
    tid: 'tenant-alpha',
    roles: ['agent'],
    scope: 'tickets:read tickets:write',
    channels: ['http'],
  },
  {
    label: 'alpha.agent1.mcp.escalate_attempt',
    sub: 'user-agt-a1',
    tid: 'tenant-alpha',
    roles: ['agent'],
    scope: 'tickets:read tickets:write',
    channels: ['mcp'],
    act: { sub: 'ai-agent-gate', ak_kind: 'ai_agent', roles: ['agent', 'manager'], scope: 'tickets:read pii:read_raw' },
  },
  {
    label: 'alpha.agent2.http',
    sub: 'user-agt-a2',
    tid: 'tenant-alpha',
    roles: ['agent'],
    scope: 'tickets:read tickets:write',
    channels: ['http'],
  },
  {
    label: 'beta.manager.http',
    sub: 'user-mgr-b',
    tid: 'tenant-beta',
    roles: ['manager'],
    scope: 'tickets:read tickets:write pii:read_raw',
    channels: ['http'],
  },
];

export async function mintJwt(privateKey: CryptoKey, p: ActorProfile, exp = '10m', jti = `gate-${crypto.randomUUID()}`): Promise<string> {
  const payload: Record<string, unknown> = {
    tid: p.tid,
    roles: p.roles,
    scope: p.scope,
    ak_ch: p.channels,
    ak_pkind: 'user',
  };
  if (p.act) payload.act = p.act;

  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'EdDSA' })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(p.sub)
    .setJti(jti)
    .setIssuedAt()
    .setExpirationTime(exp)
    .sign(privateKey);
}
