import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { generateKeyPair } from 'jose';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { JwtContextFactory, ok, stripAkMeta } from '@accesskit/contract';
import { CaslAuthzProvider } from '@accesskit/authz-casl';
import { JsonProtector } from '@accesskit/protect';
import { AccessKitEnforcer, createPgTransactionRunner, PgAuditOutboxSink } from '@accesskit/enforce';
import { TicketContract } from '../../examples/v2-mvp/src/ticket.contract.js';
import { ticketPolicyRegistrar } from '../../examples/v2-mvp/src/ticket.policy.js';
import { createV2TicketApp } from '../../examples/v2-mvp/src/ticket.routes.js';
import { createV2TicketMcpServer } from '../../examples/v2-mvp/src/ticket.mcp.js';
import { openDisposablePool } from '../../scripts/disposable-db.js';
import { ISSUER, AUDIENCE, MATRIX_PROFILES, TICKETS, mintJwt } from './ticket-identities.js';
import { expectedPage, expectedStoredRead, type StoredTicket, type TicketSubject } from './ticket-model.js';
import { loadExtendedTicketApp } from './ticket-variant.js';

const field = 'compliance_hold_code';
const base = { TicketContract, ticketPolicyRegistrar, createV2TicketApp, createV2TicketMcpServer };
const profiles = [...MATRIX_PROFILES, {
  ...MATRIX_PROFILES[0]!, label: 'alpha.manager.http.without_raw', scope: 'tickets:read',
}];

// No policy predicate, app loader, contract or response contributes to the reference data.
async function snapshot(pool: Pool) {
  const { rows } = await pool.query<StoredTicket>(`
    SELECT id, tenant_id, assignee_id, status, priority, title, description, customer_email,
           internal_note, compliance_hold_code, version FROM tickets ORDER BY created_at DESC, id DESC`);
  const comments = await pool.query<StoredTicket['comments'][number] & { ticket_id: string; tenant_id: string }>(
    'SELECT * FROM ticket_comments ORDER BY created_at, id');
  assert.equal(rows.length, 244);
  assert.equal(comments.rows.length, 484);
  for (const row of rows) {
    assert.equal(row.compliance_hold_code, 'hold-' + row.id);
    row.comments = comments.rows.filter((c) => c.ticket_id === row.id && c.tenant_id === row.tenant_id);
  }
  const target = rows.find((r) => r.id === TICKETS.alphaA1Read)!;
  assert.deepEqual(target.comments.map((c) => c.is_internal), [false, true]);
  return rows;
}

class ObservedAuthz extends CaslAuthzProvider {
  readonly loaded: unknown[][] = [];
  override authorizeRead(...args: Parameters<CaslAuthzProvider['authorizeRead']>) {
    const row = args[2];
    this.loaded.push([row.id, row[field]]);
    return super.authorizeRead(...args);
  }
}

function checkSchema(schema: Record<string, unknown>, registered: boolean) {
  assert.equal(schema.additionalProperties, false);
  assert.equal(Object.hasOwn(schema.properties as object, field), registered);
  assert.doesNotMatch(JSON.stringify(schema), /x-ak|RESTRICTED|auditAccess|sensitivity/);
}

