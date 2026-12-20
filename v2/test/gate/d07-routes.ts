import assert from 'node:assert/strict';
import { agent, delegate, manager, routes, type Host, type Mode } from './d07-host.js';
import { expectedPage, type TicketRow } from './ticket-model.js';
import { TICKETS } from './ticket-identities.js';

const dlpError = JSON.stringify({ code: 'DLP_UNAVAILABLE', message: 'Data protection service is temporarily unavailable.' });

export async function verifyOutage(host: Host, mode: Mode) {
  const { pool, meter, issue, invoke, restore, state, original } = host;
  await restore();
  meter.mode = mode;
  const results = [];
  for (const route of routes) {
    const mcp = route.startsWith('mcp');
    const auth = await issue(mcp ? delegate : agent);
    const res = await invoke(route, auth);
    assert.equal(res.status, mcp ? 'mcpError' : 503, mode + '/' + route);
    // Exact error bytes exclude the entire protected payload, not just selected canaries.
    assert.equal(res.text === dlpError, true, 'Unexpected public error payload');
    assert.ok(meter.calls > 0);
    if (mode === 'invalidAnon') assert.ok(meter.analyzer > 0);
    if (mode === 'timeout') assert.ok(res.elapsed >= 290);
    const audit = await pool.query('SELECT decision FROM audit_outbox WHERE correlation_id=$1', [auth.id]);
    assert.deepEqual(audit.rows, route === 'httpPatch' ? [] : [{ decision: 'deny' }]);
    assert.deepEqual(await state(), original);
    results.push({ route, status: res.status, calls: meter.calls, protectedBytes: 0, elapsedMs: res.elapsed });
  }
  for (const route of ['httpList', 'httpRead', 'httpPatch'] as const) {
    const res = await invoke(route, await issue(manager));
    assert.equal(res.status, 200);
    assert.equal(meter.calls, 0);
    const body = JSON.parse(res.text);
    assert.ok((route === 'httpList' ? body.items[0] : body).internal_note);
  }
  await restore();
  meter.mode = 'live';
  return { mode, results, privilegedSuccess: 3, privilegedCalls: 0 };
}

function p95(times: number[]) {
  return times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1] ?? null;
}

export async function measureRoutes(host: Host) {
  const { pool, meter, invoke, issue, restore } = host;
  const { rows } = await pool.query<TicketRow>('SELECT id, tenant_id, assignee_id FROM tickets ORDER BY created_at DESC, id DESC');
  const samples = [];
  for (const route of routes) {
    await restore();
    const mcp = route.startsWith('mcp');
    const p = mcp ? delegate : agent;
    const page = expectedPage({
      id: p.sub, tenant: p.tid, channel: mcp ? 'mcp' : 'http', roles: p.roles, scopes: p.scope.split(' '),
      actor: p.act && { roles: p.act.roles, scopes: p.act.scope.split(' ') },
    }, rows, 10);
    let version = 1;
    const elapsed: number[] = [], dlp: number[] = [];
    const counts = { calls: 0, analyzer: 0, anonymizer: 0, warmup: 0, failures: 0 };
    const errors: Record<string, number> = {};
    for (let i = 0; i < 28; i++) {
      const res = await invoke(route, await issue(p), version);
      counts.calls += meter.calls;
      counts.analyzer += meter.analyzer;
      counts.anonymizer += meter.anonymizer;
      const body = JSON.parse(res.text);
      if (res.status !== 200) {
        counts.failures++;
        const category = body.code === 'DLP_UNAVAILABLE' ? 'DLP_UNAVAILABLE' : 'unexpectedError';
        errors[category] = (errors[category] ?? 0) + 1;
        continue;
      }
      assert.ok(meter.analyzer > 0 && meter.anonymizer > 0);
      const list = route.endsWith('List');
      const patch = route === 'httpPatch';
      const items = list ? body.items : [body];
      assert.deepEqual(items.map((row: TicketRow) => row.id), list ? page.ids :
        [patch ? TICKETS.alphaA1Patch : TICKETS.alphaA1Read]);
      if (list) assert.equal(Boolean(body.nextCursor), page.hasMore);
      for (const item of items) {
        assert.equal(Object.hasOwn(item, 'internal_note'), false);
        assert.match(item.customer_email, /^.\*{3}@/);
        assert.ok(item.comments.every((c: { is_internal: boolean }) => c.is_internal === false));
      }
      if (patch) {
        assert.equal(body.title, version % 2 ? 'test-a' : 'test-b');
        assert.equal(body.version, ++version);
      }
      if (i < 3) counts.warmup++;
      else {
        elapsed.push(res.elapsed);
        dlp.push(meter.last - meter.first);
      }
    }
    samples.push({ route, ...counts, errors, attempted: 25, success: elapsed.length, p95Ms: p95(elapsed), dlpP95Ms: p95(dlp) });
  }
  await restore();
  return samples;
}
