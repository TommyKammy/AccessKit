import { execFileSync } from 'node:child_process';
import { newFixture, compose, connectFixture } from '../../v2/scripts/fixture-services.ts';
import { openDisposablePool } from '../../v2/scripts/disposable-db.ts';
import { ShadowWindow } from '../../v2/scripts/shadow-window.ts';
import { evaluateTicketShadow } from '../../v2/scripts/shadow-ticket.ts';
import { TicketContract } from '../../v2/examples/v2-mvp/src/ticket.contract.ts';
import { mintJwt, ISSUER, AUDIENCE } from '../../v2/test/gate/ticket-identities.ts';
import { withHost, check, same, decode, verifyLegacy } from './legacy.mjs';
import { id, pgRows, expectedBytes, projection, normal, otherOwner, revoked, faults, stopped } from '../../test/gate/reference.mjs';

const operations = { read: 'httpRead', list: 'httpList', patch: 'httpPatch' };
const columns = Object.keys(pgRows[0]).join(', ');
async function verifyPg(db) {
  const result = await db.query(`SELECT ${columns} FROM tickets
    WHERE tenant_id IN ('org-a','org-b') ORDER BY id`);
  same(result.rows, pgRows, 'PG preimage');
  const counts = await db.query(`SELECT
    (SELECT count(*)::int FROM ticket_comments WHERE tenant_id IN ('org-a','org-b')) AS comments,
    (SELECT count(*)::int FROM audit_outbox) AS audits`);
  same(counts.rows, [{ comments: 0, audits: 0 }], 'PG comments and outbox');
}

async function issue(host, { JwtContextFactory, keys }) {
  const issued = host.snapshot();
  check(issued.active && issued.membershipActive && issued.kind === 'human', 'active member');
  same(issued.roles, ['agent'], 'fixture role');
  const jti = crypto.randomUUID();
  const token = await mintJwt(keys.privateKey, {
    sub: issued.id, tid: issued.tenantId, roles: issued.roles,
    scope: 'tickets:read tickets:write', channels: ['http'],
  }, '10m', jti);
  const factory = new JwtContextFactory({
    issuer: ISSUER, audience: AUDIENCE, keyResolver: keys.publicKey,
    algorithms: ['EdDSA'], policyVersion: TicketContract.version,
    isCurrent(ctx, tokenId) {
      const now = host.snapshot();
      return tokenId === jti && ctx.principal.id === now.id && ctx.tenantId === now.tenantId &&
        now.active && now.membershipActive && now.accessEpoch === issued.accessEpoch;
    },
  });
  return () => factory.fromBearerToken(token, 'http');
}

function operation(c) {
  if (c.kind === 'list') return { kind: 'list', limit: c.limit };
  const input = { kind: c.kind, id: id(c.n) };
  if (c.kind === 'patch') {
    const changes = { ...c.changes };
    if ('internalNote' in changes) {
      changes.internal_note = changes.internalNote;
      delete changes.internalNote;
    }
    input.body = { version: c.version, ...changes };
  }
  return input;
}

async function observe(host, db, wrapper, window, authenticate, c, isRevoked) {
  const before = host.snapshot();
  const op = operations[c.kind];
  const hooks = window.begin(op, host.counts[op] + 1);
  let original, result, diff, error, calls = 0;
  const replay = { async anonymizeText() { calls++; throw new Error('No replay for nonempty text'); } };
  const response = await wrapper.execute({
    action: 'ticket:' + c.kind, channel: 'http', awaitShadow: true,
    async runLegacy() {
      const raw = await host.request(c);
      original = structuredClone(raw);
      return raw;
    },
    inspectLegacy(r) {
      return { allowed: r.status === 200,
        projection: r.status === 200 && c.kind !== 'patch' ? decode(r) : undefined };
    },
    async runShadowAccessKit(signal) {
      const revision = c.fault === 'revision' ? undefined : before.accessEpoch;
      same(host.snapshot().accessEpoch, revision, 'unverified authority revision');
      if (c.fault === 'evaluation') throw new Error('Injected evaluator failure');
      const auth = await authenticate();
      if (isRevoked) {
        check(!auth.ok && auth.error.reasonTag === 'jwt.not_current', 'revocation');
        result = auth;
      } else {
        check(auth.ok, 'expected current identity');
        result = await evaluateTicketShadow(db, auth.value, operation(c), replay, signal);
      }
      same(host.snapshot(), before, 'authority changed during evaluation');
      return result;
    },
    onDiff(summary) {
      if (c.fault === 'recording') throw new Error('Injected recorder failure');
      diff = summary;
      hooks.onDiff(summary);
    },
    onError(kind) { error = kind; hooks.onError(kind); },
  });
  same(response, original, 'changed HTTP status, headers or response bytes');
  same(host.snapshot(), before, 'authority changed during request');
  same(calls, 0, 'shadow DLP request');
  if (c.fault) {
    same(error, c.fault === 'revision' ? 'evaluation' : c.fault, 'fault classification');
    same(diff, undefined, 'fault counted as comparison');
  } else {
    check(!error && diff, 'unfinished comparison ' + c.kind + ' ' + error);
    same(diff.legacyAllowed, c.status === 200, 'v1 decision');
    same(diff.akAllowed, c.allow, 'v2 decision ' + c.kind);
    same(diff.decisionMatch, (c.status === 200) === c.allow, 'decision classification');
    if (c.allow && c.kind !== 'patch') {
      check(result.ok && expectedBytes(c).equals(result.value.bytes), 'sealed ' + c.kind + ' projection');
    }
    same(diff.projection, projection(c), 'projection counts ' + c.kind);
  }
  return response;
}

