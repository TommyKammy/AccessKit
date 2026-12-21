-- db/001_init.sql
-- 対象: PostgreSQL 16+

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

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. tickets テーブル
CREATE TABLE tickets (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       TEXT NOT NULL,
  assignee_id     TEXT NULL,
  status          TEXT NOT NULL CHECK (status IN ('open', 'in_progress', 'resolved', 'closed')),
  priority        TEXT NOT NULL CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
  title           TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  description     TEXT NOT NULL DEFAULT '',
  customer_email  TEXT NOT NULL,
  internal_note   TEXT NULL,
  compliance_hold_code TEXT NULL,
  version         INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT uq_tickets_tenant_id UNIQUE (tenant_id, id)
);

CREATE INDEX idx_tickets_tenant_cursor
  ON tickets (tenant_id, created_at DESC, id DESC);

CREATE INDEX idx_tickets_tenant_assignee_cursor
  ON tickets (tenant_id, assignee_id, created_at DESC, id DESC);

CREATE INDEX idx_tickets_tenant_status_cursor
  ON tickets (tenant_id, status, created_at DESC, id DESC);

-- 2. ticket_comments テーブル（深度2ネスト配列の検証対象）
CREATE TABLE ticket_comments (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       TEXT NOT NULL,
  ticket_id       UUID NOT NULL,
  author_id       TEXT NOT NULL,
  is_internal     BOOLEAN NOT NULL DEFAULT false,
  body            TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT fk_ticket_comments_ticket
    FOREIGN KEY (tenant_id, ticket_id)
    REFERENCES tickets (tenant_id, id)
    ON DELETE CASCADE
);

CREATE INDEX idx_ticket_comments_lookup
  ON ticket_comments (tenant_id, ticket_id, created_at ASC, id ASC);

-- 3. audit_outbox テーブル（Write時同一TX記録 / Read時同期・非同期記録の共通シンク）
CREATE TABLE audit_outbox (
  id               BIGSERIAL PRIMARY KEY,
  tenant_id        TEXT NOT NULL,
  correlation_id   TEXT NOT NULL,
  principal_id     TEXT NOT NULL,
  principal_kind   TEXT NOT NULL CHECK (principal_kind IN ('user', 'service')),
  actor_id         TEXT NULL,
  actor_kind       TEXT NULL CHECK (actor_kind IS NULL OR actor_kind IN ('ai_agent', 'helpdesk', 'service')),
  channel          TEXT NOT NULL CHECK (channel IN ('http', 'mcp', 'batch', 'export')),
  action           TEXT NOT NULL,
  resource_type    TEXT NOT NULL,
  resource_id      TEXT NULL,
  policy_version   TEXT NOT NULL,
  decision         TEXT NOT NULL CHECK (decision IN ('allow', 'deny')),
  reason_tag       TEXT NOT NULL,
  accessed_fields  TEXT[] NOT NULL DEFAULT '{}',
  redacted_fields  TEXT[] NOT NULL DEFAULT '{}',
  dlp_applied      BOOLEAN NOT NULL DEFAULT false,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  dispatched_at    TIMESTAMPTZ NULL
);

CREATE INDEX idx_audit_outbox_undispatched
  ON audit_outbox (id ASC)
  WHERE dispatched_at IS NULL;

CREATE INDEX idx_audit_outbox_forensics
  ON audit_outbox (tenant_id, resource_type, resource_id, created_at DESC);

CREATE TABLE projects (
  id UUID PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  contact_email TEXT NOT NULL,
  billing_code TEXT NOT NULL CHECK (billing_code ~ '^[A-Z]{2}-[0-9]{4}$'),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1)
);
CREATE INDEX projects_by_tenant ON projects (tenant_id, id);

COMMIT;
