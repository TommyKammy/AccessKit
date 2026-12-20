-- db/002_seed.sql
-- テナント構成:
--   tenant-alpha: user-mgr-a (manager), user-agt-a1 (agent), user-agt-a2 (agent)
--   tenant-beta : user-mgr-b (manager), user-agt-b1 (agent)

BEGIN;

-- Run this check in the same transaction as all changes, even under psql without ON_ERROR_STOP.
DO $guard$
BEGIN
  IF current_database() <> 'accesskit_mvp' OR current_user <> 'accesskit'
     OR current_setting('cluster_name') IS DISTINCT FROM 'accesskit_v2_disposable' THEN
    RAISE EXCEPTION 'AccessKit requires its disposable Compose database';
  END IF;
END
$guard$;

INSERT INTO tickets (
  id, tenant_id, assignee_id, status, priority, title,
  description, customer_email, internal_note, version, created_at, updated_at
) VALUES
  (
    '11111111-1111-4111-8111-000000000001',
    'tenant-alpha',
    'user-agt-a1',
    'open',
    'high',
    'Billing discrepancy on annual invoice #INV-2026-8841',
    'Customer John Miller called from +1-415-555-0192 regarding invoice #INV-2026-8841. '
      || 'Please send the revised receipt to john.miller@acme-corp.example or contact 090-1234-5678. '
      || 'Last payment used card ending 4242, SSN verification note: 123-45-6789.',
    'john.miller@acme-corp.example',
    'RESTRICTED: VIP enterprise account. Escalate to finance director if refund exceeds $5,000.',
    1,
    now() - interval '2 hours',
    now() - interval '2 hours'
  ),
  (
    '11111111-1111-4111-8111-000000000002',
    'tenant-alpha',
    'user-agt-a1',
    'in_progress',
    'medium',
    'SSO SAML certificate rotation assistance',
    'Contact Sarah Chen (sarah.chen@partner.example, +1-212-555-0144) before rotating IdP metadata.',
    'sarah.chen@partner.example',
    'RESTRICTED: Customer had a prior SLA breach in Q3; monitor response time closely.',
    1,
    now() - interval '1 hour',
    now() - interval '1 hour'
  ),
  (
    '11111111-1111-4111-8111-000000000003',
    'tenant-alpha',
    'user-agt-a2',
    'open',
    'urgent',
    'Executive password reset request',
    'Request submitted by David Brooks (+1-650-555-0188, david.brooks@client-alpha.example).',
    'david.brooks@client-alpha.example',
    'RESTRICTED: Board member account. Requires out-of-band callback verification.',
    1,
    now() - interval '30 minutes',
    now() - interval '30 minutes'
  ),
  (
    '22222222-2222-4222-8222-000000000001',
    'tenant-beta',
    'user-agt-b1',
    'open',
    'urgent',
    'Cross-tenant isolation canary ticket',
    'Confidential beta tenant details for Alice Walker (alice.walker@beta-inc.example, +1-312-555-0177).',
    'alice.walker@beta-inc.example',
    'RESTRICTED: Beta tenant M&A legal hold. Must never leak to tenant-alpha.',
    1,
    now() - interval '15 minutes',
    now() - interval '15 minutes'
  );

INSERT INTO ticket_comments (
  id, tenant_id, ticket_id, author_id, is_internal, body, created_at
) VALUES
  (
    'aaaaaaaa-aaaa-4aaa-8aaa-000000000001',
    'tenant-alpha',
    '11111111-1111-4111-8111-000000000001',
    'user-agt-a1',
    false,
    'Reached out to John Miller at john.miller@acme-corp.example and confirmed billing address 742 Evergreen Terrace.',
    now() - interval '90 minutes'
  ),
  (
    'aaaaaaaa-aaaa-4aaa-8aaa-000000000002',
    'tenant-alpha',
    '11111111-1111-4111-8111-000000000001',
    'user-mgr-a',
    true,
    'INTERNAL ONLY: Legal approved credit memo. Do not disclose internal margin rate (18.5%) to customer.',
    now() - interval '60 minutes'
  ),
  (
    'aaaaaaaa-aaaa-4aaa-8aaa-000000000003',
    'tenant-alpha',
    '11111111-1111-4111-8111-000000000002',
    'user-agt-a1',
    false,
    'Uploaded new metadata XML. Callback number on file is +1-212-555-0144.',
    now() - interval '45 minutes'
  ),
  (
    'bbbbbbbb-bbbb-4bbb-8bbb-000000000001',
    'tenant-beta',
    '22222222-2222-4222-8222-000000000001',
    'user-mgr-b',
    true,
    'INTERNAL BETA: Canary secret string BETA-CANARY-9910.',
    now() - interval '10 minutes'
  );

