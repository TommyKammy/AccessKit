import { test } from 'node:test';
import assert from 'node:assert/strict';
import { admission, expectedPage, expectedStoredRead, expectTicket, type TicketSubject } from '../gate/ticket-model.js';

const own = { id: 'one', tenant_id: 'a', assignee_id: 'agent' };
const other = { ...own, id: 'two', assignee_id: null };
const outside = { ...own, id: 'three', tenant_id: 'b' };
const agent: TicketSubject = {
  tenant: 'a', id: 'agent', roles: ['agent'], scopes: ['tickets:read', 'tickets:write'], channel: 'http',
};
const manager: TicketSubject = { ...agent, roles: ['manager'], scopes: [...agent.scopes, 'pii:read_raw'] };
const delegated: TicketSubject = { ...manager, channel: 'mcp', actor: { roles: ['manager'], scopes: ['tickets:read'] } };

test('reference table: direct and delegated reads, tenant, assignment, scope, projection', () => {
  for (const [subject, statuses, raw] of [
    [manager, [200, 200, 404], true],
    [agent, [200, 403, 404], false],
    [delegated, [200, 200, 404], false],
    [{ ...delegated, actor: undefined }, [403, 403, 403], false],
    [{ ...agent, actor: { roles: ['manager'], scopes: ['tickets:read'] } }, [403, 403, 404], false],
    [{ ...manager, actor: { roles: ['manager'], scopes: [] } }, [403, 403, 404], false],
    [{ ...manager, roles: [] }, [403, 403, 404], false],
  ] as const) {
    assert.deepEqual([own, other, outside].map((row) => expectTicket(subject, row).detailStatus), statuses);
    assert.equal(expectTicket(subject, own).raw, raw);
  }
  assert.deepEqual(expectedPage(agent, [outside, other, own], 20), { ids: ['one'], hasMore: false });
  assert.deepEqual(expectedPage(manager, [outside, other, own], 1), { ids: ['two'], hasMore: true });
  assert.equal(expectedPage(delegated, Array(12).fill(own), 50).ids.length, 10);
});

test('reference table: atomic field checks and version conflict', () => {
  const ticket = expectTicket(agent, own);
  assert.equal(ticket.patchStatus(['title']), 200);
  assert.equal(ticket.patchStatus(['status', 'priority']), 403);
  assert.equal(ticket.patchStatus(['customer_email']), 400);
  assert.equal(ticket.patchStatus(['title'], true), 409);
  assert.equal(expectTicket(manager, other).patchStatus(['priority']), 200);
  assert.equal(expectTicket(manager, outside).patchStatus(['title']), 404);
  assert.equal(expectTicket(delegated, own).patchStatus(['title']), 403);
});

test('reference table: expiry and revocation take effect at the boundary', () => {
  for (const subject of [agent, delegated]) {
    assert.equal(admission({ ...subject, clock: { now: 9, expiresAt: 10 } }).status, 200);
    assert.equal(admission({ ...subject, clock: { now: 10, expiresAt: 10 } }).status, 401);
    assert.equal(admission({ ...subject, clock: { now: 9, expiresAt: 10, revokedAt: 9 } }).status, 403);
  }
});

test('stored column reference table separates unclassified, disclosed and redacted fields', () => {
  const row = { ...own, title: 'one', description: 'message', priority: 'high', status: 'open', version: 1,
    customer_email: 'alpha@example.com', internal_note: 'note', compliance_hold_code: 'hold-one',
    comments: [false, true].map((is_internal) => ({ id: String(is_internal), is_internal, author_id: 'user',
      created_at: new Date(0), body: is_internal ? 'internal' : 'reply' })),
  };
  const key = 'compliance_hold_code';
  for (const [subject, raw] of [[manager, true], [{ ...manager, scopes: ['tickets:read'] }, false],
    [agent, false], [delegated, false]] as const) {
    for (const registered of [false, true]) {
      const { items, accessed, redacted, freeText } = expectedStoredRead(subject, [row], registered);
      const ticket = items[0]!;
      assert.equal(Object.hasOwn(ticket, key), raw && registered);
      assert.equal(accessed.includes(key), raw && registered);
      assert.equal(redacted.includes(key), !raw && registered);
      assert.equal(ticket.customer_email, raw ? 'alpha@example.com' : 'a***@example.com');
      assert.equal(ticket.comments.length, raw ? 2 : 1);
      assert.deepEqual([...freeText], raw ? [] : ['message', 'reply']);
    }
  }
});

test('the extra PATCH field requires registration, a direct manager and write scope', () => {
  const fields = ['title', 'compliance_hold_code'];
  const proxy = { ...manager, actor: { roles: manager.roles, scopes: manager.scopes } };
  for (const subject of [manager, agent, proxy]) {
    assert.equal(expectTicket(subject, own).patchStatus(fields), 400);
    assert.equal(expectTicket(subject, own, true).patchStatus(fields), subject === manager ? 200 : 403);
  }
  assert.equal(expectTicket(proxy, own, true).patchStatus(['title']), 200);
  assert.equal(expectTicket({ ...manager, scopes: ['tickets:read'] }, own, true).patchStatus(fields), 403);
  assert.equal(expectTicket(agent, own, true).patchStatus(fields, true), 403);
});
