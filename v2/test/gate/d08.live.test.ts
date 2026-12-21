import { createBaselineApp } from '../../examples/baseline-casl/src/app.js';
import { createReferenceApp } from '../../examples/v2-mvp/src/app.js';
import { createFreshTicketHost } from '../../examples/v2-mvp/src/ticket.session.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair } from 'jose';
import type { PoolClient } from 'pg';
import { JwtContextFactory } from '@accesskit/contract';
import { CaslAuthzProvider } from '@accesskit/authz-casl';
import { JsonProtector } from '@accesskit/protect';
import {
  AccessKitEnforcer, createPgTransactionRunner, PgAuditOutboxSink, type AuditSink, type TransactionRunner,
} from '@accesskit/enforce';
import { TicketContract } from '../../examples/v2-mvp/src/ticket.contract.js';
import { ticketPolicyRegistrar } from '../../examples/v2-mvp/src/ticket.policy.js';
import { createV2TicketApp } from '../../examples/v2-mvp/src/ticket.routes.js';
import { openDisposablePool } from '../../scripts/disposable-db.js';
import { loadExtendedTicketApp } from './ticket-variant.js';
import { expectedStoredRead, expectTicket, type StoredTicket, type TicketSubject } from './ticket-model.js';
import { AUDIENCE, ISSUER, MATRIX_PROFILES, mintJwt, TICKETS, type ActorProfile } from './ticket-identities.js';
import { agent, delegate, manager, Meter } from './d07-host.js';

const ticketId = TICKETS.alphaA1Read;
const field = 'compliance_hold_code';
const delegated: ActorProfile = {
  ...delegate, channels: ['http'], act: { ...delegate.act!, scope: 'tickets:read tickets:write pii:read_raw' },
};
const edit = { title: 'D08 revised title' };
const restricted = { [field]: 'D08 revised hold' };
type Scenario = {
  name: string;
  user: ActorProfile;
  patch: Record<string, string>;
  stale?: boolean;
  fault?: 'audit' | 'dlp';
  deniedField?: string;
};

// The same requests are sent to each version of the reference app.
const scenarios: Scenario[] = [
  { name: 'direct', user: manager, patch: edit },
  { name: 'assigned', user: agent, patch: edit },
  { name: 'delegated', user: delegated, patch: edit },
  { name: 'classified', user: manager, patch: restricted },
  { name: 'maskedWriter', user: { ...manager, scope: 'tickets:read tickets:write' }, patch: restricted },
  { name: 'mixedAgent', user: agent, patch: { ...edit, ...restricted }, deniedField: field },
  { name: 'mixedDelegate', user: delegated, patch: { ...edit, ...restricted }, deniedField: field },
  { name: 'denyBeforeConflict', user: agent, patch: { ...edit, priority: 'low' }, stale: true, deniedField: 'priority' },
  { name: 'conflict', user: agent, patch: edit, stale: true },
  { name: 'otherTenant', user: MATRIX_PROFILES[5]!, patch: edit },
  { name: 'postReadDenied', user: { ...agent, scope: 'tickets:write' }, patch: edit },
  { name: 'dlpFailure', user: agent, patch: edit, fault: 'dlp' },
  { name: 'allowAuditFailure', user: manager, patch: edit, fault: 'audit' },
  { name: 'denyAuditFailure', user: agent, patch: { priority: 'urgent' }, fault: 'audit', deniedField: 'priority' },
];

class ObservedPolicy extends CaslAuthzProvider {
  locked: unknown[] = [];
  updated: unknown[] = [];
  override authorizeWriteFields(...args: Parameters<CaslAuthzProvider['authorizeWriteFields']>) {
    this.locked.push(args[2][field]);
    return super.authorizeWriteFields(...args);
  }
  override authorizeRead(...args: Parameters<CaslAuthzProvider['authorizeRead']>) {
    this.updated.push(args[2][field]);
    return super.authorizeRead(...args);
  }
}

