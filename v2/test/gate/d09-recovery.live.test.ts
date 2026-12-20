import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dispatchOne } from '../../examples/v2-mvp/src/audit.delivery.js';
import { startHost, agent } from './d07-host.js';

test('D09 confirmed allow and deny survive worker restart and receiver replay', async (t) => {
  const host = await startHost({ current: () => true, async observe() {} });
  t.after(() => host.close());
  const { pool, issue, invoke, state } = host;
  const credential = await issue(agent);
  // Deliberately reuse correlation_id for two different decisions.
  const allowed = await invoke('httpPatch', credential);
  assert.equal(allowed.status, 200);
  const updated = await state();
  assert.equal(updated.version, 2);
  const denied = await invoke('httpPatch', credential, 2, undefined, { deniedField: true });
  assert.equal(denied.status, 403);
  assert.deepEqual(await state(), updated);
  const fixed = (await pool.query(
    `SELECT id::text, decision, to_jsonb(o) - 'dispatched_at' - 'id' AS event
     FROM audit_outbox o WHERE correlation_id=$1 ORDER BY o.id`, [credential.id])).rows;
  assert.deepEqual(fixed.map((row) => row.decision), ['allow', 'deny']);
  const ids: string[] = fixed.map((row) => row.id);
  const source = 'reference', generation = crypto.randomUUID();
  const receiver = await pool.connect();
  const table = 'received_' + crypto.randomUUID().replaceAll('-', '');
  const samples = [];
  try {
    // Separate committed receiver state survives sender transaction rollback and restart.
    await receiver.query('CREATE TABLE ' + table + ' (key text PRIMARY KEY, event jsonb NOT NULL)');
    const backlog = async (expected: number) => {
      const { rows: [row] } = await pool.query(
        `SELECT count(*)::int AS total, count(dispatched_at)::int AS sent,
          count(*) FILTER (WHERE dispatched_at IS NULL)::int AS pending,
          EXTRACT(EPOCH FROM (clock_timestamp()-min(created_at) FILTER (WHERE dispatched_at IS NULL)))::float8 AS age
          FROM audit_outbox WHERE id=ANY($1::bigint[])`, [ids]);
      assert.equal(row.total, 2);
      assert.equal(row.sent + row.pending, row.total);
      assert.equal(row.pending, expected);
      if (expected === 0) assert.equal(row.age, null);
      else assert.ok(Number.isFinite(row.age) && row.age >= 0);
      return { pending: row.pending, oldestSeconds: row.age };
    };
    const initial = await backlog(2);
    for (const [index, row] of fixed.entries()) {
      let attempts = 0, duplicates = 0, persisted = 0, confirmations = 0, failures = 0;
      const history = [];
      for (const mode of ['offline', 'lost', 'timeout', 'wrongKey', 'afterAck', 'resume']) {
        let late: (() => void) | undefined;
        const status = await dispatchOne(pool, ids, {
          source, generation, timeoutMs: mode === 'timeout' ? 20 : 1000,
          async receive(key, event) {
            attempts++;
            assert.equal(key, JSON.stringify([source, generation, row.id]));
            assert.deepEqual(event, row.event);
            if (mode === 'offline') throw new Error('Stopped');
            const saved = await receiver.query(
              'INSERT INTO ' + table + ' VALUES($1,$2) ON CONFLICT DO NOTHING', [key, event]);
            if (saved.rowCount === 1) persisted++;
            else {
              const replay = await receiver.query('SELECT event=$2::jsonb AS same FROM ' + table + ' WHERE key=$1',
                [key, event]);
              assert.equal(replay.rows[0].same, true);
              duplicates++;
            }
            if (mode === 'lost') throw new Error('Response lost');
            if (mode === 'timeout') return new Promise<string>((resolve) => { late = () => resolve(key); });
            if (mode === 'wrongKey') return key + '-other';
            return key;
          },
        }, () => {
          confirmations++;
          if (mode === 'afterAck') throw new Error('Worker stopped');
        });
        if (mode === 'timeout') {
          assert.ok(late);
          late();
        }
        assert.equal(status, mode === 'resume' ? 'confirmed' : 'retry');
        if (status === 'retry') failures++;
        history.push({ mode, ...await backlog(2 - index - Number(status === 'confirmed')) });
      }
      const counts = { attempts, failures, confirmations, persisted, duplicates };
      assert.deepEqual(counts, { attempts: 6, failures: 5, confirmations: 2, persisted: 1, duplicates: 4 });
      samples.push({ decision: row.decision, ...counts, history });
    }
    const { rows } = await receiver.query('SELECT key,event FROM ' + table);
    assert.equal(rows.length, fixed.length);
    for (const row of fixed) {
      const key = JSON.stringify([source, generation, row.id]);
      assert.deepEqual(rows.find((r) => r.key === key)?.event, row.event);
    }
    assert.equal(await dispatchOne(pool, ids, {
      source, generation, timeoutMs: 1000, async receive() { throw new Error('Already drained'); },
    }), 'idle');
    assert.deepEqual(await state(), updated);
    console.log('[recovery]', JSON.stringify({ initial, samples, unique: rows.length, final: await backlog(0) }));
  } finally {
    try { await receiver.query('DROP TABLE IF EXISTS ' + table); }
    finally { receiver.release(); }
  }
});
