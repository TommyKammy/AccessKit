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
ALTER TABLE ticket_decisions ADD UNIQUE (tenant_id, correlation_id);
CREATE TABLE ticket_decision_leases (
  correlation_id text PRIMARY KEY, tenant_id text NOT NULL, token text NOT NULL, expires_ms bigint NOT NULL,
  FOREIGN KEY (tenant_id, correlation_id) REFERENCES ticket_decisions(tenant_id, correlation_id)
);
ALTER TABLE ticket_decision_leases ENABLE ROW LEVEL SECURITY;
ALTER TABLE ticket_decision_leases FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON ticket_decision_leases USING (tenant_id=current_setting('accesskit.tenant_id',true))
  WITH CHECK (tenant_id=current_setting('accesskit.tenant_id',true));
CREATE TABLE ticket_decision_delivery (
  correlation_id text NOT NULL, tenant_id text NOT NULL,
  FOREIGN KEY (tenant_id, correlation_id) REFERENCES ticket_decisions(tenant_id, correlation_id),
  attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 12),
  state TEXT NOT NULL CHECK (state IN ('retry','dead','delivered')),
  recorded_at_ms BIGINT NOT NULL, next_attempt_ms BIGINT,
  reason TEXT CHECK (reason IN ('invalid_event','too_large','client_error','stored_invalid','transient','exhausted')),
  PRIMARY KEY (correlation_id, attempt),
  CHECK ((state='retry' AND attempt<12 AND next_attempt_ms IS NOT NULL AND next_attempt_ms>recorded_at_ms)
      OR (state<>'retry' AND next_attempt_ms IS NULL)),
  CHECK ((state='delivered') = (reason IS NULL))
);
ALTER TABLE ticket_decision_delivery ENABLE ROW LEVEL SECURITY;
ALTER TABLE ticket_decision_delivery FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON ticket_decision_delivery USING (tenant_id=current_setting('accesskit.tenant_id',true))
  WITH CHECK (tenant_id=current_setting('accesskit.tenant_id',true));

-- Receipts, decisions and attempts are append-only. Only leases and the
-- success outbox delivery columns change during recovery (ADR-041/057).
CREATE FUNCTION keep_ticket_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Ticket history is append-only';
END $$;
CREATE TRIGGER keep_receipts BEFORE UPDATE OR DELETE OR TRUNCATE ON operation_receipts
  FOR EACH STATEMENT EXECUTE FUNCTION keep_ticket_record();
CREATE TRIGGER keep_decisions BEFORE UPDATE OR DELETE OR TRUNCATE ON ticket_decisions
  FOR EACH STATEMENT EXECUTE FUNCTION keep_ticket_record();
CREATE TRIGGER keep_attempts BEFORE UPDATE OR DELETE OR TRUNCATE ON ticket_decision_delivery
  FOR EACH STATEMENT EXECUTE FUNCTION keep_ticket_record();