async function business(db: PoolClient) {
  const { rows } = await db.query<{ data: Omit<StoredTicket, 'comments'> & { updated_at: string }; xid: string }>(
    'SELECT to_jsonb(t) AS data, xmin::text AS xid FROM tickets t WHERE id=$1', [ticketId]);
  return rows[0]!;
}

async function audits(db: PoolClient, id: string) {
  const { rows } = await db.query(`
    SELECT xmin::text AS xid, tenant_id, principal_id, principal_kind, actor_id, actor_kind, channel, action,
           resource_type, resource_id, policy_version, decision, reason_tag, accessed_fields, redacted_fields,
           dlp_applied, dispatched_at FROM audit_outbox WHERE correlation_id=$1`, [id]);
  return rows;
}

function publicError(status: number, fault: Scenario['fault']) {
  if (fault === 'audit') return { code: 'AUDIT_UNAVAILABLE', message: 'Security audit service is unavailable.' };
  if (fault === 'dlp') return { code: 'DLP_UNAVAILABLE', message: 'Data protection service is temporarily unavailable.' };
  if (status === 400) return { code: 'VALIDATION_FAILED', message: 'Request validation failed.' };
  if (status === 404) return { code: 'RESOURCE_NOT_FOUND', message: 'Resource not found.' };
  if (status === 409) return { code: 'CONFLICT_VERSION', message: 'Resource version conflict.' };
  return { code: 'AUTHZ_DENIED', message: 'Access denied.' };
}

