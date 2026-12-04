-- Historian upgrade phases 2 and 3 (owner 4 Dec 2026): product links.
--   C1 batch context: batches (and their steps) from TrueBatch's equipment use, beside the batch-id tag path.
--   C3 true golden batch: candidates are QA-released, CoA-approved batches (read live; nothing stored here).
--   A4 continued process verification (CPV) of IN-PROCESS critical process parameters (CPP tags) per batch, against the
--      validated range read from TrueBatch / LIMS (else the signed historian limits); CPV reports approved by e-signature.
--   C2 deviation notes: action excursions and approved-model anomalies become exceptions; a person sends one to
--      Deviations (published in report.deviation_note_v1, same contract as TrueBatch) or closes it with an e-signature.
--   C4 maintenance recommendations get the fields a planned-maintenance reader needs.
-- The historian never writes into another product: it reads their report views and publishes its own.

-- Installation settings the app writes itself (the address people open it at, for links in published views).
create table app_settings (
  key text primary key check (key ~ '^[a-z][a-z0-9_]{1,40}$'),
  value text not null,
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------------------------- C1 batch context
-- Steps of a batch on its machine (TrueBatch: one row per use of the machine, with the step it was used at).
create table batch_steps (
  id bigint generated always as identity primary key,
  batch_id bigint not null references batches(id),
  step text not null,
  step_name text not null default '',
  start_ts timestamptz not null,
  end_ts timestamptz,
  unique (batch_id, step, start_ts)
);
create index batch_steps_batch on batch_steps (batch_id);
create index batches_machine_time on batches (machine_id, start_ts);

-- ---------------------------------------------------------------------------------------------- A4 CPV
-- One row per finished batch x CPP tag: the batch-window statistics and the validated range in force (as read then).
-- Insert-only: a figure that went into a CPV report never changes.
create table cpv_parameters (
  id bigint generated always as identity primary key,
  batch_id bigint not null references batches(id),
  tag_id integer not null references tags(id),
  machine_id bigint not null references machines(id),
  product text not null,
  batch_no text not null,
  start_ts timestamptz not null,
  end_ts timestamptz not null,
  n integer not null,
  avg double precision, min double precision, max double precision, sd double precision,
  bad_n integer not null default 0,
  valid_lo double precision, valid_hi double precision,
  valid_source text not null check (valid_source in ('truebatch', 'lims', 'historian', 'none')),
  valid_ref text not null default '',
  outside_s double precision not null default 0,                 -- time outside the validated range (raw, held values)
  in_range boolean,                                              -- null: no validated range
  computed_at timestamptz not null default now(),
  unique (batch_id, tag_id)
);
create trigger cpv_parameters_insert_only before update or delete on cpv_parameters for each row execute function refuse_change();
create index cpv_parameters_product on cpv_parameters (product, tag_id, start_ts);

-- An approved CPV report (product, period, the CPP tags with their statistics and signals, the conclusion). Made and
-- approved in one e-signature, so every row is signed. Insert-only.
create table cpv_reports (
  id bigint generated always as identity primary key,
  product text not null,
  product_name text not null default '',
  period_from date not null,
  period_to date not null,
  summary jsonb not null,
  conclusion text not null check (length(trim(conclusion)) between 3 and 4000),
  signature_id bigint not null references signatures(id),
  approved_by_name text not null,
  approved_at timestamptz not null default now(),
  check (period_from <= period_to)
);
create trigger cpv_reports_insert_only before update or delete on cpv_reports for each row execute function refuse_change();

-- ---------------------------------------------------------------------------------------------- C2 deviation notes
-- An exception: one note per tag per batch (or per tag per plant day without a batch) for action excursions, one per
-- finding for approved-model anomalies. A person sends it to Deviations or closes it (reason + e-signature).
create table deviation_notes (
  id bigint generated always as identity primary key,
  source text not null check (source in ('alarm', 'anomaly')),
  group_key text not null,
  machine_id bigint not null references machines(id),
  equipment_code text not null default '',                     -- master-data code as at the note (display)
  tag_id integer references tags(id),
  finding_id bigint references findings(id),
  batch_id bigint references batches(id),
  batch_no text,
  product text not null default '',
  step text,
  title text not null,
  note text not null,
  event_at timestamptz not null,
  last_at timestamptz not null,
  events integer not null default 1,
  snapshot jsonb not null,                                       -- the trend around the event, kept with the note
  noted_at timestamptz not null default now(),
  decision text not null default 'open' check (decision in ('open', 'sent', 'closed')),
  decided_at timestamptz,
  decided_by_name text,
  decision_reason text,
  signature_id bigint references signatures(id)
);
create unique index deviation_notes_one_open on deviation_notes (group_key) where decision = 'open';
create unique index deviation_notes_finding_once on deviation_notes (finding_id) where finding_id is not null;
-- Which alarms are in a note (an alarm is in one note only).
create table deviation_note_alarms (
  alarm_id bigint primary key references alarms(id),
  note_id bigint not null references deviation_notes(id)
);
create trigger deviation_note_alarms_insert_only before update or delete on deviation_note_alarms for each row execute function refuse_change();

-- ---------------------------------------------------------------------------------------------- grants
grant select, insert on app_settings, batch_steps, cpv_parameters, cpv_reports, deviation_notes, deviation_note_alarms to historian_app;
grant update (value, updated_at) on app_settings to historian_app;
grant update (end_ts, step_name) on batch_steps to historian_app;
grant update (start_ts) on batches to historian_app;
grant update (last_at, events, snapshot, note, title, decision, decided_at, decided_by_name, decision_reason, signature_id) on deviation_notes to historian_app;
grant usage on all sequences in schema public to historian_app;

-- ---------------------------------------------------------------------------------------------- published views
-- security_barrier; read_at and data_as_of; columns may be added, never removed or renamed (else _v2).

-- A4: each finished batch x in-process CPP: statistics over the batch window and the validated range (QMS PQR reads it).
create or replace view report.cpv_parameter_v1 with (security_barrier) as
select c.id as parameter_row_id, c.product as product_code, c.batch_no as batch_number, m.item_id as equipment_id, t.name as tag, t.unit,
  t.spec_test_key as spec_key, c.start_ts as batch_start, c.end_ts as batch_end, c.n, c.avg, c.min, c.max, c.sd, c.bad_n,
  c.valid_lo, c.valid_hi, c.valid_source, c.valid_ref, c.outside_s as outside_seconds, c.in_range,
  now() as read_at, c.computed_at as data_as_of
from cpv_parameters c join tags t on t.id = c.tag_id join machines m on m.id = c.machine_id;

-- A4: approved CPV reports, the same shape as Operations' cpv_summary_v1 (QMS PQR reads both alike).
create or replace view report.cpv_report_v1 with (security_barrier) as
select r.id as report_id, r.product as product_code, r.product_name, r.period_from, r.period_to, r.conclusion, r.summary,
  r.approved_by_name as approved_by, r.approved_at, 'in-process parameters (historian)'::text as scope,
  now() as read_at, r.approved_at as data_as_of
from cpv_reports r;

-- C2: deviation notes, the contract TrueBatch publishes (Deviations reads rows with sent_at and no reference), plus
-- the equipment, the title and a link to the trend snapshot kept with the note.
create or replace view report.deviation_note_v1 with (security_barrier) as
select n.id as note_id, 'historian:note:' || n.id as source_ref, n.batch_no as batch_number, nullif(n.product, '') as product_code,
  n.step, n.note, null::text as reference, null::text as status, n.noted_at, now() as read_at,
  greatest(n.last_at, n.decided_at) as data_as_of, n.decision,
  case when n.decision = 'sent' then n.decided_at end as sent_at,
  m.item_id as equipment_id, nullif(n.equipment_code, '') as equipment_code, n.title, n.event_at, n.last_at, n.events, n.source as kind,
  (select s.value from app_settings s where s.key = 'public_url') || '/#/snapshot/' || n.id as trend_url,
  n.decided_by_name as sent_by
from deviation_notes n join machines m on m.id = n.machine_id;

-- C4: the recommendation view gets what a planned-maintenance reader needs (columns added at the end).
create or replace view report.maintenance_recommendation_v1 with (security_barrier) as
select r.id as recommendation_id, m.item_id as equipment_id, f.name as failure_mode, f.action, f.checks, r.priority, r.due_date, r.status,
  r.planned_for, r.assignee, r.evidence->>'signal' as signal, (r.evidence->>'rul_days')::double precision as remaining_days,
  r.created_at, r.closed_at, r.close_note, r.part_changed, now() as read_at, r.updated_at as data_as_of,
  'historian:rec:' || r.id as source_ref, f.key as failure_mode_key, f.effect, f.repair_hours,
  (r.evidence->>'value')::double precision as signal_value, (r.evidence->>'baseline')::double precision as signal_baseline,
  (r.evidence->>'threshold')::double precision as signal_threshold, (r.evidence->>'progress_pct')::double precision as progress_pct,
  (r.evidence->'rul_range_days'->>0)::double precision as remaining_days_low, (r.evidence->'rul_range_days'->>1)::double precision as remaining_days_high,
  to_timestamp((r.evidence->>'onset')::double precision) as wear_onset_at, (r.evidence->>'planned_stop')::timestamptz as planned_stop_at,
  r.evidence->>'effect' as effect_estimate,
  (select s.value from app_settings s where s.key = 'public_url') || '/#/m/' || m.item_id as machine_url
from maintenance_recs r join machines m on m.id = r.machine_id
join failure_modes f on f.key = r.mode_key and f.version = r.mode_version;

revoke all on report.cpv_parameter_v1, report.cpv_report_v1, report.deviation_note_v1, report.maintenance_recommendation_v1 from public;

-- C1: excursions and findings say which batch was running on the machine when they started (TrueBatch's first).
create or replace view report.excursion_v1 with (security_barrier) as
select a.id as excursion_id, m.item_id as equipment_id, t.name as tag, t.unit, a.level, a.direction, a.limit_value, a.limit_version,
  a.start_ts, a.end_ts, a.worst, k.user_name as acknowledged_by, k.at as acknowledged_at, k.comment as acknowledge_comment,
  now() as read_at, coalesce(a.end_ts, now()) as data_as_of,
  (select b.batch_no from batches b where b.machine_id = t.machine_id and b.start_ts <= a.start_ts and (b.end_ts is null or b.end_ts > a.start_ts)
    order by (b.source = 'truebatch') desc, b.start_ts desc limit 1) as batch_number
from alarms a join tags t on t.id = a.tag_id left join machines m on m.id = t.machine_id left join alarm_acks k on k.alarm_id = a.id;

create or replace view report.finding_v1 with (security_barrier) as
select f.id as finding_id, m.item_id as equipment_id, f.kind, f.severity, f.title, f.start_ts, f.last_ts, f.closed_at,
  (f.detail->>'rul_days')::double precision as remaining_days, now() as read_at, f.last_ts as data_as_of,
  (select b.batch_no from batches b where b.machine_id = f.machine_id and b.start_ts <= f.start_ts and (b.end_ts is null or b.end_ts > f.start_ts)
    order by (b.source = 'truebatch') desc, b.start_ts desc limit 1) as batch_number
from findings f join machines m on m.id = f.machine_id;

revoke all on report.excursion_v1, report.finding_v1 from public;
