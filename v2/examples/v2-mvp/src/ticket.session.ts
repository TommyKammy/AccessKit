import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolClient } from 'pg';
import { JwtContextFactory, err, type JwtVerifierConfig, type SecurityContext } from '@accesskit/contract';
import { CaslAuthzProvider } from '@accesskit/authz-casl';
import { JsonProtector, type DlpProvider } from '@accesskit/protect';
import {
  AccessKitEnforcer, PgAuditOutboxSink, type EnforceResult, type SqlQueryable, type TransactionRunner,
} from '@accesskit/enforce';
import { ticketPolicyRegistrar } from './ticket.policy.js';

type Loader<T> = (db: SqlQueryable) => Promise<T>;
interface Session {
  enforcer: AccessKitEnforcer<PoolClient>;
  load<T>(read: Loader<T>, updated?: T): Promise<T>;
  txRunner: TransactionRunner<PoolClient>;
  check: () => void;
}
type Work = (session: Session) => Promise<EnforceResult>;
type Run = (ctx: SecurityContext, signal: AbortSignal | undefined, work: Work) => Promise<EnforceResult>;
export type TicketHost = { jwtFactory: JwtContextFactory } & (
  { run: Run } | { pool: Pool; enforcer: AccessKitEnforcer<PoolClient>; txRunner?: TransactionRunner<PoolClient> }
);

export type HttpTicketHost = TicketHost & ({ run: Run } | { txRunner: TransactionRunner<PoolClient> });

// Keep the original measurement path separate from the D09 reference host.
export function ticketRunner(host: TicketHost): Run {
  if ('run' in host) return host.run;
  return (_ctx, _signal, work) => work({
    enforcer: host.enforcer, load: async (read, updated) => updated ?? read(host.pool), check() {},
    get txRunner() {
      if (!host.txRunner) throw new Error('PATCH requires a transaction runner');
      return host.txRunner;
    },
  });
}

export type Phase = 'parent' | 'loaded' | 'staged' | 'checked' | 'committed';
type Current = (ctx: SecurityContext, tokenId: string) => boolean;

// Single-process reference authority. All state changes and PG commit requests
// share this queue. A queued change becomes effective when its callback runs.
export function createFreshTicketHost(pool: Pool, dlp: DlpProvider,
  verifier: Omit<JwtVerifierConfig, 'isCurrent' | 'clockToleranceSec'>, initial: Current,
  observe?: (phase: Phase) => Promise<void>) {
  let current = initial;
  let tail = Promise.resolve();
  function serialize<T>(fn: () => Promise<T>) {
    const done = tail.then(fn);
    tail = done.then(() => {}, () => {});
    return done;
  }
  const replace = (next: Current) => serialize(async () => { current = next; });
  const admitted = new WeakMap<SecurityContext, string>();
  const jwtFactory = new JwtContextFactory({ ...verifier, clockToleranceSec: 0,
    isCurrent(ctx, id) {
      if (current(ctx, id) !== true) return false;
      admitted.set(ctx, id);
      return true;
    },
  });
  const authz = new CaslAuthzProvider(ticketPolicyRegistrar);
  const protector = new JsonProtector(dlp);

  const run: Run = async (ctx, signal, work) => {
    const deadline = Date.now() + 5000;
    let client: PoolClient | undefined;
    let compare: (() => Promise<boolean>) | undefined;
    const token = admitted.get(ctx);
    let writing = false;
    let releasing = false;
    let open = false;
    let failure: EnforceResult = err({ code: 'AUTH_UNAVAILABLE', httpStatus: 503,
      publicMessage: 'Authorization service is unavailable.', reasonTag: 'host.unavailable' });
    function reject(): never { throw new Error('Decision unavailable'); }
    function check() {
      if (signal?.aborted || Date.now() >= deadline) reject();
      if (!token) reject();
      const valid = current(ctx, token);
      if (Date.now() >= ctx.expiresAt * 1000) {
        failure = err({ code: 'AUTH_EXPIRED_TOKEN', httpStatus: 401,
          publicMessage: 'Token has expired.', reasonTag: 'host.expired' });
        reject();
      }
      if (Date.now() >= deadline) reject();
      if (valid !== true) {
        failure = err({ code: 'AUTHZ_DENIED', httpStatus: 403,
          publicMessage: 'Access denied.', reasonTag: 'host.changed' });
        reject();
      }
    }
    try {
      const db = await pool.connect();
      client = db;
      async function begin(mode = 'ISOLATION LEVEL READ COMMITTED') {
        open = true;
        await db.query('BEGIN ' + mode);
        await db.query("SET LOCAL lock_timeout = '1s'");
      }
      async function commit() {
        const result = await db.query('COMMIT');
        open = false;
        if (result.command !== 'COMMIT') reject();
      }
      async function validate(parentLocked = false) {
        // PATCH already holds the parent row. For lists, also block new page members.
        await db.query(parentLocked ? 'LOCK TABLE ticket_comments IN SHARE MODE'
          : 'LOCK TABLE tickets, ticket_comments IN SHARE MODE');
        if (!compare || !(await compare())) {
          failure = err({ code: 'AUTHZ_DENIED', httpStatus: 403,
            publicMessage: 'Access denied.', reasonTag: 'host.stale' });
          reject();
        }
        check();
      }
      const session: Session = {
        enforcer: new AccessKitEnforcer(authz, protector, { auditSink: new PgAuditOutboxSink(db) }),
        check,
        async load<T>(read: Loader<T>, updated?: T) {
          if (!writing) await begin('ISOLATION LEVEL REPEATABLE READ READ ONLY');
          check();
          // PATCH returns parent and children together. Retain both later comparisons
          // against independent reads under the existing locks.
          if (writing && updated !== undefined) await observe?.('parent');
          let first = true;
          const snapshot = writing && updated !== undefined ? updated : await read({
            async query<R>(sql: string, params?: readonly unknown[]) {
              const result = await (db as SqlQueryable).query<R>(sql, params);
              if (first) {
                first = false;
                await observe?.('parent');
              }
              return result;
            },
          });
          compare = async () => isDeepStrictEqual(snapshot, await read(db));
          if (!writing) {
            await commit();
            await begin(); // Stage the read audit separately from the initial snapshot.
          }
          await observe?.('loaded');
          return snapshot;
        },
        txRunner: {
          async withTransaction(fn) {
            writing = true;
            await begin();
            check();
            const decision = await fn(db);
            // A returned field denial must keep its audit. Engine aborts throw.
            if (typeof decision === 'object' && decision && 'ok' in decision && decision.ok === false) {
              await commit();
            } else await commitAllow();
            return decision;
          },
        },
      };
      async function commitAllow() {
        await observe?.('staged');
        await validate(writing);
        await observe?.('checked');
        await serialize(async () => {
          check(); // No await between this decision and submitting COMMIT.
          await commit();
        });
      }
      check();
      const result = await work(session);
      if (!result.ok) {
        // Read denials keep their mandatory audit. PATCH aborts always roll back.
        if (!writing && compare) await commit();
        return result;
      }
      if (!writing) await commitAllow();
      await observe?.('committed');
      // A change can commit during the round trip. Never retry a committed PATCH.
      await begin();
      await validate();
      check();
      releasing = true;
      return result;
    } catch {
      return failure;
    } finally {
      // Keep the final locks until handoff. Never return a client with an open TX.
      if (client) {
        const db = client;
        if (!open) db.release();
        else {
          const rollback = db.query('ROLLBACK').then(() => db.release(), () => db.release(true));
          if (!releasing) await rollback;
        }
      }
    }
  };
  return { jwtFactory, run, replace };
}
