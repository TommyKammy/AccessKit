import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPair } from 'jose';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { JwtContextFactory } from '@accesskit/contract';
import { ShadowModeWrapper, type ShadowDiffSummary } from '@accesskit/enforce';
import type { DlpProvider } from '@accesskit/protect';
import { TicketContract } from '../../examples/v2-mvp/src/ticket.contract.js';
import { decodeCursor } from '../../examples/baseline-casl/src/helpers.js';
import { openDisposablePool } from '../../scripts/disposable-db.js';
import { evaluateTicketShadow, type TicketOperation } from '../../scripts/shadow-ticket.js';
import { ShadowWindow, counters, type Operation } from '../../scripts/shadow-window.js';
import { agent, delegate, limited, manager, Meter } from './d07-host.js';
import { httpReference, incumbent, shareSnapshot } from '../../examples/baseline-casl/test/d11-host.js';
import { ISSUER, AUDIENCE, TICKETS, mintJwt, type ActorProfile } from './ticket-identities.js';

const read = TICKETS.alphaA1Read;
const patch = TICKETS.alphaA1Patch;
const encoder = new TextEncoder();

test('D11 reference host: two boots, five operations, same PG snapshot and unchanged responses', async (t) => {
  const pool = await openDisposablePool(process.env.DATABASE_URL, 5);
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const verifier = new JwtContextFactory({ issuer: ISSUER, audience: AUDIENCE, keyResolver: publicKey,
    algorithms: ['EdDSA'], policyVersion: TicketContract.version, clockToleranceSec: 0 });
  const ids: string[] = [];
  const initial = (await pool.query('SELECT version,title FROM tickets WHERE id=$1', [patch])).rows[0];
  const comment = (await pool.query(
    'SELECT id FROM ticket_comments WHERE ticket_id=$1 AND NOT is_internal LIMIT 1', [read])).rows[0].id;
  const restoreComment = () => pool.query('UPDATE ticket_comments SET is_internal=false WHERE id=$1', [comment]);
  t.after(async () => {
    try {
      await restoreComment();
      await pool.query('UPDATE tickets SET version=$1,title=$2 WHERE id=$3', [initial.version, initial.title, patch]);
      await pool.query('DELETE FROM audit_outbox WHERE correlation_id=ANY($1::text[])', [ids]);
    } finally { await pool.end(); }
  });

  for (const boot of [1, 2]) {
    const server = new Server({ name: 'reference', version: '1' }, { capabilities: { tools: {} } });
    const client = new Client({ name: 'observation', version: '1' });
    const [local, peer] = InMemoryTransport.createLinkedPair();
    const shadow = new ShadowModeWrapper();
    const host = counters();
    const window = new ShadowWindow(host);
    const allowed = counters(), denied = counters();
    const meter = new Meter();
    let checked = 0, audits = 0, writes = 0, concurrent = 0, replayed = 0;
    let runHttp: (bearer: string, input: TicketOperation) => Promise<Response>;
    const app = httpReference((bearer, input) => runHttp(bearer, input));
    let runTool: (args: unknown) => Promise<Response>;
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      assert.equal(params.name, 'tickets.get_context');
      const response = await runTool(params.arguments);
      return { isError: !response.ok, content: [{ type: 'text', text: await response.text() }] };
    });
    await Promise.all([client.connect(local), server.connect(peer)]);
    const state = async () => (await pool.query(
      'SELECT id,version,title,xmin::text AS revision FROM tickets ORDER BY id')).rows;
    const count = async () => Number((await pool.query('SELECT count(*) FROM audit_outbox')).rows[0].count);
    async function exercise(op: Operation, input: TicketOperation, profile: ActorProfile, expected: 200 | 403,
      concurrentEdit = false) {
      const channel = op.startsWith('mcp') ? 'mcp' : 'http';
      const id = crypto.randomUUID();
      ids.push(id);
      const jwt = await mintJwt(privateKey, profile, '10m', id);
      const sequence = ++host[op];
      const before = await state(), prior = await count();
      const writer = await pool.connect(), reader = await pool.connect();
      const cache = new Map<string, Awaited<ReturnType<DlpProvider['anonymizeText']>>>();
      const capture: DlpProvider = {
        async anonymizeText(text, signal) {
          const value = await meter.anonymizeText(text, signal);
          cache.set(text, value);
          return value;
        },
      };
      const replay: DlpProvider = {
        async anonymizeText(text) {
          const value = cache.get(text);
          if (!value) throw new Error('Missing DLP evidence');
          replayed++;
          return value;
        },
      };
      const observer = window.begin(op, sequence);
      const summaries: ShadowDiffSummary[] = [];
      let original!: Uint8Array, status!: number;
      let expectedAudit = 0;
      let complete!: () => void;
      const observed = new Promise<void>((resolve) => { complete = resolve; });
      async function dispatch(bearer: string, received: TicketOperation) {
        assert.deepEqual(received, input);
        assert.equal(bearer, 'Bearer ' + jwt);
        await shareSnapshot(writer, reader);
        const auth = await verifier.fromBearerToken(bearer, channel);
        if (auth.ok && channel === 'mcp') assert.ok(auth.value.actor);
        const legacy = async () => {
          const response = auth.ok ? await incumbent(writer, auth.value, input, capture)
            : Response.json({ code: auth.error.code }, { status: auth.error.httpStatus });
          expectedAudit = Number(auth.ok);
          await writer.query('COMMIT');
          original = new Uint8Array(await response.clone().arrayBuffer());
          status = response.status;
          if (concurrentEdit) {
            // A new read would see a different comment set. Only the imported snapshot should match.
            const edit = await pool.query('UPDATE ticket_comments SET is_internal=true WHERE id=$1 AND NOT is_internal',
              [comment]);
            assert.equal(edit.rowCount, 1);
            concurrent++;
          }
          return response;
        };
        let response!: Promise<Response>;
        const returned = await shadow.execute({
          action: op, channel, shadowTimeoutMs: 1000,
          runLegacy: () => (response = legacy()),
          inspectLegacy: (legacy) => ({
            allowed: legacy.ok, maskKeys: ['customer_email', 'description', 'body'],
            projection: legacy.ok && input.kind !== 'patch' ? JSON.parse(new TextDecoder().decode(original)) : undefined,
          }),
          runShadowAccessKit: async (signal) => {
            await response;
            signal.throwIfAborted();
            if (!auth.ok) {
              const checked = await verifier.fromBearerToken(bearer, channel);
              if (checked.ok || checked.error.code !== 'AUTH_CHANNEL_FORBIDDEN') throw new Error('Admission mismatch');
              return { decision: 'deny' };
            }
            return evaluateTicketShadow(reader, auth.value, input, replay, signal);
          },
          onDiff: (summary) => { summaries.push(summary); observer.onDiff(summary); complete(); },
          onError: (kind) => { observer.onError(kind); complete(); },
        });
        assert.strictEqual(returned, await response);
        return returned;
      }
      try {
        let delivered: Uint8Array;
        const cursor = input.kind === 'list' && input.cursor ?
          Buffer.from(JSON.stringify({ t: input.cursor.createdAt, id: input.cursor.id })).toString('base64url') : undefined;
        if (channel === 'mcp') {
          const args = input.kind === 'list' ? { limit: input.limit, ...(cursor && { cursor }) } : { ticketId: input.id };
          runTool = async (received) => {
            assert.deepEqual(received, args);
            return dispatch('Bearer ' + jwt, input);
          };
          const result = await client.callTool({ name: 'tickets.get_context', arguments: args });
          assert.equal(result.isError, status !== 200);
          const content = result.content as { text: string }[];
          assert.equal(content.length, 1);
          delivered = encoder.encode(content[0]!.text);
        } else {
          runHttp = dispatch;
          const url = '/v1/tickets' + (input.kind === 'list'
            ? '?limit=' + input.limit + (cursor ? '&cursor=' + cursor : '') : '/' + input.id);
          const response = await app.request(url, {
            headers: { authorization: 'Bearer ' + jwt, 'content-type': 'application/json' },
            ...(input.kind === 'patch' && { method: 'PATCH', body: JSON.stringify(input.body) }),
          });
          assert.equal(response.status, status);
          delivered = new Uint8Array(await response.arrayBuffer());
        }
        assert.equal(status, expected);
        assert.deepEqual(delivered, original);
        checked++;
        await observed; // Test harness drains only after capturing the transport response.
        assert.equal(summaries.length, 1, op);
        const summary = summaries[0]!;
        assert.equal(summary.decisionMatch, true);
        assert.equal(summary.legacyAllowed, expected === 200);
        if (expected === 200) allowed[op]++;
        else denied[op]++;
        if (expected === 200 && input.kind !== 'patch') {
          assert.ok(summary.projection);
          assert.ok(Object.values(summary.projection).every((n) => n === 0));
        } else assert.equal(summary.projection, undefined);
        const updated = input.kind === 'patch' && expected === 200;
        const after = await state();
        assert.deepEqual(after.filter((r, i) => r.revision !== before[i].revision).map((r) => r.id),
          updated ? [patch] : []);
        if (updated) {
          assert.equal(after.find((r) => r.id === patch).version, before.find((r) => r.id === patch).version + 1);
          writes++;
        }
        assert.equal(await count() - prior, expectedAudit);
        const events = (await pool.query(
          'SELECT decision,channel FROM audit_outbox WHERE correlation_id=$1', [id])).rows;
        assert.deepEqual(events, expectedAudit ? [{ decision: expected === 200 ? 'allow' : 'deny', channel }] : []);
        audits += events.length;
        return JSON.parse(new TextDecoder().decode(delivered));
      } finally {
        await Promise.all([reader.query('ROLLBACK'), writer.query('ROLLBACK')]);
        reader.release();
        writer.release();
        if (concurrentEdit) await restoreComment();
      }
    }

    try {
      for (const op of ['httpList', 'mcpList'] as const) {
        const profile = op === 'httpList' ? manager : delegate;
        const first = await exercise(op, { kind: 'list', limit: 3 }, profile, 200);
        const cursor = decodeCursor(first.nextCursor);
        assert.ok(cursor);
        assert.equal(first.items.length, 3);
        const second = await exercise(op, { kind: 'list', limit: 3, cursor }, profile, 200);
        assert.equal(second.items.length, 3);
        assert.notEqual(second.items[0].id, first.items[0].id);
        const empty = await exercise(op, { kind: 'list', limit: 3 }, { ...profile, roles: [] }, 200);
        assert.deepEqual(empty, { items: [], nextCursor: null });
        await exercise(op, { kind: 'list', limit: 3 }, {
          ...profile, channels: op === 'httpList' ? ['mcp'] : ['http'],
        }, 403);
      }
      for (const op of ['httpRead', 'mcpRead'] as const) {
        const direct = op === 'httpRead';
        const detail = await exercise(op, { kind: 'read', id: read }, direct ? manager : delegate, 200, true);
        assert.equal(detail.comments.some((c: { is_internal: boolean }) => c.is_internal), direct);
        await exercise(op, { kind: 'read', id: TICKETS.alphaA2Other }, direct ? agent : limited, 403);
      }
      const version = initial.version + boot - 1;
      await exercise('httpPatch', { kind: 'patch', id: patch, body: { version, title: 'updated-' + boot } }, agent, 200);
      await exercise('httpPatch', { kind: 'patch', id: patch, body: { version: version + 1, priority: 'high' } }, agent, 403);
      const coverage = window.close(host);
      for (const row of coverage) {
        assert.ok(allowed[row.op] && denied[row.op]);
        assert.equal(row.match, host[row.op]);
      }
      assert.ok(replayed > 0 && meter.analyzer > 0);
      console.log('[d11]', JSON.stringify({ boot, coverage, allowed, denied, checked, audits, writes, concurrent,
        replayed, analyzer: meter.analyzer }));
    } finally { await Promise.all([client.close(), server.close()]); }
  }
});

