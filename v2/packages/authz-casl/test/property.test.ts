import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { modelAllows, type GeneratedRule } from './row-model.js';
import { openDisposablePool } from '../../../scripts/disposable-db.js';
import { AbilityBuilder, createMongoAbility, subject } from '@casl/ability';
import {
  CaslAuthzProvider,
  compileAbilitiesToPgWhere,
  type AccessKitAbility,
  type PolicyRulesRegistrar,
} from '../src/index.js';
import {
  AK_RUNS,
  AK_SEED,
  makeCtx,
  SAMPLE_ROWS,
  ReservedColumnContract,
  TestTicketContract,
} from './fixtures.js';

const fcParams = { seed: AK_SEED, numRuns: AK_RUNS };

const arbStatus = fc.constantFrom('open', 'in_progress', 'resolved', 'closed');
const arbPriority = fc.constantFrom('low', 'medium', 'high', 'urgent');
const arbAssignee = fc.constantFrom('user-agt-a1', 'user-agt-a2', 'user-other', null);

const arbAssigneeCond: fc.Arbitrary<unknown> = fc.oneof(
  arbAssignee,
  fc.record({ $eq: arbAssignee }),
  fc.record({ $ne: arbAssignee }),
  fc.record({ $in: fc.array(arbAssignee, { maxLength: 3 }) }),
  fc.record({ $nin: fc.array(arbAssignee, { maxLength: 3 }) }),
);

const arbStatusCond: fc.Arbitrary<unknown> = fc.oneof(
  arbStatus,
  fc.record({ $eq: arbStatus }),
  fc.record({ $ne: arbStatus }),
  fc.record({ $in: fc.array(arbStatus, { maxLength: 3 }) }),
  fc.record({ $nin: fc.array(arbStatus, { maxLength: 3 }) }),
);

const arbVersionCond: fc.Arbitrary<unknown> = fc.oneof(
  fc.integer({ min: 0, max: 6 }),
  fc.record({ $gt: fc.integer({ min: 0, max: 6 }) }),
  fc.record({ $gte: fc.integer({ min: 0, max: 6 }) }),
  fc.record({ $lt: fc.integer({ min: 0, max: 6 }) }),
  fc.record({ $lte: fc.integer({ min: 0, max: 6 }) }),
);

const arbLeafCondition: fc.Arbitrary<Record<string, unknown>> = fc.oneof(
  fc.record({ assignee_id: arbAssigneeCond }),
  fc.record({ status: arbStatusCond }),
  fc.record({ priority: arbPriority }),
  fc.record({ version: arbVersionCond }),
  fc.record({ assignee_id: arbAssigneeCond, status: arbStatusCond }),
);

const arbConditionAst: fc.Arbitrary<Record<string, unknown>> = fc.oneof(
  arbLeafCondition,
  fc.record({ $and: fc.array(arbLeafCondition, { minLength: 1, maxLength: 2 }) }),
  fc.record({ $or: fc.array(arbLeafCondition, { minLength: 1, maxLength: 2 }) }),
);

const arbRuleSequence: fc.Arbitrary<GeneratedRule[]> = fc.array(
  fc.record({
    kind: fc.constantFrom<'can' | 'cannot_row' | 'cannot_field'>('can', 'cannot_row', 'cannot_field'),
    condition: arbConditionAst,
  }),
  { minLength: 1, maxLength: 5 },
);

const tenant = 'tenant-alpha';
const regression: GeneratedRule[] = [
  { kind: 'can', condition: { $or: [{ assignee_id: { $nin: [] } }] } },
];

function register(rules: readonly GeneratedRule[], { can, cannot }: Parameters<PolicyRulesRegistrar>[1]) {
  for (const r of rules) {
    if (r.kind === 'can') {
      can('read', 'Ticket', { $and: [{ tenant_id: tenant }, r.condition] });
    } else if (r.kind === 'cannot_row') {
      cannot('read', 'Ticket', r.condition);
    } else {
      cannot('read', 'Ticket', ['internal_note'], r.condition);
    }
  }
}

