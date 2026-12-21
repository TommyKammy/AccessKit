import { addBaselineProjects } from './project.js';
import { Hono } from 'hono';
import type { Pool } from 'pg';
import type { CryptoKey } from 'jose';
import { JwtContextFactory, type SecurityContext } from '@accesskit/contract';
import type { DlpClient } from './helpers.js';
import { createBaselineTicketRoutes } from './routes.js';

type Env = {
  Variables: {
    secCtx: SecurityContext;
  };
};

export interface BaselineAppOptions {
  readonly pool: Pool;
  readonly dlp: DlpClient;
  readonly publicKey: CryptoKey;
  readonly issuer: string;
  readonly audience: string;
  readonly policyVersion: string;
}

export function createBaselineApp(opts: BaselineAppOptions): Hono<Env> {
  const jwtFactory = new JwtContextFactory({
    issuer: opts.issuer,
    audience: opts.audience,
    keyResolver: opts.publicKey,
    algorithms: ['EdDSA'],
    policyVersion: opts.policyVersion,
  });

  const app = new Hono<Env>();

  app.use('/v1/*', async (c, next) => {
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
  });

  app.onError((_error, c) => c.json({ code: 'SERVICE_UNAVAILABLE' }, 503));
  app.route('/', createBaselineTicketRoutes(opts.pool, opts.dlp));
  addBaselineProjects(app, opts.pool);
  return app;
}
