// I3-03a: the interleaving harness (test side, not product code; INV-11, 03 §4, ADR-016). PR #42 and
// #43 were mostly reviewed for one kind of hole: another transaction commits a change between a
// path's decision and its confirmation, and the path answers (or commits) on the old decision. The
// tests chose by hand where to interrupt a path. This harness interrupts it after every statement.
//
// For one path (a function of a Kysely, run as the application role) and one change (a function of
// the owner's Kysely: a ticket changed, a principal revoked, the tenant's policy epoch moved), each
// case runs in its own copy of a template database (CREATE DATABASE ... TEMPLATE):
//
//   old       the path alone;
//   new       the change committed, then the path;
//   after i   the path, paused after its i-th statement (pg-support.mjs connect `trace`) while the
//             change runs on another connection, for every statement but the last (COMMIT).
//
// A paused change either commits (`committed`), or waits on a lock the path holds (`blocked`, seen in
// pg_stat_activity), and the path then goes on and the change commits after it (or fails: `failed`).
// A path may prepare outside the trace first (`prepare`, before the change: a write's decision, a
// list's first page), as a host decides before its transaction.
//
// Each case's answer is a refusal (`refusal`: nothing disclosed or changed), the old answer, the new
// answer, or something else (always a violation). By the path's kind:
//
//   write  the path carries a decision made before it (`prepare`), so after any change it must refuse:
//          the new answer is a refusal, and so is every case where the change committed before the
//          path's COMMIT (a write never commits on a decision a committed change made old: INV-11);
//          blocked (the change waited for the path's locks): the old answer or a refusal.
//   read   the change committed and a later statement of the path read the changed data (the change's
//          `reads`: its table, and for a row the statements that can see that row and return more than
//          its ID): a refusal or the new answer (a path never answers older than
//          what it read); otherwise any of the three (the change came after the path's last read of
//          that data: the answer holds at that read).
//
// The read rule alone would pass a path that never reads the data again after its decision (no
// confirmation at all). So for every read path and change, at least one case must have committed the
// change after the path's first read of that data and still be answered by a refusal or the new
// answer: the confirmation caught it. A statement that selects only IDs (the per-row list's candidate
// page) is not a read of the row's data: the row is decided on the statement that loads it, and the
// change must be caught after that one (PR #49 review) (`confirms: false` for a path that has none by design, such as
// the host's own path in shadow). A write must have at least one `blocked` case: its locks order it.
//
// `check(c)` adds a path's own invariant on every case (for shadow: no plan mismatch is recorded).
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { sql } from 'kysely';
import { backendPid, connect } from './pg-support.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const head = (s) => s.replace(/\s+/g, ' ').trim().slice(0, 90);

/**
 * A change's `reads` for one row of `table`: a statement that names the table, can see the row, and
 * reads more of it than its ID. A statement that looks rows up by their ID (`id = $n`,
 * `id = any(... $n ...)`) sees only those IDs (the per-row list reads each row in its own statement);
 * any other (a page, a range) may see it. A SELECT whose only column is `id` (`shape.fields`) reads no
 * data a decision is made on (a candidate page); a write, or a statement that failed (no shape), counts.
 */
