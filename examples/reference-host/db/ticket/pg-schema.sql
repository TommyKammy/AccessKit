-- ADR-063, fresh synthetic database only. Bind the application role separately.
CREATE TABLE tickets (
  tenant_id text NOT NULL, id text NOT NULL, version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  owner_id text NOT NULL, assignee_id text, restricted boolean,
  title text NOT NULL, status text NOT NULL CHECK (status IN ('open','resolved','closed')),
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE ticket_readers (
  tenant_id text NOT NULL, principal_id text NOT NULL, epoch integer NOT NULL DEFAULT 1,
  active boolean NOT NULL, member boolean NOT NULL, read_scope boolean NOT NULL,
  kind text NOT NULL, roles text[] NOT NULL, PRIMARY KEY (tenant_id, principal_id)
);
CREATE TABLE ticket_policy (
  tenant_id text PRIMARY KEY, policy_epoch integer NOT NULL DEFAULT 1,
  policy_digest text NOT NULL, catalog_digest text NOT NULL, contract_version text NOT NULL
);
CREATE TABLE revoked_credentials (credential_ref text PRIMARY KEY);
CREATE TABLE ticket_decisions (
  correlation_id text PRIMARY KEY, tenant_id text NOT NULL, principal_id text NOT NULL,
  access_epoch text NOT NULL, operation text NOT NULL CHECK (operation IN ('read','list')),
  resource_id text, resource_version text, policy_digest text NOT NULL, contract_version text NOT NULL,
  decision text NOT NULL CHECK (decision IN ('allow','deny','error')),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE FUNCTION advance_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id <> OLD.tenant_id THEN RAISE EXCEPTION 'immutable tenant'; END IF;
  IF TG_TABLE_NAME = 'tickets' THEN
    IF NEW.id <> OLD.id THEN RAISE EXCEPTION 'immutable ticket'; END IF;
    NEW.version := OLD.version + 1;
  ELSIF TG_TABLE_NAME = 'ticket_readers' THEN
    IF NEW.principal_id <> OLD.principal_id THEN RAISE EXCEPTION 'immutable reader'; END IF;
    NEW.epoch := OLD.epoch + 1;
  ELSE
    NEW.policy_epoch := OLD.policy_epoch + 1;
  END IF;
  RETURN NEW;
END $$;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tickets','ticket_readers','ticket_policy','ticket_decisions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant ON %I USING (tenant_id = current_setting(''accesskit.tenant_id'',true))
      WITH CHECK (tenant_id = current_setting(''accesskit.tenant_id'',true))', t);
    IF t <> 'ticket_decisions' THEN
      EXECUTE format('CREATE TRIGGER advance BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION advance_version()', t);
    END IF;
  END LOOP;
END $$;
