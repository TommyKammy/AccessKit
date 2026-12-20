import type { Context, MiddlewareHandler } from 'hono';
import type { JwtContextFactory, SecurityContext } from '@accesskit/contract';
import type { EnforceResult } from './types.js';

export interface AccessKitHonoEnv {
  Variables: {
    secCtx: SecurityContext;
  };
}

export function createHonoAuthMiddleware(
  jwtFactory: JwtContextFactory,
): MiddlewareHandler<AccessKitHonoEnv> {
  return async (c, next) => {
    const res = await jwtFactory.fromBearerToken(
      c.req.header('authorization'),
      'http',
      c.req.header('x-request-id'),
    );
    if (!res.ok) {
      return c.json(
        { code: res.error.code, message: res.error.publicMessage },
        res.error.httpStatus,
      );
    }
    c.set('secCtx', res.value);
    await next();
  };
}

export function sendEnforcedResponse(c: Context, result: EnforceResult): Response {
  if (!result.ok) {
    return c.json(
      { code: result.error.code, message: result.error.publicMessage },
      result.error.httpStatus,
    );
  }

  const body = new Uint8Array(result.value.bytes);
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': result.value.contentType,
      'cache-control': 'no-store',
    },
  });
}
