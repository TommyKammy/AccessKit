-- Isolated synthetic DL database. An issued target pins an ID and its version.
create table dl_cases (
  tenant_id text collate "C" not null, id text collate "C" not null, version integer not null,
  owner_id text not null check (octet_length(owner_id) between 1 and 2048),
  worker_id text not null check (octet_length(worker_id) between 1 and 2048),
  human_blocked boolean not null, service_blocked boolean not null,
  delegable boolean not null, host_allowed boolean not null,
  title text collate "C" not null check (octet_length(title) between 1 and 2048),
  contact text not null, memo text not null,
  lock_guard boolean not null default true check (lock_guard),
  primary key (tenant_id, id)
);

-- A pin covers the entire case, including who may read or draft it. Keep
-- an explicit advance (e.g. W) and advance once for an unversioned edit.
create function dl_version_case() returns trigger language plpgsql as $$
begin
  if (new.tenant_id, new.id) is distinct from (old.tenant_id, old.id) then
    raise exception 'immutable case identity';
  end if;
  if new.version < old.version then raise exception 'version rollback'; end if;
  if new.version = old.version and new is distinct from old then
    new.version = old.version + 1;
  end if;
  return new;
end $$;
create trigger dl_version_case before update on dl_cases for each row execute function dl_version_case();

create table dl_grants (
  tenant_id text not null, delegation text not null, issued jsonb not null, facts jsonb not null,
  lock_guard boolean not null default true check (lock_guard),
  primary key (tenant_id, delegation)
);
-- A change of current authority retires the issuance, even if a later
-- directory update restores exactly the old values. Reissue under a new ID.
create function dl_issuance_guard() returns trigger language plpgsql as $$
begin
  if (old.tenant_id, old.delegation, old.issued) is distinct from
     (new.tenant_id, new.delegation, new.issued) then raise exception 'immutable issuance'; end if;
  if old.facts is distinct from new.facts then
    if old.facts->'active' is distinct from 'true'::jsonb and new.facts->'active' = 'true'::jsonb then
      raise exception 'revoked issuance';
    end if;
    new.facts = jsonb_set(jsonb_set(new.facts, '{active}', 'false'),
      '{generation}', to_jsonb(gen_random_uuid()::text));
  end if;
  return new;
end $$;
create trigger dl_issuance_guard before update on dl_grants for each row execute function dl_issuance_guard();

-- One initial page per operation, and one use of each continuation. Successful
-- uses are also the protected decision record. Do not store titles or filters.
create table dl_uses (
  tenant_id text not null, delegation text not null, revision text not null,
  human_id text not null, service_id text not null, operation_id text not null,
  step text not null, position text not null, binding text not null,
  consumed_at timestamptz not null default clock_timestamp(),
  primary key (tenant_id, delegation, revision, step, position),
  unique (tenant_id, human_id, service_id, operation_id, position),
  foreign key (tenant_id, delegation) references dl_grants
);
alter table dl_cases enable row level security;
alter table dl_cases force row level security;
create policy dl_tenant on dl_cases using (tenant_id = current_setting('accesskit.tenant_id', true));
alter table dl_grants enable row level security;
alter table dl_grants force row level security;
create policy dl_tenant on dl_grants using (tenant_id = current_setting('accesskit.tenant_id', true));
alter table dl_uses enable row level security;
alter table dl_uses force row level security;
create policy dl_tenant on dl_uses using (tenant_id = current_setting('accesskit.tenant_id', true));
grant select (tenant_id, id, version, owner_id, worker_id, human_blocked, service_blocked,
              delegable, host_allowed, title, contact) on dl_cases to dl_reader;
grant select, update(lock_guard) on dl_grants to dl_reader;
grant insert on dl_uses to dl_reader;
grant select, insert, delete on dl_cursors to dl_reader;
grant update(lock_guard) on dl_cases to dl_reader;