test('stored column reaches authorization, projection and outbox across both read contracts', async (t) => {
  const pool = await openDisposablePool(process.env.DATABASE_URL, 4);
  const ids: string[] = [];
  t.after(async () => {
    try { await pool.query('DELETE FROM audit_outbox WHERE correlation_id = ANY($1::text[])', [ids]); }
    finally { await pool.end(); }
  });
  const rows = await snapshot(pool);
  const { privateKey, publicKey } = await generateKeyPair('EdDSA');
  const jwtFactory = new JwtContextFactory({
    issuer: ISSUER, audience: AUDIENCE, keyResolver: publicKey, algorithms: ['EdDSA'],
    policyVersion: TicketContract.version,
  });
  const extended = await loadExtendedTicketApp();
  const before = TicketContract.readSchema.properties;
  const { compliance_hold_code, ...unchanged } = extended.TicketContract.readSchema.properties;
  assert.deepEqual(unchanged, before);
  assert.equal(compliance_hold_code['x-ak'].sensitivity, 'RESTRICTED');
  assert.equal(compliance_hold_code['x-ak'].auditAccess, true);
  let publicTools: unknown;
  for (const variant of [base, extended]) {
    const registered = variant === extended;
    const contract = variant.TicketContract;
    checkSchema(contract.publicPatchJsonSchema, registered);
    checkSchema(stripAkMeta(contract.readSchema), registered);
    const listSchema = stripAkMeta(contract.listEnvelopeSchema);
    assert.doesNotMatch(JSON.stringify(listSchema), /x-ak|RESTRICTED/);
    const properties = listSchema.properties as { items: { items: Record<string, unknown> } };
    assert.deepEqual(properties.items.items, stripAkMeta(contract.readSchema));
    const authz = new ObservedAuthz(variant.ticketPolicyRegistrar);
    const sent: string[] = [];
    const protector = new JsonProtector({
      async anonymizeText(text) {
        sent.push(text);
        return ok({ anonymizedText: '[masked]', entitiesDetected: 1 });
      },
    });
    const enforcer = new AccessKitEnforcer<PoolClient>(authz, protector, { auditSink: new PgAuditOutboxSink(pool) });
    const deps = { pool, jwtFactory, enforcer };
    const app = variant.createV2TicketApp({ ...deps, txRunner: createPgTransactionRunner(pool) });
    let token = '';
    const { server } = variant.createV2TicketMcpServer({ ...deps, resolveToken: () => token });
    const client = new Client({ name: 'stored-column', version: '1' });
    const [transport, peer] = InMemoryTransport.createLinkedPair();
    const counts = { httpList: 0, httpRead: 0, mcpList: 0, mcpRead: 0, loaded: 0, disclosed: 0, audits: 0 };
    try {
      await Promise.all([client.connect(transport), server.connect(peer)]);
      const tools = await client.listTools();
      assert.equal(tools.tools.length, 1);
      assert.equal(tools.tools[0]!.name, 'tickets.get_context');
      checkSchema(tools.tools[0]!.inputSchema, false);
      assert.doesNotMatch(JSON.stringify(tools), /x-ak|RESTRICTED|compliance_hold_code/);
      if (registered) assert.deepEqual(tools, publicTools);
      else publicTools = tools;

      for (const p of profiles) {
        const mcp = p.channels.includes('mcp');
        const who: TicketSubject = {
          tenant: p.tid, id: p.sub, roles: p.roles, scopes: p.scope.split(' '), channel: mcp ? 'mcp' : 'http',
          actor: p.act && { roles: p.act.roles, scopes: p.act.scope.split(' ') },
        };
        const ticketId = p.tid === 'tenant-beta' ? TICKETS.betaCanary
          : p.sub === 'user-agt-a2' ? TICKETS.alphaA2Other : TICKETS.alphaA1Read;
        const page = expectedPage(who, rows, 10);
        assert.ok(page.ids.includes(ticketId));
        for (const list of [true, false]) {
          const label = [registered ? 'registered' : 'unregistered', p.label, list ? 'list' : 'read'].join('/');
          const selected = (list ? page.ids : [ticketId]).map((id) => rows.find((row) => row.id === id)!);
          const expected = expectedStoredRead(who, selected, registered);
          const id = 'stored-' + crypto.randomUUID();
          ids.push(id);
          token = await mintJwt(privateKey, p, '10m', id);
          authz.loaded.length = sent.length = 0;
          let text: string;
          if (mcp) {
            const result = await client.callTool({
              name: 'tickets.get_context', arguments: list ? { limit: 10 } : { ticketId },
            });
            assert.notEqual(result.isError, true, label);
            const content = result.content as { type: string; text: string }[];
            assert.equal(content.length, 1);
            assert.equal(content[0]!.type, 'text');
            text = content[0]!.text;
          } else {
            const res = await app.request('/v1/tickets' + (list ? '?limit=10' : '/' + ticketId),
              { headers: { authorization: 'Bearer ' + token } });
            assert.equal(res.status, 200, label);
            assert.equal(res.headers.get('cache-control'), 'no-store');
            text = await res.text();
          }
          assert.deepEqual(authz.loaded, selected.map((r) => [r.id, r.compliance_hold_code]), label);
          assert.deepEqual(sent.sort(), [...expected.freeText].sort(), label);
          const data = JSON.parse(text);
          if (list) {
            assert.deepEqual(Object.keys(data).sort(), ['items', 'nextCursor']);
            assert.equal(Boolean(data.nextCursor), page.hasMore);
          }
          const items: StoredTicket[] = list ? data.items : [data];
          assert.deepEqual(items, expected.items, label);
          if (!expected.accessed.includes(field)) assert.doesNotMatch(text, /compliance_hold_code|hold-[a-f0-9]{8}-/);
          const audit = await pool.query(`
            SELECT tenant_id, principal_id, actor_id, channel, action, resource_type, resource_id,
                   policy_version, decision, reason_tag, accessed_fields, redacted_fields, dlp_applied
            FROM audit_outbox WHERE correlation_id = $1`, [id]);
          assert.equal(audit.rows.length, 1, label);
          const event = audit.rows[0];
          assert.deepEqual({ ...event, accessed_fields: event.accessed_fields.sort(), redacted_fields: event.redacted_fields.sort() }, {
            tenant_id: p.tid, principal_id: p.sub, actor_id: p.act?.sub ?? null, channel: who.channel,
            action: mcp ? (list ? 'ticket:mcp_list_context' : 'ticket:mcp_get_context') : (list ? 'ticket:list' : 'ticket:read'),
            resource_type: 'Ticket', resource_id: list ? null : ticketId, policy_version: TicketContract.version,
            decision: 'allow', reason_tag: list ? 'enforce.list.ok_' + selected.length : 'enforce.read.ok',
            accessed_fields: expected.accessed, redacted_fields: expected.redacted, dlp_applied: expected.freeText.size > 0,
          }, label);
          counts[mcp ? (list ? 'mcpList' : 'mcpRead') : (list ? 'httpList' : 'httpRead')]++;
          counts.loaded += authz.loaded.length;
          counts.disclosed += items.filter((r) => Object.hasOwn(r, field)).length;
          counts.audits++;
        }
      }
      console.log('[stored-column]', JSON.stringify({ registered, ...counts }));
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  }
  assert.deepEqual(await snapshot(pool), rows);
});
