// I3-01b: connections for the PostgreSQL tests (run through pnpm run test:postgres, which passes the
// throwaway container's connection in AK_PG_*). Each test file works in its own database; roles are
// created per run with a random password that lives only in this process.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { Kysely, PostgresDialect, sql } from 'kysely';

export function env() {
  for (const k of ['AK_PG_HOST', 'AK_PG_PORT', 'AK_PG_USER', 'AK_PG_PASSWORD', 'AK_PG_DATABASE']) assert.ok(process.env[k], `${k} (run through pnpm run test:postgres)`);
  return { host: process.env.AK_PG_HOST, port: Number(process.env.AK_PG_PORT), user: process.env.AK_PG_USER, password: process.env.AK_PG_PASSWORD, database: process.env.AK_PG_DATABASE };
}

/**
 * A Kysely over a pool of `max` connections to `database` as `user` (the container's owner by
 * default). With `count` (an object with a number `n`), every statement sent to the server (BEGIN and
 * COMMIT included) adds one to `count.n`: the round trips (I3-01d). With `trace` (an async function of
 * the statement's text, its parameter values and what it returned: `{ command, fields }`, the
 * statement's command tag and column names, or undefined when it failed), every statement, once the
 * server has answered (or failed) it, awaits `trace(text, values, shape)` before its result reaches the
 * caller: the interleaving harness's pause between two statements (I3-03a, pg-interleave.mjs).
 */
export function connect({ database, user, password, max = 1, count, trace } = {}) {
  const e = env();
  const pool = new pg.Pool({ host: e.host, port: e.port, user: user ?? e.user, password: password ?? e.password, database: database ?? e.database, max });
  if (count !== undefined || trace !== undefined) {
    pool.on('connect', (client) => {
      const query = client.query.bind(client);
      client.query = (...args) => {
        if (count !== undefined) count.n++;
        const p = query(...args);
        if (trace === undefined || typeof p?.then !== 'function') return p;
        const text = typeof args[0] === 'string' ? args[0] : String(args[0]?.text ?? '');
        const values = Array.isArray(args[1]) ? args[1] : Array.isArray(args[0]?.values) ? args[0].values : [];
        return p.then(async (r) => {
          await trace(text, values, { command: r?.command, fields: (r?.fields ?? []).map((f) => f.name) });
          return r;
        }, async (err) => { await trace(text, values, undefined); throw err; });
      };
    });
  }
  return new Kysely({ dialect: new PostgresDialect({ pool }) });
}

const NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** Creates `name` (as the owner) and returns a Kysely to it as the owner. */
export async function createDatabase(name) {
  assert.match(name, NAME);
  const admin = connect();
  try {
    await sql`create database ${sql.id(name)} encoding 'UTF8' template template0`.execute(admin);
  } finally {
    await admin.destroy();
  }
  return connect({ database: name, max: 4 });
}

/**
 * Creates a login role `name` with `options` (raw role options such as 'nosuperuser nobypassrls') and
 * a random password; returns the password.
 */
export async function createRole(db, name, options = '') {
  assert.match(name, NAME);
  assert.match(options, /^[a-z ]*$/);
  const password = randomBytes(18).toString('hex');
  await sql`create role ${sql.id(name)} login password ${sql.lit(password)} ${sql.raw(options)}`.execute(db);
  return password;
}

/** The backend process of the (single) connection of `db`. */
export const backendPid = async (db) => (await sql`select pg_backend_pid() as pid`.execute(db)).rows[0].pid;

/** Resolves true once backend `pid` waits on a lock, false after `ms`. */
export async function waitsOnLock(observer, pid, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = await sql`select wait_event_type from pg_stat_activity where pid = ${pid}`.execute(observer);
    if (r.rows[0]?.wait_event_type === 'Lock') return true;
    await new Promise((res) => setTimeout(res, 20));
  }
  return false;
}

/** A promise with its resolver. */
export function gate() {
  let open;
  const p = new Promise((res) => { open = res; });
  return { p, open };
}
