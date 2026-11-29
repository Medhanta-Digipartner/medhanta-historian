-- Historian: first schema. PostgreSQL only (no TimescaleDB). Read-only to machines; raw data append-only.
--
-- Grants: the app login (historian_app) gets table by table only what it needs. On the Medhanta platform the
-- default privileges give it SELECT and INSERT on every new table (D-17); they are taken back first, as Operations does.
do $$
begin
  if exists (select from pg_roles where rolname = 'historian_app')
     and exists (select from pg_default_acl d join pg_namespace n on n.oid = d.defaclnamespace
                 where n.nspname = 'public' and d.defaclrole = current_user::regrole) then
    execute format('alter default privileges for role %I in schema public revoke all on tables from historian_app', current_user);
    execute format('alter default privileges for role %I in schema public revoke all on sequences from historian_app', current_user);
  end if;
end $$;

-- An insert-only table refuses UPDATE, DELETE and TRUNCATE even for a login that was granted them by mistake (PL-06).
create or replace function refuse_change() returns trigger language plpgsql as $$
begin
  raise exception 'insert-only table %: % refused', tg_table_name, tg_op using errcode = '42501';
end $$;

-- ---------------------------------------------------------------------------------------------- people + audit
-- Id map: one row per core employee, made at first sign-on. No passwords here (core's).
create table users (
  id bigint generated always as identity primary key,
  employee_id uuid not null unique,
  username text not null unique check (username ~ '^[a-z0-9._-]{3,40}$'),
  full_name text not null check (length(trim(full_name)) > 0),
  created_at timestamptz not null default now(),
  last_login_at timestamptz
);
create table sessions (
  id text primary key,                         -- sha-256 of the cookie value
  user_id bigint not null references users(id),
  permissions text[] not null default '{}',
  refresh_token text,
  id_token text,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  checked_at timestamptz not null default now()
);
-- One append-only audit trail for every config change (who, when, old, new, reason), written in the change's transaction.
create table audit_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor_id bigint references users(id),
  actor_name text,
  action text not null,
  object_type text not null,
  object_id text,
  old_value jsonb,
  new_value jsonb,
  reason text
);
create trigger audit_log_insert_only before update or delete on audit_log for each row execute function refuse_change();
create trigger audit_log_no_truncate before truncate on audit_log for each statement execute function refuse_change();

-- E-signatures (Part 11 §11.50/11.200): one row per signature, after re-authentication with core (prompt=login).
-- `meaning` is what the signature means (approve limits, approve model, acknowledge action alarm).
create table signatures (
  id bigint generated always as identity primary key,
  signed_at timestamptz not null default now(),
  user_id bigint not null references users(id),
  signer_name text not null,
  meaning text not null,
  object_type text not null,
  object_id text not null,
  reason text not null check (length(trim(reason)) > 0),
  content_hash text not null                 -- sha-256 of what was signed, so a signature cannot move to other content
);
create trigger signatures_insert_only before update or delete on signatures for each row execute function refuse_change();
-- A started signature waits here until core has re-authenticated the signer (then it is done or expired).
create table sign_requests (
  id text primary key,
  user_id bigint not null references users(id),
  action text not null,
  payload jsonb not null,
  created_at timestamptz not null default now(),
  done_at timestamptz,
  outcome jsonb
);

-- ---------------------------------------------------------------------------------------------- plant model
-- Machines are master data (report.equipment_v1). This is the id map + what only the historian keeps.
create table machines (
  id bigint generated always as identity primary key,
  item_id uuid not null unique,
  created_at timestamptz not null default now(),
  created_by bigint references users(id)
);

-- A collector ("edge agent") runs near the machines, connects OUT to this app, pulls its config and pushes values.
create table collectors (
  id bigint generated always as identity primary key,
  name text not null unique check (name ~ '^[A-Za-z0-9._-]{2,40}$'),
  key_hash text not null,                     -- sha-256 of the collector key; the key itself is shown once
  active boolean not null default true,
  created_at timestamptz not null default now()
);
-- Current state reported by the collector (heartbeat): updated in place.
create table collector_status (
  collector_id bigint primary key references collectors(id),
  seen_at timestamptz not null,
  version text,
  buffer_rows bigint not null default 0,
  buffer_oldest timestamptz,
  detail jsonb not null default '{}'
);

create table connections (
  id bigint generated always as identity primary key,
  collector_id bigint not null references collectors(id),
  name text not null unique check (length(trim(name)) between 1 and 60),
  kind text not null check (kind in ('opcua', 'modbus', 'mqtt')),
  endpoint text not null check (length(endpoint) between 3 and 300),
  settings jsonb not null default '{}',       -- modbus: register map + unit + poll ms; mqtt: topic filter; opcua: publish ms
  machine_id bigint references machines(id),
  active boolean not null default true,
  version int not null default 1,
  created_at timestamptz not null default now()
);
create table connection_status (
  connection_id bigint primary key references connections(id),
  state text not null,                        -- connected | connecting | error
  since timestamptz not null,
  last_error text,
  last_value_at timestamptz,
  detail jsonb not null default '{}'
);