function evaluate(principal: GeneratedRule[], effective?: GeneratedRule[]) {
  const provider = new CaslAuthzProvider((authority, builder) => {
    register(authority.delegated && effective ? effective : principal, builder);
  });
  const ctx = makeCtx(effective ? {
    actor: { id: 'bot', kind: 'ai_agent', allowedRoles: ['agent'], allowedScopes: ['tickets:read'] },
  } : {});
  const ev = provider.evaluate(ctx);
  const expected: string[] = [];
  for (const row of SAMPLE_ROWS) {
    const target = subject('Ticket', row);
    const allowed = modelAllows(principal, row) && (!effective || modelAllows(effective, row));
    const note = modelAllows(principal, row, 'internal_note')
      && (!effective || modelAllows(effective, row, 'internal_note'));
    const direct = ev.principalAbility.can('read', target);
    const delegated = ev.effectiveAbility.can('read', target);
    assert.equal(direct, modelAllows(principal, row));
    assert.equal(delegated, modelAllows(effective ?? principal, row));
    const read = provider.authorizeRead(ctx, TestTicketContract, row, ev);
    assert.equal(read.ok, allowed);
    if (read.ok) assert.equal(read.value.allowedFields.has('internal_note'), note);
    if (allowed) expected.push(row.id);
  }
  return { provider, ctx, ev, expected };
}

