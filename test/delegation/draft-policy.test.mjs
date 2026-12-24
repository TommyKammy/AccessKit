// D12: keep the case version and both grants fixed. A stale pin must not
// hide a regression in either principal's mandatory denial.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from '../../packages/core/test/delegation/fixture.mjs';
import { permits } from '../../examples/reference-host/test/delegation/draft-policy.mjs';

for (const action of ['draft', 'receipt']) {
  test('R-10 DW: mandatory denials on either principal independently block ' + action, () => {
    const { binding, current } = fixture();
    for (const p of [current.requester, current.delegate]) p.roles.push('draft', 'receipt');
    const fields = ['draftText'];
    const grant = { delegable: fields, host_fields: fields, service_fields: fields, receipt_allowed: true };
    const allowed = () => permits({ binding, current, grant }, action,
      action === 'draft' ? { draftText: '案1' } : undefined);
    for (const key of ['humanBlocked', 'serviceBlocked']) {
      assert.equal(allowed(), true);
      current.resource.attributes[key] = true;
      assert.equal(allowed(), false, key);
      current.resource.attributes[key] = false;
    }
    assert.equal(allowed(), true);
  });
}