-- Browse requests: the app asks, the collector browses the machine and posts the list back (pull, don't type).
create table browse_jobs (
  id bigint generated always as identity primary key,
  connection_id bigint not null references connections(id),
  requested_by bigint references users(id),
  requested_at timestamptz not null default now(),
  done_at timestamptz,
  error text,
  result jsonb
);

-- ---------------------------------------------------------------------------------------------- tags
create table tags (
  id integer generated always as identity primary key,
  name text not null unique check (name ~ '^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,99}$'),
  connection_id bigint references connections(id),        -- null for a calculated tag
  source_ref text,                                         -- OPC UA node id | register name | Sparkplug metric
  machine_id bigint references machines(id),
  tag_group text not null default '',
  description text not null default '',
  unit text not null default '',
  data_type text not null default 'number' check (data_type in ('number', 'bool', 'text')),
  kind text not null default 'source' check (kind in ('source', 'calc')),
  expression text,                                         -- calc tags only (safe parser, never eval)
  scan_ms integer not null default 5000 check (scan_ms between 250 and 3600000),
  deadband double precision not null default 0 check (deadband >= 0),
  deadband_pct boolean not null default false,
  raw_days integer not null default 400 check (raw_days between 7 and 3650),
  role text not null default '' check (role in ('', 'run', 'speed', 'good_count', 'reject_count', 'batch_id', 'product', 'state')),
  active boolean not null default true,
  version int not null default 1,
  created_at timestamptz not null default now(),
  check ((kind = 'calc') = (expression is not null)),
  check (kind = 'calc' or (connection_id is not null and source_ref is not null))
);
create unique index tags_source_once on tags (connection_id, source_ref) where kind = 'source';

-- Limits are GMP-relevant: each change is a new signed version (insert-only). Current = highest version.
create table tag_limits (
  tag_id integer not null references tags(id),
  version integer not null,
  alert_lo double precision, alert_hi double precision,
  action_lo double precision, action_hi double precision,
  delay_s integer not null default 0 check (delay_s between 0 and 86400),   -- breach must last this long (no chatter)
  signature_id bigint references signatures(id),
  created_at timestamptz not null default now(),
  primary key (tag_id, version),
  check (alert_lo is null or alert_hi is null or alert_lo < alert_hi),
  check (action_lo is null or action_hi is null or action_lo < action_hi)
);
create trigger tag_limits_insert_only before update or delete on tag_limits for each row execute function refuse_change();
create view current_limits as
  select distinct on (tag_id) * from tag_limits order by tag_id, version desc;

-- ---------------------------------------------------------------------------------------------- raw data
-- Append-only, partitioned by day. Each value keeps its source timestamp and quality.
-- quality: 0 good, 1 uncertain, 2 bad. status: the source's own code (OPC UA StatusCode, Sparkplug/Modbus mapped).
create table samples (
  tag_id integer not null,
  ts timestamptz not null,
  value double precision,
  text_value text,
  quality smallint not null check (quality in (0, 1, 2)),
  status integer,
  primary key (tag_id, ts)
) partition by range (ts);
create trigger samples_insert_only before update or delete on samples for each row execute function refuse_change();

-- Rollups (derived, recomputed when late values arrive): 1 minute and 1 hour, good values only.
create table rollup_1m (
  tag_id integer not null, bucket timestamptz not null,
  n integer not null, avg double precision, min double precision, max double precision,
  first double precision, last double precision, bad_n integer not null default 0,
  primary key (tag_id, bucket)
);
create table rollup_1h (like rollup_1m including all);
-- Buckets whose raw data changed since the last rollup run (late values from a collector buffer replay).
create table rollup_dirty (
  tag_id integer not null, hour timestamptz not null, primary key (tag_id, hour)
);

-- Partition management and retention run as the owner through two definer functions (the app cannot create or
-- drop tables). Every drop or purge is logged.
create table retention_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  what text not null,
  detail jsonb not null
);
create trigger retention_log_insert_only before update or delete on retention_log for each row execute function refuse_change();

create or replace function ensure_partitions(days_back int default 2, days_ahead int default 3) returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare d date; made int := 0; name text;
begin
  for d in select generate_series(current_date - days_back, current_date + days_ahead, interval '1 day')::date loop
    name := 'samples_' || to_char(d, 'YYYYMMDD');
    if not exists (select from pg_class where relname = name and relnamespace = 'public'::regnamespace) then
      execute format('create table %I partition of samples for values from (%L) to (%L)', name, d, d + 1);
      made := made + 1;
    end if;
  end loop;
  return made;
end $$;

-- Makes partitions for a past range (history import, simulator back-fill). Max 400 days at once.
create or replace function ensure_partitions_range(from_day date, to_day date) returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare d date; made int := 0; name text;
begin
  if to_day - from_day > 400 then raise exception 'range too long'; end if;
  for d in select generate_series(from_day, to_day, interval '1 day')::date loop
    name := 'samples_' || to_char(d, 'YYYYMMDD');
    if not exists (select from pg_class where relname = name and relnamespace = 'public'::regnamespace) then
      execute format('create table %I partition of samples for values from (%L) to (%L)', name, d, d + 1);
      made := made + 1;
    end if;
  end loop;
  return made;
