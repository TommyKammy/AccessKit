import {
  createRemoteJWKSet,
  jwtVerify,
  errors as JoseErrors,
  type JWTPayload,
  type JWTVerifyGetKey,
  type CryptoKey,
  type KeyObject,
} from 'jose';
import {
  freezeSecurityContext,
  type AccessChannel,
  type Actor,
  type Principal,
  type SecurityContext,
} from './context.js';
import { err, ok, type Result } from './result.js';

export type AllowedJwsAlg = 'RS256' | 'ES256' | 'EdDSA';

export interface JwtVerifierConfig {
  readonly issuer: string;
  readonly audience: string | readonly string[];
  readonly keyResolver: JWTVerifyGetKey | CryptoKey | KeyObject | Uint8Array;
  readonly algorithms?: readonly AllowedJwsAlg[];
  readonly clockToleranceSec?: number;
  readonly policyVersion: string;
  /** Host admission check on verified claims. Requires a signed jti. Cannot grant new privileges. */
  readonly isCurrent?: (ctx: SecurityContext, tokenId: string) => boolean | Promise<boolean>;
  readonly claimMap?: {
    readonly tenantId?: string;
    readonly roles?: string;
    readonly scopes?: string;
    readonly allowedChannels?: string;
    readonly principalKind?: string;
  };
}

interface RawActClaim {
  sub?: unknown;
  ak_kind?: unknown;
  roles?: unknown;
  scope?: unknown;
  act?: unknown;
}

export function createJwksKeyResolver(jwksUrl: string): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(jwksUrl));
}

export class JwtContextFactory {
  private readonly algorithms: AllowedJwsAlg[];
  private readonly claims: Required<NonNullable<JwtVerifierConfig['claimMap']>>;

  constructor(private readonly config: JwtVerifierConfig) {
    this.algorithms = [...(config.algorithms ?? ['RS256', 'ES256', 'EdDSA'])];
    this.claims = {
      tenantId: config.claimMap?.tenantId ?? 'tid',
      roles: config.claimMap?.roles ?? 'roles',
      scopes: config.claimMap?.scopes ?? 'scope',
      allowedChannels: config.claimMap?.allowedChannels ?? 'ak_ch',
      principalKind: config.claimMap?.principalKind ?? 'ak_pkind',
    };
  }

