import { projectPolicy } from './project.contract.js';
import { addProjects } from './project.routes.js';
import type { Pool } from 'pg';
import { JwtContextFactory, type JwtVerifierConfig } from '@accesskit/contract';
import { CaslAuthzProvider } from '@accesskit/authz-casl';
import { JsonProtector, type DlpProvider } from '@accesskit/protect';
import { AccessKitEnforcer, createPgTransactionRunner, PgAuditOutboxSink } from '@accesskit/enforce';
import { ticketPolicyRegistrar } from './ticket.policy.js';
import { createV2TicketApp } from './ticket.routes.js';

export function createReferenceApp(pool: Pool, verifier: JwtVerifierConfig, dlp: DlpProvider) {
  const jwtFactory = new JwtContextFactory(verifier);
  const authz = new CaslAuthzProvider((authority, rules) => {
    ticketPolicyRegistrar(authority, rules);
    projectPolicy(authority, rules);
  });
  const enforcer = new AccessKitEnforcer(authz, new JsonProtector(dlp), { auditSink: new PgAuditOutboxSink(pool) });
  const txRunner = createPgTransactionRunner(pool);
  const app = createV2TicketApp({ pool, jwtFactory, enforcer, txRunner });
  addProjects(app, { pool, enforcer }, txRunner);
  return { app, pool, jwtFactory, enforcer };
}
