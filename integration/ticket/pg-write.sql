-- Applied after pg-schema.sql and outboxTableStatements() in a fresh fixture.
-- No write scope is inferred from a read scope. The extra CHECKed columns
-- permit row locks without granting UPDATE on any authorization data.
ALTER TABLE ticket_readers
  ADD COLUMN write_scope boolean NOT NULL DEFAULT false,
  ADD COLUMN write_title boolean NOT NULL DEFAULT false,
  ADD COLUMN write_status boolean NOT NULL DEFAULT false,
  ADD COLUMN lock_only boolean NOT NULL DEFAULT false CHECK (NOT lock_only);
ALTER TABLE ticket_policy ADD COLUMN lock_only boolean NOT NULL DEFAULT false CHECK (NOT lock_only);
ALTER TABLE ticket_decisions DROP CONSTRAINT ticket_decisions_operation_check;
ALTER TABLE ticket_decisions ADD CHECK (operation IN ('read','list','field_deny'));
CREATE TABLE operation_receipts (
  tenant_id text NOT NULL, principal_id text NOT NULL, operation_id text NOT NULL,
  purpose text NOT NULL, fingerprint text NOT NULL, status text NOT NULL CHECK(status='committed'),
  resource_type text NOT NULL, resource_id text NOT NULL, resource_version integer NOT NULL CHECK(resource_version>0),
  committed_at text NOT NULL, event_id text NOT NULL UNIQUE REFERENCES audit_outbox(event_id),
  PRIMARY KEY(tenant_id, principal_id, operation_id)
);
ALTER TABLE operation_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE operation_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON operation_receipts USING (tenant_id=current_setting('accesskit.tenant_id',true))
  WITH CHECK (tenant_id=current_setting('accesskit.tenant_id',true));
CREATE TABLE ticket_decision_delivery (
  correlation_id text PRIMARY KEY REFERENCES ticket_decisions(correlation_id),
  tenant_id text NOT NULL, delivered_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE ticket_decision_delivery ENABLE ROW LEVEL SECURITY;
ALTER TABLE ticket_decision_delivery FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON ticket_decision_delivery USING (tenant_id=current_setting('accesskit.tenant_id',true))
  WITH CHECK (tenant_id=current_setting('accesskit.tenant_id',true));
