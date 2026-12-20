import assert from 'node:assert/strict';
import { generateKeyPair } from 'jose';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { JwtContextFactory, type JwtVerifierConfig } from '@accesskit/contract';
import { CaslAuthzProvider } from '@accesskit/authz-casl';
import { JsonProtector, PresidioDlpProvider, type DlpProvider } from '@accesskit/protect';
import { AccessKitEnforcer, createPgTransactionRunner, PgAuditOutboxSink } from '@accesskit/enforce';
import { createFreshTicketHost, type Phase } from '../../examples/v2-mvp/src/ticket.session.js';
import { TicketContract } from '../../examples/v2-mvp/src/ticket.contract.js';
import { ticketPolicyRegistrar } from '../../examples/v2-mvp/src/ticket.policy.js';
import { createV2TicketApp } from '../../examples/v2-mvp/src/ticket.routes.js';
import { createV2TicketMcpServer } from '../../examples/v2-mvp/src/ticket.mcp.js';
import { openDisposablePool } from '../../scripts/disposable-db.js';
import { localPresidio } from '../../scripts/fixture-services.js';
import { ISSUER, AUDIENCE, MATRIX_PROFILES, TICKETS, mintJwt, type ActorProfile } from './ticket-identities.js';

export const routes = ['httpList', 'httpRead', 'httpPatch', 'mcpList', 'mcpRead'] as const;
export type Route = typeof routes[number];
export const manager = MATRIX_PROFILES[0]!;
export const delegate = MATRIX_PROFILES[1]!;
export const agent = MATRIX_PROFILES[2]!;
export const limited = MATRIX_PROFILES[3]!;
export const failures = ['unavailable', 'timeout', 'abort', 'invalidJson', 'invalidSpan', 'invalidAnon'] as const;
export type Mode = 'live' | typeof failures[number];
export type Span = { entity_type: string; start: number; end: number };

export class Meter implements DlpProvider {
  mode: Mode = 'live';
  capture = false;
  duringDlp?: () => Promise<void>;
  spans = new Map<string, Span[]>();
  calls = 0;
  analyzer = 0;
  anonymizer = 0;
  first = 0;
  last = 0;
  private readonly provider: PresidioDlpProvider;