  async fromBearerToken(
    rawToken: string | undefined,
    channel: AccessChannel,
    correlationIdFallback?: string,
  ): Promise<Result<SecurityContext>> {
    if (!rawToken || rawToken.trim().length === 0) {
      return err({
        code: 'AUTH_MISSING_TOKEN',
        publicMessage: 'Authentication required.',
        httpStatus: 401,
        reasonTag: 'jwt.missing',
      });
    }

    const token = rawToken.startsWith('Bearer ') ? rawToken.slice(7).trim() : rawToken.trim();

    let payload: JWTPayload;
    try {
      const verified = await jwtVerify(
        token,
        this.config.keyResolver,
        {
          issuer: this.config.issuer,
          audience: this.config.audience as string | string[],
          algorithms: this.algorithms,
          clockTolerance: this.config.clockToleranceSec ?? 5,
        },
      );
      payload = verified.payload;
    } catch (e) {
      if (e instanceof JoseErrors.JWTExpired) {
        return err({
          code: 'AUTH_EXPIRED_TOKEN',
          publicMessage: 'Token has expired.',
          httpStatus: 401,
          reasonTag: 'jwt.expired',
        });
      }
      return err({
        code: 'AUTH_INVALID_TOKEN',
        publicMessage: 'Invalid authentication token.',
        httpStatus: 401,
        reasonTag: 'jwt.verify_failed',
      });
    }

    const sub = asNonEmptyString(payload.sub);
    const tenantId = asNonEmptyString(payload[this.claims.tenantId]);
    if (!sub || typeof payload.iat !== 'number' || typeof payload.exp !== 'number') {
      return err({
        code: 'AUTH_INVALID_TOKEN',
        publicMessage: 'Invalid authentication token.',
        httpStatus: 401,
        reasonTag: 'jwt.missing_standard_claims',
      });
    }
    if (!tenantId) {
      return err({
        code: 'AUTH_MISSING_TENANT',
        publicMessage: 'Tenant context is required.',
        httpStatus: 403,
        reasonTag: 'jwt.missing_tenant',
      });
    }

    const allowedChannels = parseStringList(payload[this.claims.allowedChannels]);
    if (allowedChannels.length > 0 && !allowedChannels.includes(channel)) {
      return err({
        code: 'AUTH_CHANNEL_FORBIDDEN',
        publicMessage: 'Access via this channel is not permitted.',
        httpStatus: 403,
        reasonTag: `jwt.channel_forbidden.${channel}`,
      });
    }

    const rawKind = payload[this.claims.principalKind];
    const principalKind = rawKind === 'service' ? 'service' : 'user';
    const principal: Principal = {
      id: sub,
      kind: principalKind,
      roles: parseStringList(payload[this.claims.roles]),
      scopes: parseScopeClaim(payload[this.claims.scopes]),
      attributes: extractSafeAttributes(payload['ak_attrs']),
    };

    let actor: Actor | undefined;
    if (payload['act'] !== undefined) {
      const parsedActor = parseActorClaim(payload['act']);
      if (!parsedActor.ok) return parsedActor;
      actor = parsedActor.value;
    }

    const tokenId = asNonEmptyString(payload.jti);
    const ctx = freezeSecurityContext({
      tenantId, principal, actor, channel,
      correlationId: tokenId ?? correlationIdFallback ?? crypto.randomUUID(),
      issuedAt: payload.iat,
      expiresAt: payload.exp,
      policyVersion: this.config.policyVersion,
    });
    if (this.config.isCurrent) {
      if (!tokenId || tokenId !== payload.jti) {
        return err({
          code: 'AUTH_INVALID_TOKEN', publicMessage: 'Invalid authentication token.',
          httpStatus: 401, reasonTag: 'jwt.invalid_token_id',
        });
      }
      try {
        if (await this.config.isCurrent(ctx, tokenId) !== true) {
          return err({
            code: 'AUTHZ_DENIED', publicMessage: 'Access denied.',
            httpStatus: 403, reasonTag: 'jwt.not_current',
          });
        }
      } catch {
        return err({
          code: 'AUTH_UNAVAILABLE', publicMessage: 'Authorization service is unavailable.',
          httpStatus: 503, reasonTag: 'jwt.authority_unavailable',
        });
      }
      // The token can expire while the host is checking the authoritative state.
      if (Date.now() / 1000 >= ctx.expiresAt) {
        return err({
          code: 'AUTH_EXPIRED_TOKEN', publicMessage: 'Token has expired.',
          httpStatus: 401, reasonTag: 'jwt.expired',
        });
      }
    }
    return ok(ctx);
  }
}

function parseActorClaim(raw: unknown): Result<Actor> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return err({
      code: 'AUTH_INVALID_DELEGATION',
      publicMessage: 'Invalid delegation claim.',
      httpStatus: 403,
      reasonTag: 'jwt.act.malformed',
    });
  }
  const act = raw as RawActClaim;
  if (act.act !== undefined) {
    return err({
      code: 'AUTH_INVALID_DELEGATION',
      publicMessage: 'Nested delegation is not supported.',
      httpStatus: 403,
      reasonTag: 'jwt.act.nested_unsupported',
    });
  }
  const actorId = asNonEmptyString(act.sub);
  if (!actorId) {
    return err({
      code: 'AUTH_INVALID_DELEGATION',
      publicMessage: 'Invalid delegation subject.',
      httpStatus: 403,
      reasonTag: 'jwt.act.missing_sub',
    });
  }
  const kind =
    act.ak_kind === 'ai_agent' || act.ak_kind === 'helpdesk' || act.ak_kind === 'service'
      ? act.ak_kind
      : 'service';

  return ok({
    id: actorId,
    kind,
    allowedRoles: parseStringList(act.roles),
    allowedScopes: parseScopeClaim(act.scope),
  });
}

function asNonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

function parseStringList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === 'string' && x.length > 0);
}

function parseScopeClaim(v: unknown): string[] {
  if (typeof v === 'string') return v.split(/\s+/).filter(Boolean);
  return parseStringList(v);
}

function extractSafeAttributes(v: unknown): Record<string, string | number | boolean> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Record<string, string | number | boolean> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      out[k] = val;
    }
  }
  return out;
}