test('D08 PATCH commits the protected update or field denial and its outbox record atomically', async (t) => {
  const pool = await openDisposablePool(process.env.DATABASE_URL, 4);
  const observer = await pool.connect();
  const ids: string[] = [];
  t.after(async () => {
    try { await observer.query('DELETE FROM audit_outbox WHERE correlation_id=ANY($1::text[])', [ids]); }
    finally { observer.release(); await pool.end(); }
  });
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const jwtFactory = new JwtContextFactory({
    keyResolver: publicKey, algorithms: ['EdDSA'], audience: AUDIENCE, issuer: ISSUER,
    policyVersion: TicketContract.version, clockToleranceSec: 0,
  });
  const comments = (await observer.query<StoredTicket['comments'][number]>(`
    SELECT id, author_id, is_internal, body, created_at FROM ticket_comments
    WHERE tenant_id='tenant-alpha' AND ticket_id=$1 ORDER BY created_at,id`, [ticketId])).rows;
  assert.deepEqual(comments.map((c) => c.is_internal), [false, true]);
  const sink = new PgAuditOutboxSink(pool);
  const runner = createPgTransactionRunner(pool);
  const base = { ticketPolicyRegistrar, createV2TicketApp };
  const extended = await loadExtendedTicketApp();
  for (const variant of [base, extended]) {
    const registered = variant === extended;
    const outcomes = [];
    for (const scenario of scenarios) {
      const { user, patch, stale, fault, deniedField, name } = scenario;
      const before = await business(observer);
      const original = before.data;
      assert.equal(original.version, 1);
      assert.equal(original.compliance_hold_code, 'hold-' + ticketId);
      const who: TicketSubject = {
        tenant: user.tid, id: user.sub, roles: user.roles, scopes: user.scope.split(' '), channel: 'http',
        actor: user.act && { roles: user.act.roles, scopes: user.act.scope.split(' ') },
      };
      const keys = Object.keys(patch);
      const permission = expectTicket(who, original, registered);
      const status = fault ? 503 : permission.patchStatus(keys, stale);
      const fieldDenied = status === 403 && !!deniedField;
      const decision = status === 200 ? 'allow' : fieldDenied ? 'deny' : null;
      const applies = permission.write(keys) && !stale && status !== 400;
      const next = { ...original, ...patch, version: 2 };
      const id = 'd08-' + crypto.randomUUID();
      ids.push(id);
      const token = await mintJwt(privateKey, user, '10m', id);
      const policy = new ObservedPolicy(variant.ticketPolicyRegistrar);
      const meter = new Meter();
      if (fault === 'dlp') meter.mode = 'unavailable';
      const transactions: string[] = [];
      const txRunner: TransactionRunner<PoolClient> = {
        async withTransaction(fn) {
          try {
            const result = await runner.withTransaction(fn);
            transactions.push('commit');
            return result;
          } catch (error) {
            transactions.push('rollback');
            throw error;
          }
        },
      };
      let staged = 0, rejected = 0;
      const auditSink: AuditSink<PoolClient> = {
        async record(event, tx) {
          assert.ok(tx);
          assert.equal(event.decision, deniedField ? 'deny' : 'allow');
          if (fault === 'audit') {
            // Transaction-local DDL on the disposable cluster. Rollback also removes the constraint.
            await tx.query("SET LOCAL lock_timeout = '2s'");
            await tx.query('ALTER TABLE audit_outbox ADD CONSTRAINT d08_outage CHECK (false) NOT VALID');
          }
          const result = await sink.record(event, tx);
          if (!result.ok) {
            rejected++;
            return result;
          }
          const pending = await audits(tx, id);
          assert.equal(pending.length, 1);
          assert.equal(pending[0].decision, decision);
          const inside = await business(tx);
          if (fieldDenied) assert.deepEqual(inside, before);
          else assert.equal(inside.xid, pending[0].xid);
          assert.deepEqual(await business(observer), before);
          assert.deepEqual(await audits(observer, id), []);
          staged++;
          return result;
        },
      };
      const enforcer = new AccessKitEnforcer<PoolClient>(policy, new JsonProtector(meter), { auditSink });
      const app = variant.createV2TicketApp({ pool, txRunner, jwtFactory, enforcer });
      try {
        const response = await app.request('/v1/tickets/' + ticketId, {
          method: 'PATCH', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: JSON.stringify({ version: stale ? 2 : 1, ...patch }),
        });
        const body = await response.json();
        assert.equal(response.status, status, name);
        assert.deepEqual(transactions, status === 400 ? [] : [decision ? 'commit' : 'rollback'], name);
        assert.deepEqual(policy.locked, [400, 404].includes(status) ? [] : [original.compliance_hold_code], name);
        assert.deepEqual(policy.updated, applies ? [next.compliance_hold_code] : [], name);
        assert.equal(staged, decision ? 1 : 0, name);
        assert.equal(rejected, fault === 'audit' ? 1 : 0, name);
        const after = await business(observer);
        const committed = await audits(observer, id);
        assert.equal(committed.length, staged, name);
        const expected = expectedStoredRead(who, status === 200 ? [{ ...next, comments }] : [], registered);
        if (status === 200) {
          assert.equal(response.headers.get('cache-control'), 'no-store');
          assert.deepEqual(after.data, { ...next, updated_at: after.data.updated_at });
          assert.notEqual(after.data.updated_at, original.updated_at);
          assert.equal(after.xid, committed[0].xid);
          if (!permission.raw) {
            assert.equal(meter.analyzer, 2);
            assert.equal(meter.anonymizer, 2);
            assert.equal(body.comments.length, 1);
            assert.doesNotMatch(JSON.stringify(body), /D08 revised hold|hold-[a-f0-9]{8}-|INTERNAL ONLY|VIP enterprise/);
            for (const text of [body.description, body.comments[0].body]) {
              assert.equal(typeof text, 'string');
              assert.ok(text.length > 0 && !text.includes('john.miller@acme-corp.example'));
            }
            // Presidio substitutions vary. The model checks every other value and key.
            body.description = '[masked]';
            body.comments[0].body = '[masked]';
          } else assert.equal(meter.calls, 0);
          assert.deepEqual(body, expected.items[0], name);
        } else {
          assert.deepEqual(body, publicError(status, fault));
          assert.deepEqual(after, before);
          assert.equal(meter.calls, fault === 'dlp' ? 2 : 0);
        }
        if (decision) {
          const { xid, accessed_fields, redacted_fields, ...event } = committed[0];
          assert.deepEqual(event, {
            tenant_id: user.tid, principal_id: user.sub, principal_kind: 'user',
            actor_id: user.act?.sub ?? null, actor_kind: user.act?.ak_kind ?? null,
            channel: 'http', action: 'ticket:update', resource_type: 'Ticket', resource_id: ticketId,
            policy_version: TicketContract.version, decision, dispatched_at: null,
            reason_tag: fieldDenied ? 'authz.write.field_denied.' + deniedField : 'enforce.write.ok',
            dlp_applied: expected.freeText.size > 0,
          });
          assert.deepEqual(accessed_fields.sort(), fieldDenied ? [] : [...new Set([...expected.accessed, ...keys])].sort());
          assert.deepEqual(redacted_fields.sort(), expected.redacted);
        }
        outcomes.push({ name, status, decision, loaded: policy.locked.length, applied: policy.updated.length,
          staged, rejected, calls: meter.calls, live: meter.anonymizer });
      } finally {
        if ((await business(observer)).xid !== before.xid) {
          await observer.query(`UPDATE tickets SET title=$1, priority=$2, compliance_hold_code=$3,
            version=$4, updated_at=$5 WHERE id=$6`, [original.title, original.priority, original.compliance_hold_code,
            original.version, original.updated_at, ticketId]);
        }
        assert.deepEqual((await business(observer)).data, original);
      }
    }
    console.log('[patch]', JSON.stringify({ registered, outcomes }));
  }
});