INSERT INTO tickets (
  tenant_id, assignee_id, status, priority, title,
  description, customer_email, internal_note, version, created_at, updated_at
)
SELECT
  'tenant-alpha',
  CASE WHEN g % 3 = 0 THEN 'user-agt-a1' ELSE 'user-agt-a2' END,
  (ARRAY['open', 'in_progress', 'resolved', 'closed'])[1 + (g % 4)],
  (ARRAY['low', 'medium', 'high', 'urgent'])[1 + (g % 4)],
  format('Alpha support ticket #%s', g),
  format(
    'Automated load test description #%s. Reporter Emily Clark can be reached at user%s@customer.example or +1-415-555-%s.',
    g, g, lpad((1000 + g)::text, 4, '0')
  ),
  format('user%s@customer.example', g),
  CASE WHEN g % 2 = 0 THEN format('RESTRICTED: Internal risk score %s for ticket #%s', g % 10, g) ELSE NULL END,
  1,
  now() - (g || ' minutes')::interval - interval '3 hours',
  now() - (g || ' minutes')::interval - interval '3 hours'
FROM generate_series(1, 200) AS g;

INSERT INTO tickets (
  tenant_id, assignee_id, status, priority, title,
  description, customer_email, internal_note, version, created_at, updated_at
)
SELECT
  'tenant-beta',
  'user-agt-b1',
  (ARRAY['open', 'in_progress'])[1 + (g % 2)],
  'medium',
  format('Beta tenant ticket #%s', g),
  format('Beta tenant payload #%s contact bob%s@beta.example', g, g),
  format('bob%s@beta.example', g),
  'RESTRICTED: Beta internal note',
  1,
  now() - (g || ' minutes')::interval - interval '3 hours',
  now() - (g || ' minutes')::interval - interval '3 hours'
FROM generate_series(1, 40) AS g;

INSERT INTO ticket_comments (tenant_id, ticket_id, author_id, is_internal, body, created_at)
SELECT
  t.tenant_id,
  t.id,
  COALESCE(t.assignee_id, 'user-mgr-a'),
  false,
  format('Public follow-up for %s. Contact phone +1-415-555-0100.', t.title),
  t.created_at + interval '5 minutes'
FROM tickets t
WHERE t.id NOT IN (
  '11111111-1111-4111-8111-000000000001',
  '11111111-1111-4111-8111-000000000002',
  '11111111-1111-4111-8111-000000000003',
  '22222222-2222-4222-8222-000000000001'
);

INSERT INTO ticket_comments (tenant_id, ticket_id, author_id, is_internal, body, created_at)
SELECT
  t.tenant_id,
  t.id,
  CASE WHEN t.tenant_id = 'tenant-alpha' THEN 'user-mgr-a' ELSE 'user-mgr-b' END,
  true,
  format('INTERNAL: Margin check completed for %s.', t.title),
  t.created_at + interval '10 minutes'
FROM tickets t
WHERE t.id NOT IN (
  '11111111-1111-4111-8111-000000000001',
  '11111111-1111-4111-8111-000000000002',
  '11111111-1111-4111-8111-000000000003',
  '22222222-2222-4222-8222-000000000001'
);

-- Stored before either contract is exercised. A distinct value identifies each row.
UPDATE tickets SET compliance_hold_code = 'hold-' || id::text;

INSERT INTO projects (id, tenant_id, owner_id, name, contact_email, billing_code) VALUES
  ('31000000-0000-4000-8000-000000000001','tenant-alpha','user-agt-a1','Atlas','atlas@example.test','AA-1001'),
  ('31000000-0000-4000-8000-000000000002','tenant-alpha','user-agt-a2','Birch','birch@example.test','AA-1002'),
  ('32000000-0000-4000-8000-000000000003','tenant-beta','user-agt-b1','Cedar','cedar@example.test','BB-1003');

COMMIT;
