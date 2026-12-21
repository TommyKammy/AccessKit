import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agent, delegate, routes, startHost } from './d07-host.js';

// The same authorized input must stop at the audit boundary on every transport.
// Expired credentials stop before the handler. D07 covers the six DLP faults.
test('D12 five routes: admission, committed allow and unavailable audit outbox', async (t) => {
  const host = await startHost(() => true);
  t.after(() => host.close());
  const { issue, invoke, meter, pool, restore, state, original } = host;
  const actions = {
    httpList: 'ticket:list', httpRead: 'ticket:read', httpPatch: 'ticket:update',
    mcpList: 'ticket:mcp_list_context', mcpRead: 'ticket:mcp_get_context',
  };
  const audit = async (id: string) => (await pool.query(
    'SELECT action, decision, channel, dlp_applied FROM audit_outbox WHERE correlation_id=$1', [id])).rows;
  for (const route of routes) {
    const mcp = route.startsWith('mcp');
    const profile = mcp ? delegate : agent;
    const expired = await issue(profile, '-2m');
    const denied = await invoke(route, expired);
    assert.equal(denied.status, mcp ? 'mcpError' : 401);
    assert.equal(JSON.parse(denied.text).code, 'AUTH_EXPIRED_TOKEN');
    assert.equal(meter.calls, 0);
    assert.deepEqual(await audit(expired.id), []);
    assert.deepEqual(await state(), original);

    const valid = await issue(profile);
    const allowed = await invoke(route, valid);
    assert.equal(allowed.status, 200);
    const body = JSON.parse(allowed.text);
    const items = route.endsWith('List') ? body.items : [body];
    assert.equal(items.length, route.endsWith('List') ? 10 : 1);
    for (const item of items) {
      assert.equal(Object.hasOwn(item, 'internal_note'), false);
      assert.match(item.customer_email, /^.\*{3}@/);
      assert.ok(item.comments.every((c: { is_internal: boolean }) => !c.is_internal));
    }
    assert.deepEqual(await audit(valid.id), [{ action: actions[route], decision: 'allow',
      channel: mcp ? 'mcp' : 'http', dlp_applied: true }]);
    if (route === 'httpPatch') {
      const current = await state();
      assert.equal(current.version, 2);
      assert.equal(current.title, 'test-a');
    } else assert.deepEqual(await state(), original);
    await restore();

    const fault = await issue(profile);
    await pool.query("ALTER TABLE audit_outbox ADD CONSTRAINT d12_unavailable CHECK (false) NOT VALID");
    try {
      const failed = await invoke(route, fault);
      assert.equal(failed.status, mcp ? 'mcpError' : 503);
      assert.ok(meter.calls > 0);
      assert.ok(failed.text === JSON.stringify({
        code: 'AUDIT_UNAVAILABLE', message: 'Security audit service is unavailable.',
      }), 'Unexpected audit error payload');
      assert.deepEqual(await audit(fault.id), []);
      assert.deepEqual(await state(), original);
      console.log('[d12-fault]', JSON.stringify({ route, allow: 1, expired: 1, auditError: failed.status,
        protectedBytes: 0, failedWrites: 0, failedAuditRows: 0 }));
    } finally {
      await pool.query('ALTER TABLE audit_outbox DROP CONSTRAINT d12_unavailable');
    }
  }
});
