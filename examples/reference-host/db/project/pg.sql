-- Dedicated synthetic Project database. Never overlay the Ticket tables.
CREATE TABLE projects (
  tenant_id text NOT NULL, id text NOT NULL, version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  owner_id text NOT NULL, archived boolean NOT NULL, name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  contact_email text NOT NULL, billing_code text NOT NULL CHECK (billing_code SIMILAR TO '[A-Z]{2}-[0-9]{4}'),
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE project_readers (
  tenant_id text NOT NULL, principal_id text NOT NULL, epoch integer NOT NULL DEFAULT 1,
  active boolean NOT NULL, member boolean NOT NULL, kind text NOT NULL, roles text[] NOT NULL,
  read_scope boolean NOT NULL, write_scope boolean NOT NULL,
  lock_only boolean NOT NULL DEFAULT false CHECK (NOT lock_only), PRIMARY KEY (tenant_id, principal_id)
);
CREATE TABLE project_policy (
  tenant_id text PRIMARY KEY, policy_epoch integer NOT NULL DEFAULT 1,
  policy_digest text NOT NULL, catalog_digest text NOT NULL, contract_version text NOT NULL,
  lock_only boolean NOT NULL DEFAULT false CHECK (NOT lock_only)
);
CREATE TABLE revoked_credentials (credential_ref text PRIMARY KEY);
CREATE TABLE project_decisions (
  correlation_id text PRIMARY KEY, tenant_id text NOT NULL, principal_id text NOT NULL, access_epoch text NOT NULL,
  operation text NOT NULL CHECK (operation IN ('read','list','field_deny')), resource_id text, resource_version text,
  policy_digest text NOT NULL, contract_version text NOT NULL, decision text NOT NULL CHECK (decision IN ('allow','deny','error')),
  masked_fields text[] NOT NULL, removed_fields text[] NOT NULL, denied_fields text[] NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE operation_receipts (
  tenant_id text NOT NULL, principal_id text NOT NULL, operation_id text NOT NULL, purpose text NOT NULL,
  fingerprint text NOT NULL, status text NOT NULL CHECK(status='committed'), resource_type text NOT NULL,
  resource_id text NOT NULL, resource_version integer NOT NULL CHECK(resource_version>0),
  committed_at text NOT NULL, event_id text NOT NULL UNIQUE REFERENCES audit_outbox(event_id),
  PRIMARY KEY(tenant_id, principal_id, operation_id)
);

CREATE FUNCTION advance_project_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id <> OLD.tenant_id THEN RAISE EXCEPTION 'immutable tenant'; END IF;
  IF TG_TABLE_NAME = 'projects' THEN
    IF NEW.id <> OLD.id THEN RAISE EXCEPTION 'immutable project'; END IF;
    NEW.version := OLD.version + 1;
  ELSIF TG_TABLE_NAME = 'project_readers' THEN
    IF NEW.principal_id <> OLD.principal_id THEN RAISE EXCEPTION 'immutable reader'; END IF;
    NEW.epoch := OLD.epoch + 1;
  ELSE
    NEW.policy_epoch := OLD.policy_epoch + 1;
  END IF;
  RETURN NEW;
END $$;
CREATE FUNCTION keep_project_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Project history is append-only';
END $$;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['projects','project_readers','project_policy','project_decisions','operation_receipts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant ON %I USING (tenant_id = current_setting(''accesskit.tenant_id'',true))
      WITH CHECK (tenant_id=current_setting(''accesskit.tenant_id'',true))', t);
    IF t IN ('project_decisions','operation_receipts') THEN
      EXECUTE format('CREATE TRIGGER keep_record BEFORE UPDATE OR DELETE OR TRUNCATE ON %I
        FOR EACH STATEMENT EXECUTE FUNCTION keep_project_record()', t);
    ELSE
      EXECUTE format('CREATE TRIGGER advance BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION advance_project_version()', t);
    END IF;
  END LOOP;
END $$;