describe('property: fast-check ランダム検証', () => {
  it('Property 1: 任意の (principal, actor) 組み合わせで委任権限は常に principal 単体の部分集合', () => {
    const arbRoleSet = fc.subarray(['manager', 'agent', 'viewer', 'admin']);
    const arbScopeSet = fc.subarray(['tickets:read', 'tickets:write', 'pii:read_raw']);

    const registrar: PolicyRulesRegistrar = (auth, { can }) => {
      if (auth.roles.includes('manager') && auth.scopes.includes('tickets:read')) {
        can('read', 'Ticket', ['id', 'title', 'customer_email', 'internal_note'], {
          tenant_id: auth.tenantId,
        });
      }
      if (auth.roles.includes('agent') && auth.scopes.includes('tickets:read')) {
        can('read', 'Ticket', ['id', 'title', 'customer_email'], {
          tenant_id: auth.tenantId,
          assignee_id: auth.principalId,
        });
      }
      if (auth.roles.includes('viewer') && auth.scopes.includes('tickets:read')) {
        can('read', 'Ticket', ['id', 'title'], { tenant_id: auth.tenantId, status: 'open' });
      }
    };
    const provider = new CaslAuthzProvider(registrar);

    fc.assert(
      fc.property(
        arbRoleSet,
        arbScopeSet,
        arbRoleSet,
        arbScopeSet,
        fc.constantFrom<'http' | 'mcp'>('http', 'mcp'),
        (pRoles, pScopes, aRoles, aScopes, channel) => {
          const directCtx = makeCtx({ roles: pRoles, scopes: pScopes, channel });
          const delegatedCtx = makeCtx({
            roles: pRoles,
            scopes: pScopes,
            channel,
            actor: { id: 'ai-1', kind: 'ai_agent', allowedRoles: aRoles, allowedScopes: aScopes },
          });

          for (const row of SAMPLE_ROWS) {
            const directRes = provider.authorizeRead(directCtx, TestTicketContract, row);
            const delRes = provider.authorizeRead(delegatedCtx, TestTicketContract, row);

            if (delRes.ok) {
              assert.equal(directRes.ok, true);
              if (directRes.ok) {
                for (const field of delRes.value.allowedFields) {
                  assert.equal(directRes.value.allowedFields.has(field), true);
                }
                if (delRes.value.allowRawPii) {
                  assert.equal(directRes.value.allowRawPii, true);
                }
              }
            }
          }
        },
      ),
      fcParams,
    );
  });

  it('Property 2: ランダム安全サブセット AST は常にパラメータ番号整合＆テナント強制 SQL を出力する', () => {
    fc.assert(
      fc.property(arbRuleSequence, fc.integer({ min: 1, max: 10 }), (rules, startParamIndex) => {
        const ability = evaluate(rules).ev.principalAbility;
        const res = compileAbilitiesToPgWhere(
          [ability],
          'read',
          TestTicketContract,
          'tenant-alpha',
          { tableAlias: 't', startParamIndex },
        );

        assert.equal(res.ok, true);
        if (!res.ok) return;

        const { sql, params, nextParamIndex } = res.value;
        assert.equal(nextParamIndex, startParamIndex + params.length);

        assert.equal(sql.startsWith(`("t"."tenant_id" = $${startParamIndex}) AND `), true);
        assert.equal(params[0], tenant);
        assert.equal(sql.includes(tenant), false);
        assert.deepEqual(sql.match(/\$\d+/g), params.map((_, i) => '$' + (i + startParamIndex)));
      }),
      fcParams,
    );
  });

  it('Property 3: ランダム危険演算子・未登録カラムは例外を投げず必ず AUTHZ_DENIED で閉じる', () => {
    const arbBadOp = fc.constantFrom('$regex', '$where', '$elemMatch', '$exists', '$size', '$mod');
    const arbBadCol = fc.constantFrom('password_hash', 'deleted_at', 'tenant_id; --', 'unknown');

    fc.assert(
      fc.property(
        fc.oneof(
          fc.tuple(arbBadOp, fc.string()).map(([op, v]) => ({ status: { [op]: v } })),
          fc.tuple(arbBadCol, fc.string()).map(([col, v]) => ({ [col]: v })),
        ),
        (badCond) => {
          const { can, build } = new AbilityBuilder<AccessKitAbility>(createMongoAbility);
          can('read', 'Ticket', badCond);
          const ability = build();

          const res = compileAbilitiesToPgWhere([ability], 'read', TestTicketContract, 'tenant-alpha');
          assert.equal(res.ok, false);
          if (!res.ok) assert.equal(res.error.code, 'AUTHZ_DENIED');
        },
      ),
      fcParams,
    );
  });

  it('D04: seed 20261220 path 0:0:0 の論理条件は標準 CASL へ暗黙に適用しない', () => {
    const builder = new AbilityBuilder<AccessKitAbility>(createMongoAbility);
    register(regression, builder);
    const raw = builder.build();
    assert.deepEqual(SAMPLE_ROWS.filter((row) => raw.can('read', subject('Ticket', row))), []);
    const result = compileAbilitiesToPgWhere([raw], 'read', TestTicketContract, tenant);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.reasonTag, 'sql.unsupported_logical_matcher');
    assert.deepEqual(evaluate(regression).expected, ['t-1', 't-2', 't-3']);
  });

  it(
    'Property 4: 独立モデル・CASL・実 PostgreSQL の行集合一致（本人・委任）',
    { skip: !process.env.DATABASE_URL ? 'Set DATABASE_URL to run live PostgreSQL 3VL equivalence tests' : false },
    async () => {
      const pool = await openDisposablePool(process.env.DATABASE_URL, 4);
      const rowsJson = JSON.stringify(SAMPLE_ROWS);
      let queries = 0;
      async function check(principal: GeneratedRule[], effective?: GeneratedRule[]) {
        const { provider, ctx, ev, expected } = evaluate(principal, effective);
        const compiled = provider.compileListWhere(ctx, TestTicketContract, {
          tableAlias: 't', startParamIndex: 2,
        }, ev);
        assert.ok(compiled.ok);
        const pgRes = await pool.query<{ id: string }>(
          `SELECT t.id
           FROM jsonb_to_recordset($1::jsonb) AS t(
             id text, tenant_id text, assignee_id text, status text,
             priority text, title text, customer_email text, internal_note text, version integer
           )
           WHERE ${compiled.value.sql}
           ORDER BY t.id ASC`,
          [rowsJson, ...compiled.value.params],
        );
        queries++;
        assert.deepEqual(pgRes.rows.map((r) => r.id), expected);
        return expected;
      }

      try {
        // Execute both identifier forms separately from the fixed differential matrix.
        const reserved = new CaslAuthzProvider((_, { can }) => can('read', 'Ticket', { status: 'open' }));
        for (const tableAlias of [undefined, 'select']) {
          const sql = reserved.compileListWhere(makeCtx(), ReservedColumnContract, { tableAlias });
          assert.ok(sql.ok);
          const selected = await pool.query(
            `SELECT id FROM (VALUES (1,'tenant-alpha','open'), (2,'tenant-beta','open'), (3,'tenant-alpha','closed'))
             AS "select"(id, "group", "order") WHERE ${sql.value.sql}`, [...sql.value.params]);
          assert.deepEqual(selected.rows, [{ id: 1 }]);
        }
        assert.deepEqual(await check(regression), ['t-1', 't-2', 't-3']);
        const open: GeneratedRule = { kind: 'can', condition: { status: 'open' } };
        const blocked: GeneratedRule = { kind: 'cannot_row', condition: { assignee_id: 'user-agt-a1' } };
        const note: GeneratedRule = { kind: 'cannot_field', condition: { assignee_id: null } };
        assert.deepEqual(await check([open, blocked, note]), ['t-2']);
        assert.deepEqual(await check([blocked, open]), ['t-1', 't-2']);
        assert.deepEqual(await check([open], [open, blocked, note]), ['t-2']);
        assert.deepEqual(await check([open, blocked], regression), ['t-2']);
        assert.deepEqual(await check([open], []), []);
        const cases: [Record<string, unknown>, string[]][] = [
          [{ assignee_id: null }, ['t-2']],
          [{ assignee_id: { $eq: null } }, ['t-2']],
          [{ assignee_id: { $ne: null } }, ['t-1', 't-3']],
          [{ assignee_id: { $ne: 'user-agt-a1' } }, ['t-2', 't-3']],
          [{ assignee_id: { $in: [] } }, []],
          [{ assignee_id: { $in: [null, 'user-agt-a1'] } }, ['t-1', 't-2']],
          [{ assignee_id: { $nin: [null] } }, ['t-1', 't-3']],
          [{ assignee_id: { $nin: [null, 'user-agt-a1'] } }, ['t-3']],
          [{ assignee_id: { $nin: ['user-agt-a2'] } }, ['t-1', 't-2']],
          [{ version: { $gt: 1, $lte: 2 } }, ['t-2']],
          [{ $or: [{ $and: [{ $or: [{ status: 'closed' }, { assignee_id: null }] }] }] }, ['t-2', 't-3']],
        ];
        for (const [condition, ids] of cases) {
          assert.deepEqual(await check([{ kind: 'can', condition }]), ids);
        }
        const fixed = queries;
        const numRuns = Math.min(AK_RUNS, 150);
        const params = { seed: AK_SEED, numRuns };
        // Keep the original single-ability generator and seed intact.
        await fc.assert(fc.asyncProperty(arbRuleSequence, async (rules) => {
          await check(rules);
        }), params);
        await fc.assert(fc.asyncProperty(arbRuleSequence, arbRuleSequence, async (principal, effective) => {
          await check(principal, effective);
        }), params);
        assert.equal(queries, fixed + 2 * numRuns);
        console.log(`[rows] seed=${AK_SEED} fixed=${fixed} direct=${numRuns} delegated=${numRuns} PG=${queries}`);
      } finally {
        await pool.end();
      }
    },
  );
});