test('D11 injected faults: mismatch directions, stop, restart, lost and late records', async () => {
  const shadow = new ShadowModeWrapper();
  const host = counters();
  host.httpPatch = 40;
  const window = new ShadowWindow(host);
  let observing = true;
  const errors: string[] = [];
  let legacyOnly = 0, akOnly = 0;
  const modes = ['legacyOnly', 'akOnly', 'evaluation', 'timeout', 'recording', 'pending', 'stopped', 'resumed'];
  let served = 0;
  const response = new Uint8Array([0, 127, 255]);
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  for (const mode of modes) {
    const sequence = ++host.httpPatch;
    const runLegacy = async () => { served++; return response; };
    if (mode === 'stopped') observing = false;
    if (mode === 'resumed') observing = true;
    if (!observing) {
      assert.strictEqual(await runLegacy(), response);
      continue;
    }
    const collector = window.begin('httpPatch', sequence);
    const result = await shadow.execute({
      action: 'ticket:update', channel: 'http', runLegacy, awaitShadow: mode !== 'pending',
      shadowTimeoutMs: mode === 'timeout' ? 5 : 150,
      inspectLegacy: () => ({ allowed: mode !== 'akOnly' }),
      runShadowAccessKit: async () => {
        if (mode === 'evaluation') throw new Error('unavailable');
        if (mode === 'timeout' || mode === 'pending') await delayed;
        return { decision: mode === 'legacyOnly' ? 'deny' : 'allow' };
      },
      onDiff: (diff) => {
        if (mode === 'recording') throw new Error('collector unavailable');
        if (!diff.decisionMatch) {
          if (diff.legacyAllowed) legacyOnly++;
          else akOnly++;
        }
        collector.onDiff(diff);
      },
      onError: (kind) => { errors.push(kind); collector.onError(kind); },
    });
    assert.strictEqual(result, response);
  }
  const coverage = window.close(host);
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(errors, ['evaluation', 'timeout', 'recording']);
  assert.equal(legacyOnly, 1);
  assert.equal(akOnly, 1);
  assert.equal(served, modes.length);
  const counts = coverage.find((r) => r.op === 'httpPatch');
  assert.deepEqual(counts, { op: 'httpPatch', first: 40, last: 48, total: 8, match: 1, diff: 2, error: 2,
    pending: 1, missing: 2, recordingFailures: 1 });
  console.log('[d11-faults]', JSON.stringify({ served, legacyOnly, akOnly, errors, counts }));
});
