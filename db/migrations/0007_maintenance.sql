-- Predictive maintenance recommendations (owner 29 Nov: "it should recommend predictive maintenance").
-- A wear watch that is degrading gives ONE open recommendation: what to do (from the failure-mode library), by when,
-- priority, why (the evidence) and the effect if ignored. People plan it, mark it done (optionally a part change, which
-- restarts the wear trend) or dismiss it with a reason. Every change is audited. Published for LEAD (work orders later).

-- Failure-mode library: what to do for a kind of wear. Engineers edit it (audited); each edit is a new version.
create table failure_modes (
  key text not null check (key ~ '^[a-z][a-z0-9_]{1,30}$'),
  version int not null,
  name text not null check (length(trim(name)) between 2 and 80),
  action text not null check (length(trim(action)) between 5 and 500),     -- what to do
  checks text not null default '',                                         -- what to check while at it
  effect text not null default '',                                         -- what happens if ignored
  repair_hours double precision not null default 4 check (repair_hours > 0 and repair_hours <= 720),   -- unplanned stop if it fails
  active boolean not null default true,
  created_at timestamptz not null default now(),
  created_by_name text not null,
  primary key (key, version)
);
create trigger failure_modes_insert_only before update or delete on failure_modes for each row execute function refuse_change();
create view current_failure_modes as select distinct on (key) * from failure_modes order by key, version desc;

insert into failure_modes (key, version, name, action, checks, effect, repair_hours, created_by_name) values
 ('bearing', 1, 'Pump / motor bearing wear', 'Replace the drive-end bearing.', 'Check shaft alignment and lubrication; check the non-drive-end bearing too.',
  'Bearing seizure: the pump trips, the purified-water loop stops circulating and the loop needs re-sanitisation before use.', 8, 'standard library'),
 ('punch', 1, 'Punch and die wear (tablet press)', 'Inspect, polish or replace the upper and lower punches and the dies of the turret.', 'Check punch-tip lubrication and the cam track.',
  'Sticking and capping, rejected tablets and an unplanned stop for tooling change mid-batch.', 6, 'standard library'),
 ('filter', 1, 'Filter loading (AHU)', 'Replace the pre-filter / fine filter.', 'Check the HEPA filter differential pressure after the change.',
  'Airflow falls, room pressure cascade is lost: an environmental excursion and a possible deviation.', 3, 'standard library'),
 ('cavitation', 1, 'Pump cavitation', 'Check the suction strainer, the NPSH and the suction valve position.', 'Check the tank level and the inlet pipework for air.',
  'Impeller erosion and loss of flow in the loop.', 4, 'standard library'),
 ('generic', 1, 'Wear (general)', 'Inspect the component that drives this signal and plan its replacement.', '', 'An unplanned stop when it fails.', 4, 'standard library');

create table maintenance_recs (
  id bigint generated always as identity primary key,
  machine_id bigint not null references machines(id),
  model_id bigint not null references models(id),                 -- the wear watch
  mode_key text not null,
  mode_version int not null,
  status text not null default 'open' check (status in ('open', 'planned', 'done', 'dismissed', 'resolved')),
  priority text not null check (priority in ('low', 'medium', 'high', 'urgent')),
  due_date date not null,
  evidence jsonb not null,                                          -- signal, value, baseline, threshold, %, onset, RUL range
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  planned_for date, planned_by_name text, assignee text,
  closed_at timestamptz, closed_by_name text, close_note text,
  part_changed boolean not null default false
);
create unique index maintenance_one_open_per_watch on maintenance_recs (model_id) where status in ('open', 'planned');

-- A part change marks where a wear trend starts again (from "Done" with part change).
create table maintenance_events (
  id bigint generated always as identity primary key,
  machine_id bigint not null references machines(id),
  model_id bigint references models(id),
  at timestamptz not null,
  kind text not null check (kind in ('part_change')),
  note text not null,
  by_name text not null,
  created_at timestamptz not null default now()
);
create trigger maintenance_events_insert_only before update or delete on maintenance_events for each row execute function refuse_change();

grant select, insert on failure_modes, maintenance_recs, maintenance_events to historian_app;
grant select on current_failure_modes to historian_app;
grant update (status, priority, due_date, evidence, updated_at, planned_for, planned_by_name, assignee, closed_at, closed_by_name, close_note, part_changed, mode_key, mode_version)
  on maintenance_recs to historian_app;

create or replace view report.maintenance_recommendation_v1 with (security_barrier) as
select r.id as recommendation_id, m.item_id as equipment_id, f.name as failure_mode, f.action, f.checks, r.priority, r.due_date, r.status,
  r.planned_for, r.assignee, r.evidence->>'signal' as signal, (r.evidence->>'rul_days')::double precision as remaining_days,
  r.created_at, r.closed_at, r.close_note, r.part_changed, now() as read_at, r.updated_at as data_as_of
from maintenance_recs r join machines m on m.id = r.machine_id
join failure_modes f on f.key = r.mode_key and f.version = r.mode_version;
revoke all on report.maintenance_recommendation_v1 from public;
