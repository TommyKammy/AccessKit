// I3-03a: the interleaving harness's reading of statements, without a database (part of `pnpm test`).
// The harness itself runs on PostgreSQL in interleave.pg.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readsRow, readsTable } from './pg-interleave.mjs';

test('readsRow: a statement sees a row unless it looks up other IDs', () => {
  const t001 = readsRow('tickets', 't-001');
  // The per-row list's lookups (one ID each) and the batched confirmation (an array of IDs).
  assert.equal(t001('select "tenant_id", "id" from tickets where tenant_id = $1 and id = $2', ['org-a', 't-001']), true);
  assert.equal(t001('select "tenant_id", "id" from tickets where tenant_id = $1 and id = $2', ['org-a', 't-002']), false);
  assert.equal(t001('select * from tickets where tenant_id = $1 and id = any(cast($2 as text[]))', ['org-a', ['t-002', 't-001']]), true);
  assert.equal(t001('select * from tickets where tenant_id = $1 and id = any(cast($2 as text[]))', ['org-a', ['t-002']]), false);
  // A page or a range may see any row; a quoted identifier is the same column.
  assert.equal(t001('select "id" from "tickets" where "tenant_id" = $1 and "id" > $2 order by "id" limit $3', ['org-a', 't-000', 3]), true);
  assert.equal(t001('select "id" from "tickets" where "tenant_id" = $1 and "id" = $2', ['org-a', 't-001']), true);
  // Other columns ending in id, another table, a qualified column compared with no parameter.
  assert.equal(t001('select 1 from ticket_assignees where tenant_id = $1 and ticket_id = $2', ['org-a', 't-002']), false);
  assert.equal(t001('select * from tickets where owner_id = $1', ['t-002']), true);
  assert.equal(t001('select * from tickets where exists (select 1 from a where a.ticket_id = tickets.id)', []), true);
  // What a statement returned: a candidate page of IDs only reads no row's data; a version, a row or a
  // write does; a statement that failed (no shape) counts.
  const page = 'select "id" from "tickets" where "tenant_id" = $1 order by "id" limit $2';
  assert.equal(t001(page, ['org-a', 3], { command: 'SELECT', fields: ['id'] }), false);
  assert.equal(t001(page, ['org-a', 3], { command: 'SELECT', fields: ['id', 'version'] }), true);
  assert.equal(t001('select version from tickets where tenant_id = $1 and id = $2', ['org-a', 't-001'], { command: 'SELECT', fields: ['version'] }), true);
  assert.equal(t001('update tickets set title = $1 where tenant_id = $2 and id = $3', ['x', 'org-a', 't-001'], { command: 'UPDATE', fields: [] }), true);
  assert.equal(t001(page, ['org-a', 3], undefined), true);
});

test('readsTable: any statement that names the table', () => {
  const tenants = readsTable('tenants');
  assert.equal(tenants('select p.epoch from principals p, tenants t where t.tenant_id = $1 for share of p, t'), true);
  assert.equal(tenants('select * from tickets where tenant_id = $1'), false);
});