end $$;

-- Retention: a day partition is dropped when every tag's raw_days has passed for it; then rollups older than
-- 10 years are purged. Rollups outlive raw data (that is what they are for). Logged in retention_log.
create or replace function apply_retention() returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare r record; keep int; dropped int := 0;
begin
  select coalesce(max(raw_days), 400) into keep from tags where active;
  for r in select c.relname from pg_inherits i join pg_class c on c.oid = i.inhrelid
           where i.inhparent = 'samples'::regclass and c.relname ~ '^samples_[0-9]{8}$'
             and to_date(substr(c.relname, 9), 'YYYYMMDD') < current_date - keep loop
    insert into retention_log (what, detail) values ('drop_partition', jsonb_build_object('partition', r.relname, 'keep_days', keep));
    execute format('drop table %I', r.relname);
    dropped := dropped + 1;
  end loop;
  return dropped;
end $$;

-- ---------------------------------------------------------------------------------------------- context
-- Batches: from TrueBatch when linked, else from the machine's own batch-id tag (source = 'tag').
create table batches (
  id bigint generated always as identity primary key,
  machine_id bigint not null references machines(id),
  batch_no text not null,
  product text not null default '',
  start_ts timestamptz not null,
  end_ts timestamptz,
  source text not null check (source in ('tag', 'truebatch')),
  unique (machine_id, batch_no, source)
);

-- Alarms / excursions: one row per breach (start, end, worst value). Acknowledgements are separate and insert-only.
create table alarms (
  id bigint generated always as identity primary key,
  tag_id integer not null references tags(id),
  limit_version integer not null,
  level text not null check (level in ('alert', 'action')),
  direction text not null check (direction in ('lo', 'hi')),
  limit_value double precision not null,
  start_ts timestamptz not null,
  end_ts timestamptz,
  worst double precision not null,
  unique (tag_id, level, direction, start_ts)
);
create table alarm_acks (
  alarm_id bigint primary key references alarms(id),
  at timestamptz not null default now(),
  user_id bigint not null references users(id),
  user_name text not null,
  comment text not null check (length(trim(comment)) > 0),
  signature_id bigint references signatures(id)
);
create trigger alarm_acks_insert_only before update or delete on alarm_acks for each row execute function refuse_change();

-- ---------------------------------------------------------------------------------------------- ML
-- Models are stored as JSON (never pickles), versioned; a model is used for alarms only after a signed approval.
create table models (
  id bigint generated always as identity primary key,
  machine_id bigint not null references machines(id),
  kind text not null check (kind in ('mspc', 'golden', 'importance', 'pdm')),
  version integer not null,
  params jsonb not null,
  body jsonb not null,
  trained_from timestamptz, trained_to timestamptz,
  created_by bigint references users(id),
  created_at timestamptz not null default now(),
  approved_signature_id bigint references signatures(id),
  unique (machine_id, kind, version)
);
grant update (approved_signature_id) on models to historian_app;
-- Findings from the ML jobs (anomaly, wear warning, golden-batch deviation). Each is a suggestion for a person.
create table findings (
  id bigint generated always as identity primary key,
  machine_id bigint not null references machines(id),
  kind text not null check (kind in ('anomaly', 'pdm', 'golden', 'excursion')),
  model_id bigint references models(id),
  start_ts timestamptz not null,
  last_ts timestamptz not null,
  severity text not null check (severity in ('info', 'warning', 'alarm')),
  title text not null,
  detail jsonb not null default '{}',
  target text check (target in ('lead', 'dive', 'rise')),   -- which product should act on it
  closed_at timestamptz
);

-- ---------------------------------------------------------------------------------------------- grants
grant select, insert on users, audit_log, signatures, sign_requests, machines, collectors, connections, browse_jobs,
  tags, tag_limits, retention_log, batches, alarms, alarm_acks, models, findings to historian_app;
grant select on current_limits to historian_app;
grant select, insert, update, delete on sessions to historian_app;
grant update (done_at, outcome) on sign_requests to historian_app;
grant update (last_login_at, full_name) on users to historian_app;
grant update (active) on collectors to historian_app;
grant select, insert, update on collector_status, connection_status to historian_app;
grant update (name, endpoint, settings, machine_id, active, version) on connections to historian_app;
grant update (done_at, error, result) on browse_jobs to historian_app;
grant update (machine_id, tag_group, description, unit, scan_ms, deadband, deadband_pct, raw_days, role, expression, active, version)
  on tags to historian_app;
grant update (end_ts, product) on batches to historian_app;
grant update (end_ts, worst) on alarms to historian_app;
grant update (last_ts, severity, title, detail, closed_at) on findings to historian_app;
grant select, insert on samples to historian_app;
grant select, insert, update, delete on rollup_1m, rollup_1h, rollup_dirty to historian_app;
grant usage on all sequences in schema public to historian_app;
revoke all on function ensure_partitions(int, int), ensure_partitions_range(date, date), apply_retention() from public;
grant execute on function ensure_partitions(int, int), ensure_partitions_range(date, date), apply_retention() to historian_app;