export function readsRow(table, id) {
  const named = new RegExp(`\\b${table}\\b`);
  return (text, values = [], shape = undefined) => {
    if (!named.test(text)) return false;
    if (shape?.command === 'SELECT' && !shape.fields.some((f) => f !== 'id')) return false;
    const lookups = [...text.matchAll(/(?<![\w.])"?id"?\s*=\s*(?:any\s*\(\s*(?:cast\s*\(\s*)?)?\$(\d+)/gi)];
    if (lookups.length === 0) return true;
    return lookups.some((m) => {
      const v = values[Number(m[1]) - 1];
      return Array.isArray(v) ? v.includes(id) : v === id;
    });
  };
}
/** A change's `reads` for a whole table (any statement that names it). */
export const readsTable = (table) => {
  const named = new RegExp(`\\b${table}\\b`);
  return (text) => named.test(text);
};
const NAME = /^[a-z_][a-z0-9_]{0,40}$/;

/**
 * Runs every interleaving of `path` with `change` and asserts the rules above. Returns the cases.
 *
 * @param {object} o
 * @param {string} o.template a database no connection is open to (the cases copy it)
 * @param {{ user: string, password: string }} o.app the application role
 * @param {{ name: string, kind: 'read' | 'write', prepare?: (db: object, owner: object) => Promise<object>,
 *   run: (db: object, ctx: object) => Promise<object>, refusal: (result: object) => boolean, answer: (result: object) => unknown,
 *   confirms?: boolean, answers?: boolean, check?: (c: object) => void }} o.path
 *   `answer` the result without what differs between equal answers (a cursor handle, a timestamp);
 *   `answers: false` checks only `check` (a path whose answer is not AccessKit's, such as shadow)
 * @param {{ name: string, reads: (text: string, values: unknown[], shape?: { command: string, fields: string[] }) => boolean, apply: (owner: object) => Promise<void> }} o.change
 *   `reads` whether a statement reads (or locks, or writes) the data the change writes (readsRow, readsTable)
 */
export async function explore({ template, app, path, change }) {
  assert.match(template, NAME);
  let n = 0;
  const label = `${path.name} × ${change.name}`;

  async function runCase(at) {
    const name = `${template}_${n++}`;
    const admin = connect();
    await sql`create database ${sql.id(name)} template ${sql.id(template)}`.execute(admin);
    const owner = connect({ database: name });
    const observer = connect({ database: name });
    const statements = [];
    let tracing = false;
    let event;
    let pending;
    let pid;
    const pause = async (i) => {
      const p = change.apply(owner).then(() => ({ state: 'committed' }), (e) => ({ state: 'failed', code: e?.code ?? String(e?.message) }));
      pending = p;
      const end = Date.now() + 10000;
      for (;;) {
        const settled = await Promise.race([p, sleep(5).then(() => undefined)]);
        if (settled !== undefined) return { ...settled, at: i };
        const w = await sql`select wait_event_type from pg_stat_activity where pid = ${pid}`.execute(observer);
        if (w.rows[0]?.wait_event_type === 'Lock') return { state: 'blocked', at: i };
        if (Date.now() > end) throw new Error(`${label}: the change after statement ${i} neither committed nor waited on a lock`);
      }
    };
    const db = connect({
      database: name, user: app.user, password: app.password,
      trace: async (text, values, shape) => {
        if (!tracing) return;
        statements.push({ text, values, shape });
        if (at === statements.length - 1) event = await pause(at);
      },
    });
    try {
      pid = await backendPid(owner);
      const ctx = path.prepare === undefined ? {} : await path.prepare(db, owner);
      if (at === 'before') await change.apply(owner);
      tracing = true;
      let result;
      try {
        result = await path.run(db, ctx);
      } catch (e) {
        result = { thrown: e?.code ?? String(e?.message) };
      }
      tracing = false;
      await new Promise((r) => setImmediate(r)); // records a path delivers after its COMMIT
      if (event?.state === 'blocked') event.after = (await pending).state;
      return { at, statements, result, event, ctx };
    } finally {
      tracing = false;
      await pending?.catch(() => {});
      for (const k of [db, owner, observer]) await k.destroy();
      // A pool's end resolves before its backends have gone; dropping the database under them would
      // terminate a connection still closing (an error on a client no pool listens to any more).
      for (let w = 0; w < 500; w++) {
        const r = await sql`select count(*)::int as n from pg_stat_activity where datname = ${name}`.execute(admin);
        if (r.rows[0].n === 0) break;
        await sleep(10);
      }
      await sql`drop database ${sql.id(name)}`.execute(admin);
      await admin.destroy();
    }
  }

  const old = await runCase(undefined);
  const fresh = await runCase('before');
  const answers = path.answers !== false;
  const verdictOf = (result) => {
    if (path.refusal(result)) return 'refusal';
    if (!answers) return 'answer';
    const a = path.answer(result);
    if (isDeepStrictEqual(a, path.answer(old.result))) return 'old';
    if (isDeepStrictEqual(a, path.answer(fresh.result))) return 'new';
    return 'other';
  };
  if (answers) {
    assert.equal(verdictOf(old.result), 'old', `${label}: the path alone answers (not a refusal): ${JSON.stringify(old.result)}`);
    assert.ok(!isDeepStrictEqual(path.answer(old.result), path.answer(fresh.result)), `${label}: the change changes the answer`);
    if (path.kind === 'write') assert.equal(verdictOf(fresh.result), 'refusal', `${label}: a write decided before the change refuses after it: ${JSON.stringify(fresh.result)}`);
  }
  const cases = [];
  for (let i = 0; i < old.statements.length - 1; i++) {
    const c = await runCase(i);
    assert.ok(c.event !== undefined, `${label}: paused after statement ${i}`);
    c.verdict = verdictOf(c.result);
    const first = c.statements.findIndex((s) => change.reads(s.text, s.values, s.shape));
    c.afterFirstRead = first !== -1 && i >= first;
    c.seen = c.event.state === 'committed' && c.statements.slice(i + 1).some((s) => change.reads(s.text, s.values, s.shape));
    const where = `${label}: after statement ${i} (${head(c.statements[i].text)}), the change ${c.event.state}${c.event.after ? ` then ${c.event.after}` : ''}`;
    assert.notEqual(c.verdict, 'other', `${where}: an answer neither old nor new: ${JSON.stringify(c.result)}`);
    if (c.event.state === 'failed') assert.ok(['refusal', 'old', 'answer'].includes(c.verdict), `${where}: the change failed (${c.event.code}), yet ${c.verdict}`);
    if (answers && path.kind === 'write') {
      if (c.event.state === 'committed') assert.equal(c.verdict, 'refusal', `${where}: committed before the write's COMMIT, yet ${c.verdict}: ${JSON.stringify(c.result)}`);
      else assert.ok(c.verdict === 'refusal' || c.verdict === 'old', `${where}: ${c.verdict}`);
    } else if (answers && c.event.state === 'committed' && c.seen) {
      assert.ok(c.verdict === 'refusal' || c.verdict === 'new', `${where}: read by the path after it committed, yet the old answer: ${JSON.stringify(c.result)}`);
    }
    path.check?.(c);
    cases.push(c);
  }
  if (answers && path.confirms !== false) {
    const caught = cases.filter((c) => c.afterFirstRead && (c.event.state === 'blocked' || (c.event.state === 'committed' && c.verdict !== 'old')));
    assert.ok(caught.length > 0, `${label}: no case where the change came after the path's first read of it and was caught (no confirmation, no lock)`);
    if (path.kind === 'write') assert.ok(cases.some((c) => c.event.state === 'blocked'), `${label}: a write whose locks order no change`);
  }
  return { old, new: fresh, cases };
}

/** A one-line summary of the cases: how the change went and how the path answered, by count. */
export function tally({ cases }) {
  const t = {};
  for (const c of cases) {
    const k = `${c.event.state}${c.event.after ? `>${c.event.after}` : ''}:${c.verdict}`;
    t[k] = (t[k] ?? 0) + 1;
  }
  return t;
}