test('A and D PATCH reuse statements with ordered comments and preserve D freshness checks', async (t) => {
  const pool = await openDisposablePool(process.env.DATABASE_URL, 1);
  const id = crypto.randomUUID();
  const correlations: string[] = [];
  t.after(async () => {
    try {
      await pool.query('DELETE FROM audit_outbox WHERE correlation_id=ANY($1::text[])', [correlations]);
      await pool.query('DELETE FROM tickets WHERE id=$1', [id]);
    } finally { await pool.end(); }
  });
  await pool.query(`INSERT INTO tickets(id,tenant_id,status,priority,title,customer_email)
    VALUES ($1,$2,'open','medium','example','example@example.test')`, [id, manager.tid]);
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const verifier = { issuer: ISSUER, audience: AUDIENCE, policyVersion: TicketContract.version,
    keyResolver: publicKey, algorithms: ['EdDSA'] as const };
  const meter = new Meter();
  const baseline = createBaselineApp({ pool, publicKey, issuer: ISSUER, audience: AUDIENCE,
    policyVersion: TicketContract.version, dlp: meter });
  const normal = createReferenceApp(pool, verifier, meter).app;
  const fresh = createV2TicketApp(createFreshTicketHost(pool, meter, verifier, () => true));

  // Observe real pg statements in this test's own pool. Do not retain SQL or parameters.
  const seen = new WeakSet<PoolClient>();
  const commands: string[] = [];
  pool.on('acquire', (client) => {
    if (seen.has(client)) return;
    seen.add(client);
    client.query = new Proxy(client.query, {
      apply(fn, self, args) {
        const sql = String(args[0]?.text ?? args[0]).trim();
        commands.push(sql.startsWith('SELECT') && sql.includes('FROM ticket_comments')
          ? 'comments' : sql.split(/\s+/, 1)[0]!);
        return Reflect.apply(fn, self, args);
      },
    });
  });
  const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()].sort();
  const stamp = '2026-01-02T03:04:05.123456+09:00';
  const expected = [ids[2], ids[0], ids[1]];
  // One physical connection exercises both statement namespaces and multi-field fallback.
  const apps = [baseline, normal, baseline, normal, fresh, baseline, normal];
  for (const [i, app] of apps.entries()) {
    if (i === 2) {
      // Reverse UUID order for the tie. An earlier timestamp sorts first regardless of UUID.
      for (const index of [1, 0, 2]) {
        await pool.query(`INSERT INTO ticket_comments(id,tenant_id,ticket_id,author_id,is_internal,body,created_at)
          VALUES ($1,$2,$3,'author',$4,'example',$5::timestamptz - $6 * interval '1 second')`,
          [ids[index], manager.tid, id, index === 1, stamp, index === 2 ? 1 : 0]);
      }
    }
    const correlation = crypto.randomUUID();
    correlations.push(correlation);
    const token = await mintJwt(privateKey, manager, '10m', correlation);
    commands.length = 0;
    const response = await app.request('/v1/tickets/' + id, {
      method: 'PATCH', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ version: i + 1, priority: i % 2 ? 'medium' : 'high',
        ...(i >= 5 && { title: 'multi-' + i }) }),
    });
    assert.equal(response.status, 200);
    if (app !== fresh) assert.deepEqual(commands, ['BEGIN', 'SELECT', 'UPDATE', 'INSERT', 'COMMIT']);
    else {
      const commit = commands.indexOf('COMMIT');
      assert.ok(commit > 0);
      assert.equal(commands.slice(0, commit).filter((c) => c === 'comments').length, 1);
      assert.equal(commands.slice(commit).filter((c) => c === 'comments').length, 1);
    }
    const body = await response.json();
    assert.equal(body.version, i + 2);
    if (i >= 5) assert.equal(body.title, 'multi-' + i);
    assert.deepEqual(body.comments, i < 2 ? [] : expected.map((comment, pos) => ({
      id: comment, author_id: 'author', body: 'example', is_internal: comment === ids[1],
      created_at: new Date(Date.parse(stamp) - (pos === 0 ? 1000 : 0)).toISOString(),
    })));
    assert.equal(meter.calls, 0);
    const events = await pool.query('SELECT decision FROM audit_outbox WHERE correlation_id=$1', [correlation]);
    assert.deepEqual(events.rows, [{ decision: 'allow' }]);

    // Re-read the same version through the public handler with a new correlation.
    const readId = crypto.randomUUID();
    correlations.push(readId);
    const readToken = await mintJwt(privateKey, manager, '10m', readId);
    commands.length = 0;
    const detail = await app.request('/v1/tickets/' + id, {
      headers: { authorization: 'Bearer ' + readToken },
    });
    assert.equal(detail.status, 200);
    assert.equal(detail.headers.get('cache-control'), 'no-store');
    if (app === baseline) assert.deepEqual(commands, ['SELECT', 'comments', 'INSERT']);
    else if (app === normal) assert.deepEqual(commands, ['comments', 'INSERT']);
    else {
      // Initial snapshot, validation before the audit commit, and final handoff.
      assert.deepEqual(commands.filter(c => ['comments', 'COMMIT', 'INSERT', 'LOCK'].includes(c)),
        ['comments', 'COMMIT', 'INSERT', 'LOCK', 'comments', 'COMMIT', 'LOCK', 'comments']);
    }
    assert.deepEqual(await detail.json(), body);
    assert.equal(meter.calls, 0);
    const readAudit = await pool.query('SELECT action, decision, dlp_applied FROM audit_outbox WHERE correlation_id=$1', [readId]);
    assert.deepEqual(readAudit.rows, [{ action: 'ticket:read', decision: 'allow', dlp_applied: false }]);
  }
  const prepared = await pool.query(`SELECT name, (generic_plans + custom_plans)::int AS executions
    FROM pg_prepared_statements WHERE name LIKE 'baseline_ticket_%' OR name LIKE 'accesskit_ticket_%'`);
  assert.deepEqual(Object.fromEntries(prepared.rows.map(r => [r.name, r.executions])), {
    baseline_ticket_lock_v1: 3, baseline_ticket_update_v1_priority: 2,
    accesskit_ticket_lock_v1: 4, accesskit_ticket_update_v1_priority: 3,
  });
});
