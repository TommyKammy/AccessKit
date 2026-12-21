import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agent, delegate, manager, routes, startHost, type Route } from './d07-host.js';
import { TICKETS } from './ticket-identities.js';
import type { Phase } from '../../examples/v2-mvp/src/ticket.session.js';

test('D09 current authority, original snapshot and final handoff on five routes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  type Point = Phase | 'dlp';
  let visit: (phase: Point) => Promise<void> = async () => {};
  const active = () => true;
  const host = await startHost({ current: active, observe: (phase) => visit(phase) });
  const { pool, meter, issue, invoke, state, original, restore, replace } = host;
  t.after(() => host.close());
  assert.ok(replace);
  meter.duringDlp = () => visit('dlp');
  const read = TICKETS.alphaA1Read, patch = TICKETS.alphaA1Patch;
  const audits = async (id: string) => (await pool.query(
    'SELECT decision FROM audit_outbox WHERE correlation_id=$1', [id])).rows;
  const cursor = new Map<Route, string>();
  for (const route of routes) {
    const auth = await issue(route.startsWith('mcp') ? delegate : agent);
    const res = await invoke(route, auth);
    assert.equal(res.status, 200);
    assert.ok(meter.analyzer > 0 && meter.anonymizer > 0);
    assert.deepEqual(await audits(auth.id), [{ decision: 'allow' }]);
    if (route.endsWith('List')) {
      const next = JSON.parse(res.text).nextCursor;
      assert.ok(next);
      cursor.set(route, next);
      await replace(() => false);
      const refused = await invoke(route, auth, 1, read, { cursor: next });
      assert.equal(JSON.parse(refused.text).code, 'AUTHZ_DENIED');
      assert.equal(meter.calls, 0);
      await replace(active);
      assert.equal((await invoke(route, auth, 1, read, { cursor: next })).status, 200);
    }
    await restore();
  }
  const cases = [];
  for (const route of routes) {
    const mcp = route.startsWith('mcp'), write = route === 'httpPatch';
    const changes = [
      ['parent', 'principal'], ['dlp', 'expire'], ['staged', 'policy'], ['checked', 'token'],
      ['checked', 'offline'], ['committed', 'principal'], ['committed', 'expire'],
      ['staged', 'deadline'],
      ...(mcp ? [['dlp', 'actor'], ['checked', 'delegation']] as const : [['checked', 'abort']] as const),
    ] as const;
    for (const [point, event] of changes) {
      const auth = await issue(mcp ? delegate : agent, event === 'expire' ? '1s' : '10m');
      const abort = new AbortController();
      let changed = false;
      let changeTime = 0;
      const order: Point[] = [];
      visit = async (phase) => {
        if (phase !== 'dlp' || !order.includes(phase)) order.push(phase);
        if (changed || phase !== point) return;
        changed = true;
        if (phase === 'checked' || phase === 'staged') {
          assert.deepEqual(await audits(auth.id), []);
          assert.deepEqual(await state(), original);
        }
        if (event === 'expire') t.mock.timers.tick(1000);
        if (event === 'deadline') t.mock.timers.tick(5000);
        changeTime = Date.now();
        if (event === 'abort') abort.abort();
        if (event === 'offline') await replace(() => { throw new Error('offline'); });
        if (event === 'principal') await replace((ctx) => ctx.principal.id !== (mcp ? delegate : agent).sub);
        if (event === 'actor') await replace((ctx) => ctx.actor?.id !== delegate.act!.sub);
        if (event === 'delegation') await replace((ctx) => !ctx.actor);
        if (event === 'token') await replace((ctx, id) => id !== auth.id || ctx.tenantId !== agent.tid);
        if (event === 'policy') await replace((ctx) => ctx.policyVersion === 'next');
      };
      const res = await invoke(route, auth, 1, read, { signal: abort.signal, cursor: cursor.get(route) });
      assert.ok(changed, route + ' ' + event);
      const unavailable = ['offline', 'deadline', 'abort'].includes(event);
      const expired = event === 'expire';
      assert.equal(res.status, mcp ? 'mcpError' : unavailable ? 503 : expired ? 401 : 403);
      assert.deepEqual(JSON.parse(res.text), unavailable
        ? { code: 'AUTH_UNAVAILABLE', message: 'Authorization service is unavailable.' }
        : expired ? { code: 'AUTH_EXPIRED_TOKEN', message: 'Token has expired.' }
          : { code: 'AUTHZ_DENIED', message: 'Access denied.' });
      const committed = point === 'committed';
      assert.equal(order.includes('committed'), committed);
      assert.deepEqual(await audits(auth.id), committed ? [{ decision: 'allow' }] : []);
      const updated = committed && write;
      if (updated) {
        const row = await state();
        assert.equal(row.version, 2);
        assert.equal(row.title, 'test-a');
      } else assert.deepEqual(await state(), original);
      assert.equal(Date.now(), changeTime);
      cases.push({ route, point, event, order, updated, committed, status: res.status, delayMs: Date.now() - changeTime });
      visit = async () => {};
      await replace(active);
      if (event === 'offline') {
        assert.equal((await invoke(route, auth)).status, 200);
        assert.deepEqual(await audits(auth.id), [{ decision: 'allow' }]);
      }
      await restore();
    }
  }

  // Privileged requests still require freshness checks despite bypassing DLP.
  const offsets = [];
  for (const offset of [-1, 0, 1]) {
    const auth = await issue(manager, '2s');
    let locked = false;
    visit = async (phase) => {
      if (phase !== 'checked') return;
      const other = await pool.connect();
      try {
        await other.query('BEGIN');
        await assert.rejects(other.query('LOCK TABLE ticket_comments IN ROW EXCLUSIVE MODE NOWAIT'),
          { code: '55P03' });
        locked = true;
      } finally {
        await other.query('ROLLBACK');
        other.release();
      }
      t.mock.timers.tick((2 + offset) * 1000);
    };
    const res = await invoke('httpPatch', auth);
    assert.ok(locked);
    assert.equal(meter.calls, 0);
    assert.equal(res.status, offset < 0 ? 200 : 401);
    assert.deepEqual(await audits(auth.id), offset < 0 ? [{ decision: 'allow' }] : []);
    assert.equal((await state()).version, offset < 0 ? 2 : 1);
    offsets.push({ offset, status: res.status });
    await restore();
  }

  const data = [];
  for (const [route, mutation, point] of [
    ['httpRead', 'reassign', 'loaded'], ['httpList', 'order', 'staged'],
    ['mcpRead', 'internal', 'dlp'], ['mcpList', 'delete', 'staged'],
    ['httpRead', 'body', 'staged'], ['httpPatch', 'internal', 'staged'],
    ['httpPatch', 'body', 'committed'], ['httpList', 'insert', 'parent'],
  ] as const) {
    const write = route === 'httpPatch', id = write ? patch : read;
    const auth = await issue(route.startsWith('mcp') ? delegate : agent);
    const { rows: [before] } = await pool.query(
      'SELECT created_at::text,assignee_id,version FROM tickets WHERE id=$1', [id]);
    const { rows: [comment] } = await pool.query(
      'SELECT to_jsonb(c) AS row FROM ticket_comments c WHERE ticket_id=$1 AND NOT is_internal LIMIT 1', [id]);
    const added = crypto.randomUUID();
    let changed = false;
    visit = async (phase) => {
      if (changed || phase !== point) return;
      changed = true;
      const change = {
        reassign: ["UPDATE tickets SET assignee_id='user-agt-a2' WHERE id=$1", id],
        order: ["UPDATE tickets SET created_at=created_at-interval '1 year' WHERE id=$1", id],
        internal: ['UPDATE ticket_comments SET is_internal=true WHERE id=$1', comment.row.id],
        delete: ['DELETE FROM ticket_comments WHERE id=$1', comment.row.id],
        body: ["UPDATE ticket_comments SET body='edited' WHERE id=$1", comment.row.id],
        insert: [`INSERT INTO ticket_comments(id,tenant_id,ticket_id,author_id,body)
          SELECT $1,tenant_id,id,assignee_id,'added' FROM tickets WHERE id=$2`, added, id],
      }[mutation];
      const [sql, ...params] = change;
      assert.equal((await pool.query(sql!, params)).rowCount, 1);
    };
    try {
      const res = await invoke(route, auth);
      assert.ok(changed);
      assert.equal(res.status, route.startsWith('mcp') ? 'mcpError' : 403);
      assert.deepEqual(JSON.parse(res.text), { code: 'AUTHZ_DENIED', message: 'Access denied.' });
      const committed = point === 'committed';
      assert.deepEqual(await audits(auth.id), committed ? [{ decision: 'allow' }] : []);
      assert.equal((await pool.query('SELECT version FROM tickets WHERE id=$1', [id])).rows[0].version,
        before.version + Number(committed));
      if (!committed) assert.deepEqual(await state(), original);
      data.push({ route, mutation, point, committed });
    } finally {
      visit = async () => {};
      await pool.query('UPDATE tickets SET created_at=$1,assignee_id=$2 WHERE id=$3',
        [before.created_at, before.assignee_id, id]);
      await pool.query('DELETE FROM ticket_comments WHERE id=$1', [added]);
      await pool.query(`INSERT INTO ticket_comments SELECT * FROM jsonb_populate_record(NULL::ticket_comments,$1)
        ON CONFLICT(id) DO UPDATE SET body=excluded.body,is_internal=excluded.is_internal`, [comment.row]);
      await restore();
    }
  }
  for (const route of routes) {
    console.log('[freshness]', JSON.stringify({ route, cases: cases.filter((c) => c.route === route) }));
  }
  console.log('[snapshots]', JSON.stringify({ normal: routes.length, nextPages: cursor.size, offsets, data }));
});
