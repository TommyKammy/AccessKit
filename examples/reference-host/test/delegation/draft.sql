-- Disposable DEL-06 database only. DW is issued with two steps up front.
-- The writer cannot issue, revoke, rewrite an operation binding or change a receipt.
create table dw_cases (
  tenant text not null, id text not null, version integer not null, attributes jsonb not null,
  body jsonb not null, draft_text text, approved_version integer,
  primary key (tenant, id)
);

-- A pin covers the entire case, including who may read or draft it. Keep
-- an explicit advance (e.g. W) and advance once for an unversioned edit.
create function dw_version_case() returns trigger language plpgsql as $$
begin
  if (new.tenant, new.id) is distinct from (old.tenant, old.id) then
    raise exception 'immutable case identity';
  end if;
  if new.version < old.version then raise exception 'version rollback'; end if;
  if new.version = old.version and new is distinct from old then
    new.version = old.version + 1;
  end if;
  return new;
end $$;
create trigger dw_version_case before update on dw_cases for each row execute function dw_version_case();

create table dw_grants (
  tenant text not null, delegation text not null, revision text not null,
  human_id text not null, service_id text not null check (service_id <> human_id),
  job text not null, resource_id text not null, expected_version integer not null,
  read_input jsonb not null, write_step jsonb not null,
  current_facts jsonb not null, active boolean not null default true,
  delegable text[] not null, service_fields text[] not null, host_fields text[] not null,
  receipt_allowed boolean not null default true,
  lock_guard boolean not null default true check (lock_guard),
  primary key (tenant, delegation, revision),
  unique (tenant, delegation, revision, human_id, service_id),
  foreign key (tenant, resource_id) references dw_cases
);
-- The issuer can revoke and update current facts, never edit an issued ceiling
-- or reactivate an old DW. A new grant needs a new operation and identity.
create function dw_issuance_guard() returns trigger language plpgsql as $$
begin
  if (old.tenant, old.delegation, old.revision, old.human_id, old.service_id, old.job,
      old.resource_id, old.expected_version, old.read_input, old.write_step)
     is distinct from
     (new.tenant, new.delegation, new.revision, new.human_id, new.service_id, new.job,
      new.resource_id, new.expected_version, new.read_input, new.write_step) then
    raise exception 'immutable issuance';
  end if;
  if not old.active and new.active then raise exception 'revoked issuance'; end if;
  -- Receipt disclosure is separate from writing. Removing it must not
  -- cancel an otherwise valid draft or grant it back on the same issuance.
  if not old.receipt_allowed and new.receipt_allowed then raise exception 'revoked receipt'; end if;
  if (old.current_facts, old.delegable, old.service_fields, old.host_fields)
     is distinct from (new.current_facts, new.delegable, new.service_fields, new.host_fields) then
    new.active = false;
  end if;
  if not new.active then
    new.current_facts = jsonb_set(new.current_facts, '{generation}', to_jsonb(gen_random_uuid()::text));
  end if;
  return new;
end $$;
create trigger dw_issuance_guard before update on dw_grants for each row execute function dw_issuance_guard();

-- Dedicated namespace for delegated/1. Neither key includes the attempt.
create table dw_slots (
  tenant text not null, delegation text not null, revision text not null,
  human_id text not null, service_id text not null,
  step text not null check (step in ('read','draft')), operation_id text not null,
  fingerprint text not null, attempt uuid not null unique,
  consumed boolean not null default false, received boolean not null default false,
  check (not received or (consumed and step = 'read')),
  primary key (tenant, delegation, revision, step),
  constraint dw_slots_operation unique (tenant, human_id, service_id, operation_id),
  foreign key (tenant, delegation, revision, human_id, service_id) references dw_grants
    (tenant, delegation, revision, human_id, service_id)
);
create function dw_guard() returns trigger language plpgsql as $$
begin
  if old.consumed and (not new.consumed or old.attempt <> new.attempt or old.received) then
    raise exception 'final slot';
  end if;
  return new;
end $$;
create trigger dw_guard before update on dw_slots for each row execute function dw_guard();
create table dw_receipts (
  attempt uuid primary key references dw_slots(attempt),
  event_id text not null unique, decision_id uuid not null unique,
  version integer not null, committed_at timestamptz not null default clock_timestamp()
);
grant select, update(version, draft_text, approved_version) on dw_cases to dw_writer;
grant select, update(lock_guard) on dw_grants to dw_writer;
grant select, insert, update(attempt, consumed, received) on dw_slots to dw_writer;
grant select, insert on dw_receipts to dw_writer;