  constructor() {
    const { analyzer, anonymizer } = localPresidio(process.env);
    this.provider = new PresidioDlpProvider({
      analyzerUrl: analyzer, anonymizerUrl: anonymizer, language: 'en', scoreThreshold: 0.4,
      fetchImpl: async (url, init) => {
        const analyzing = String(url).endsWith('/analyze');
        if (this.mode === 'unavailable') return new Response(null, { status: 503 });
        if (this.mode === 'invalidJson') return new Response('{');
        if (this.mode === 'invalidSpan') return Response.json([{ start: -1, end: 0 }]);
        if (this.mode === 'invalidAnon' && !analyzing) return Response.json({});
        if (this.mode === 'timeout') {
          return new Promise<Response>((_, reject) => {
            const signal = init!.signal!;
            if (signal.aborted) reject(signal.reason);
            else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        if (this.mode === 'abort') {
          const controller = new AbortController();
          const request = fetch(url, { ...init, signal: controller.signal });
          controller.abort();
          return request;
        }
        if (analyzing) this.analyzer++;
        else this.anonymizer++;
        const response = await fetch(url, init);
        if (analyzing && this.capture && response.ok) {
          const { text } = JSON.parse(String(init!.body));
          this.spans.set(text, await response.clone().json() as Span[]);
        }
        return response;
      },
    });
  }

  reset() {
    this.calls = this.analyzer = this.anonymizer = this.first = this.last = 0;
    this.spans.clear();
  }

  async anonymizeText(text: string, signal: AbortSignal) {
    if (this.calls === 0) this.first = performance.now();
    this.calls++;
    const pending = this.provider.anonymizeText(text, signal);
    if (this.duringDlp) await this.duringDlp();
    const result = await pending;
    this.last = performance.now();
    return result;
  }
}

export async function startHost(authority: NonNullable<JwtVerifierConfig['isCurrent']> |
  { current: Parameters<typeof createFreshTicketHost>[3]; observe(phase: Phase): Promise<void> }) {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA');
  const freshness = typeof authority === 'function' ? undefined : authority;
  const isCurrent = typeof authority === 'function' ? authority : authority.current;
  const verifier: JwtVerifierConfig = {
    issuer: ISSUER, audience: AUDIENCE, keyResolver: publicKey, algorithms: ['EdDSA'],
    policyVersion: TicketContract.version, clockToleranceSec: 0, isCurrent,
  };
  const meter = new Meter();
  const pool = await openDisposablePool(process.env.DATABASE_URL, 5);
  const enforcer = new AccessKitEnforcer(new CaslAuthzProvider(ticketPolicyRegistrar),
    new JsonProtector(meter), { auditSink: new PgAuditOutboxSink(pool), defaultDlpTimeoutMs: 300 });
  const guarded = freshness && createFreshTicketHost(pool, meter, verifier, freshness.current, freshness.observe);
  const deps = guarded ?? { pool, jwtFactory: new JwtContextFactory(verifier), enforcer,
    txRunner: createPgTransactionRunner(pool) };
  const app = createV2TicketApp(deps);
  let token = '';
  const { server } = createV2TicketMcpServer({ ...deps, resolveToken: () => token });
  const client = new Client({ name: 'd07', version: '1' });
  const [transport, peer] = InMemoryTransport.createLinkedPair();
  const ids: string[] = [];
  const patchId = TICKETS.alphaA1Patch;
  const state = async () => (await pool.query(
    'SELECT version, title, updated_at::text FROM tickets WHERE id=$1', [patchId])).rows[0];
  const original = await state();
  assert.equal(original.version, 1);
  await Promise.all([client.connect(transport), server.connect(peer)]);

  async function restore() {
    await pool.query('UPDATE tickets SET version=$1,title=$2,updated_at=$3 WHERE id=$4',
      [original.version, original.title, original.updated_at, patchId]);
    await pool.query('DELETE FROM audit_outbox WHERE correlation_id=ANY($1::text[])', [ids]);
    ids.length = 0;
  }

  async function issue(profile: ActorProfile, exp = '10m') {
    const id = 'd07-' + crypto.randomUUID();
    ids.push(id);
    return { id, jwt: await mintJwt(privateKey, profile, exp, id) };
  }

  async function invoke(route: Route, credential: Awaited<ReturnType<typeof issue>>, version = 1,
    ticketId: string = TICKETS.alphaA1Read, extra: {
      signal?: AbortSignal; cursor?: string; deniedField?: boolean;
    } = {}) {
    token = credential.jwt;
    meter.reset();
    const mcp = route.startsWith('mcp');
    const list = route.endsWith('List');
    const patch = route === 'httpPatch';
    const cursor = extra.cursor;
    const url = '/v1/tickets' + (list ? '?limit=10' + (cursor ? '&cursor=' + cursor : '') : '/' + (patch ? patchId : ticketId));
    const options = {
      signal: extra.signal,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      ...(patch && { method: 'PATCH', body: JSON.stringify(extra.deniedField ? { version, priority: 'low' } : { version, title: version % 2 ? 'test-a' : 'test-b' }) }),
    };
    const args = { name: 'tickets.get_context', arguments: list ? { limit: 10, ...(cursor && { cursor }) } : { ticketId } };
    const start = performance.now();
    if (mcp) {
      const result = await client.callTool(args);
      const end = performance.now();
      const content = result.content as { type: string; text: string }[];
      assert.equal(content.length, 1);
      assert.equal(content[0]!.type, 'text');
      const text = content[0]!.text;
      const status = result.isError ? 'mcpError' as const : 200;
      if (result.isError) assert.deepEqual(Object.keys(result).sort(), ['content', 'isError']);
      return { status, text, elapsed: end - start };
    }
    const response = await app.request(url, options);
    const bytes = await response.arrayBuffer();
    const elapsed = performance.now() - start;
    return { status: response.status, text: new TextDecoder().decode(bytes), elapsed };
  }

  async function close() {
    try { await restore(); }
    finally { await Promise.all([client.close(), server.close(), pool.end()]); }
  }
  return { replace: guarded?.replace, pool, state, original, issue, invoke, meter, restore, close };
}

export type Host = Awaited<ReturnType<typeof startHost>>;
