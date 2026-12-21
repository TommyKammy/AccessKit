import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AbilityBuilder, createMongoAbility } from '@casl/ability';
import {
  CaslAuthzProvider,
  compileAbilitiesToPgWhere,
  type AccessKitAbility,
} from '../src/index.js';
import { makeCtx, ReservedColumnContract, SAMPLE_ROWS, TestTicketContract } from './fixtures.js';

function buildAbility(
  fn: (b: Pick<AbilityBuilder<AccessKitAbility>, 'can' | 'cannot'>) => void,
): AccessKitAbility {
  const b = new AbilityBuilder<AccessKitAbility>(createMongoAbility);
  fn({ can: b.can, cannot: b.cannot });
  return b.build();
}

describe('sql-compiler: フィールド限定 cannot・SQL 3VL NULL・Fail-closed', () => {
  it('フィールド限定の cannot は行フィルタ SQL を FALSE に潰さない', () => {
    const ability = buildAbility(({ can, cannot }) => {
      can('read', 'Ticket', ['id', 'title', 'internal_note'], { tenant_id: 'tenant-alpha' });
      cannot('read', 'Ticket', ['internal_note'], { tenant_id: 'tenant-alpha' });
    });

    const res = compileAbilitiesToPgWhere([ability], 'read', TestTicketContract, 'tenant-alpha', {
      tableAlias: 't',
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.value.sql, '("t"."tenant_id" = $1) AND (("t"."tenant_id" = $2))');
      assert.deepEqual(res.value.params, ['tenant-alpha', 'tenant-alpha']);
      assert.equal(res.value.nextParamIndex, 3);
    }
  });

  it('行全体の cannot は NOT COALESCE(..., FALSE) で SQL 3VL の NULL 抜けを防ぐ', () => {
    const ability = buildAbility(({ can, cannot }) => {
      can('read', 'Ticket', { tenant_id: 'tenant-alpha' });
      cannot('read', 'Ticket', { assignee_id: 'user-blocked' });
    });

    const res = compileAbilitiesToPgWhere([ability], 'read', TestTicketContract, 'tenant-alpha', {
      tableAlias: 't',
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(
        res.value.sql,
        '("t"."tenant_id" = $1) AND (((NOT COALESCE("t"."assignee_id" = $2, FALSE) AND "t"."tenant_id" = $3)))',
      );
      assert.deepEqual(res.value.params, ['tenant-alpha', 'user-blocked', 'tenant-alpha']);
    }
  });

  it('CASL の後勝ち優先順位を正しく保持する', () => {
    const ability = buildAbility(({ can, cannot }) => {
      can('read', 'Ticket', { tenant_id: 'tenant-alpha' });
      cannot('read', 'Ticket', { status: 'closed' });
      can('read', 'Ticket', { tenant_id: 'tenant-alpha', priority: 'urgent' });
    });

    const res = compileAbilitiesToPgWhere([ability], 'read', TestTicketContract, 'tenant-alpha');
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.match(res.value.sql, /\("tenant_id" = \$2 AND "priority" = \$3\) OR \(NOT COALESCE\("status" = \$4, FALSE\) AND "tenant_id" = \$5\)/);
    }
  });

  it('NULL 比較演算子を 3VL 安全な SQL へ変換する', () => {
    const ability = buildAbility(({ can }) => {
      can('read', 'Ticket', {
        tenant_id: 'tenant-alpha',
        assignee_id: { $ne: 'user-x' },
        internal_note: null,
        status: { $in: ['open', 'in_progress'] },
        priority: { $nin: ['low'] },
      });
    });

    const res = compileAbilitiesToPgWhere([ability], 'read', TestTicketContract, 'tenant-alpha');
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.ok(res.value.sql.includes('"assignee_id" IS DISTINCT FROM $3'));
      assert.ok(res.value.sql.includes('"internal_note" IS NULL'));
      assert.ok(res.value.sql.includes('"status" IN ($4, $5)'));
      assert.ok(res.value.sql.includes('("priority" IS NULL OR "priority" NOT IN ($6))'));
    }
  });

  it('危険演算子・未登録カラム・無条件 can・不正エイリアス・深すぎる AST は Fail-closed で拒否する', () => {
    const cases: Array<{ name: string; ability: AccessKitAbility; expectedReason: string }> = [
      {
        name: '$regex',
        ability: buildAbility(({ can }) => can('read', 'Ticket', { title: { $regex: '.*' } })),
        expectedReason: 'sql.unsupported_field_operator',
      },
      {
        name: '$where',
        ability: buildAbility(({ can }) => can('read', 'Ticket', { $where: '1=1' })),
        expectedReason: 'sql.unsupported_top_operator',
      },
      {
        name: 'unmapped column',
        ability: buildAbility(({ can }) => can('read', 'Ticket', { secret_col: '1' })),
        expectedReason: 'sql.unmapped_column',
      },
      {
        name: 'unconditional can',
        ability: buildAbility(({ can }) => can('read', 'Ticket')),
        expectedReason: 'sql.unconditional_can_forbidden',
      },
      {
        name: 'prototype key',
        ability: buildAbility(({ can }) => {
          const cond = Object.create(null) as Record<string, unknown>;
          cond['constructor'] = 'evil';
          can('read', 'Ticket', cond);
        }),
        expectedReason: 'sql.forbidden_key',
      },
      {
        name: 'depth > 4',
        ability: buildAbility(({ can }) =>
          can('read', 'Ticket', {
            $and: [{ $or: [{ $and: [{ $or: [{ $and: [{ status: 'open' }] }] }] }] }],
          }),
        ),
        expectedReason: 'sql.ast_depth_exceeded',
      },
    ];

    for (const tc of cases) {
      const res = compileAbilitiesToPgWhere([tc.ability], 'read', TestTicketContract, 'tenant-alpha');
      assert.equal(res.ok, false, tc.name);
      if (!res.ok) {
        assert.equal(res.error.code, 'AUTHZ_DENIED', tc.name);
        assert.equal(res.error.reasonTag, tc.expectedReason, tc.name);
      }
    }

    const safeAbility = buildAbility(({ can }) => can('read', 'Ticket', { tenant_id: 'tenant-alpha' }));
    const aliasRes = compileAbilitiesToPgWhere([safeAbility], 'read', TestTicketContract, 'tenant-alpha', {
      tableAlias: 't; DROP TABLE tickets--',
    });
    assert.equal(aliasRes.ok, false);
    if (!aliasRes.ok) assert.equal(aliasRes.error.reasonTag, 'sql.invalid_table_alias');
  });

  it('入力のない積集合もテナント条件を保持し、0件に限定する', () => {
    const res = compileAbilitiesToPgWhere([], 'read', TestTicketContract, 'tenant-alpha', {
      tableAlias: 't', startParamIndex: 3,
    });
    assert.ok(res.ok);
    assert.deepEqual(res.value, {
      sql: '("t"."tenant_id" = $3) AND (FALSE)', params: ['tenant-alpha'], nextParamIndex: 4,
    });
  });

  it('無条件許可は旧オプション・後続の全拒否・別の主体にかかわらずエラー', () => {
    const unconditional = buildAbility(({ can, cannot }) => {
      can('read', 'Ticket');
      cannot('read', 'Ticket');
    });
    for (const abilities of [[unconditional], [buildAbility(() => {}), unconditional]]) {
      const result = compileAbilitiesToPgWhere(abilities, 'read', TestTicketContract, 'tenant-alpha', {
        requireConditionsOnCan: false,
      });
      assert.ok(!result.ok);
      assert.equal(result.error.code, 'AUTHZ_DENIED');
      assert.equal(result.error.reasonTag, 'sql.unconditional_can_forbidden');
    }
  });

  it('型の不一致・テキスト順序・未対応の項目拒否を変換しない', () => {
    const invalid: Record<string, unknown>[] = [
      { version: '1' }, { version: { $in: [1, '2'] } }, { version: { $lt: Infinity } },
      { status: { $gt: 'open' } }, { assignee_id: { $lt: 'user' } },
    ];
    for (const condition of invalid) {
      const ability = buildAbility(({ can }) => can('read', 'Ticket', condition));
      const result = compileAbilitiesToPgWhere([ability], 'read', TestTicketContract, 'tenant-alpha');
      assert.ok(!result.ok);
      assert.equal(result.error.code, 'AUTHZ_DENIED');
    }
    const denied = buildAbility(({ can, cannot }) => {
      can('read', 'Ticket', { status: 'open' });
      cannot('read', 'Ticket', ['internal_note'], { title: { $regex: 'x' } });
    });
    const result = compileAbilitiesToPgWhere([denied], 'read', TestTicketContract, 'tenant-alpha');
    assert.ok(!result.ok);
    assert.equal(result.error.reasonTag, 'sql.unsupported_field_operator');
  });

  it('不正な論理グループを含む拒否は無視せず、CASL と SQL の両方で拒否する', () => {
    const invalid: Record<string, unknown>[] = [
      { $and: [] }, { $or: [null] },
      { $and: [{ $or: [{ $and: [{ $or: [{ $and: [{ status: 'open' }] }] }] }] }] },
    ];
    for (const condition of invalid) {
      const provider = new CaslAuthzProvider((_, { can, cannot }) => {
        can('read', 'Ticket', { status: 'open' });
        cannot('read', 'Ticket', condition);
      });
      const ctx = makeCtx();
      const ev = provider.evaluate(ctx);
      assert.ok(!provider.authorizeRead(ctx, TestTicketContract, SAMPLE_ROWS[0]!, ev).ok);
      const result = provider.compileListWhere(ctx, TestTicketContract, {}, ev);
      assert.ok(!result.ok);
      assert.equal(result.error.code, 'AUTHZ_DENIED');
    }
  });
});

it('quotes reserved tenant and predicate columns with or without an alias', () => {
  const ability = buildAbility(({ can }) => can('read', 'Ticket', { status: 'open' }));
  for (const tableAlias of [undefined, 'select']) {
    const result = compileAbilitiesToPgWhere([ability], 'read', ReservedColumnContract, 'a', { tableAlias });
    assert.ok(result.ok);
    const prefix = tableAlias ? '"select".' : '';
    assert.equal(result.value.sql, '(' + prefix + '"group" = $1) AND ((' + prefix + '"order" = $2))');
    assert.deepEqual(result.value.params, ['a', 'open']);
  }
});