async function compare(pool, deps, cases) {
  return withHost(async host => {
    const authenticate = await issue(host, deps);
    if (cases === revoked) {
      const old = host.snapshot();
      host.revoke();
      check(old.accessEpoch !== host.snapshot().accessEpoch, 'expected epoch change');
      same(host.snapshot().roles, [], 'revoked roles');
    }
    const window = new ShadowWindow(host.counts);
    const wrapper = new deps.ShadowModeWrapper();
    const commits = [];
    for (const spec of cases) {
      const c = { ...spec, operationId: 'op-' + crypto.randomUUID() };
      host.verifyState();
      let response;
      const pg = await pool.connect();
      try {
        // Pin the PG preimage before starting either handler, including PATCH.
        await pg.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        await verifyPg(pg);
        response = await observe(host, pg, wrapper, window, authenticate, c, cases === revoked);
      } finally {
        try { await pg.query('ROLLBACK'); } finally { pg.release(); }
      }
      const commit = verifyLegacy(c, response);
      if (commit) commits.push(commit);
      host.verifyState(commits);
      await verifyPg(pool);
    }
    const totals = window.close(host.counts).filter(row => row.total);
    for (const [kind, op] of Object.entries(operations)) {
      const expected = cases.filter(c => c.kind === kind);
      const actual = totals.find(row => row.op === op);
      same(actual?.total ?? 0, expected.length, 'host denominator');
      if (!actual) continue;
      const errors = expected.filter(c => ['evaluation', 'revision'].includes(c.fault)).length;
      const missed = expected.filter(c => c.fault === 'recording').length;
      const diff = expected.filter(c => !c.fault && ((c.status === 200) !== c.allow || projection(c))).length;
      same(actual, { op, first: 0, last: expected.length, total: expected.length,
        match: expected.length - errors - missed - diff, diff, error: errors,
        pending: 0, missing: missed, recordingFailures: missed }, 'window totals');
    }
    if (cases === faults) {
      // No restart, no second host. Stop observing and keep the same v1 listener.
      const start = { ...host.counts };
      for (const spec of stopped) {
        const c = { ...spec, operationId: 'op-' + crypto.randomUUID() };
        host.verifyState(commits);
        const commit = verifyLegacy(c, await host.request(c));
        if (commit) commits.push(commit);
        host.verifyState(commits);
        same(host.counts[operations[c.kind]], start[operations[c.kind]] + 1, 'host continuation');
      }
      same(commits.length, 2, 'writes during fault and after stop');
      await verifyPg(pool);
    }
    if (commits.length) await host.replayAndDeliver(commits);
    return totals;
  });
}

export async function run(deps) {
  const fixture = newFixture();
  try {
    compose(fixture, 'up', '-d', '--wait', '--wait-timeout', '180');
    const env = connectFixture(fixture);
    process.env.POSTGRES_PASSWORD = env.POSTGRES_PASSWORD;
    execFileSync('bash', ['scripts/check-db-isolation.sh'], { env, stdio: 'inherit' });
    const pool = await openDisposablePool(env.DATABASE_URL, 2);
    try {
      const params = Object.keys(pgRows[0]).map((_, i) => '$' + (i + 1)).join(', ');
      for (const row of pgRows) {
        await pool.query('INSERT INTO tickets (' + columns + ') VALUES (' + params + ')', Object.values(row));
      }
      const summary = { total: 0, match: 0, diff: 0 };
      for (const [name, cases] of Object.entries({ normal, otherOwner, revoked, faults })) {
        const totals = await compare(pool, deps, cases);
        same(totals.reduce((n, r) => n + r.total, 0), cases.length, 'missing window');
        if (cases !== faults) {
          for (const row of totals) {
            summary.total += row.total;
            summary.match += row.match;
            summary.diff += row.diff;
          }
        }
        console.log(name, JSON.stringify(totals));
      }
      same(summary, { total: 19, match: 9, diff: 10 }, 'reference coverage');
      console.log('summary', JSON.stringify(summary));
      console.log('stopped', stopped.length);
    } finally { await pool.end(); }
  } finally { compose(fixture, 'down', '-v'); }
}
