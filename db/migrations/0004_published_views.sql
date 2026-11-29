-- Published views (PL-08, recipe step 2): what other Medhanta products may read later through a platform link
-- (RISE: machine state and counts; LEAD: wear warnings; DIVE: excursions). Nobody reads them yet (owner 29 Nov: no
-- links now). security_barrier; read_at and data_as_of; columns may be added, never removed or renamed (else _v2).
-- Machines are given by their master-data item id (equipment_id), as every product refers to equipment.
create schema if not exists report;

-- Tags: what is measured on which machine.
create or replace view report.tag_v1 with (security_barrier) as
select t.id as tag_id, t.name, m.item_id as equipment_id, t.tag_group, t.description, t.unit, t.data_type, t.kind, t.role, t.active,
  now() as read_at, t.created_at as data_as_of
from tags t left join machines m on m.id = t.machine_id;

-- Hourly summaries of every tag (good values only): mean, min, max, count. Raw values stay inside the historian.
create or replace view report.tag_hourly_v1 with (security_barrier) as
select r.tag_id, t.name, m.item_id as equipment_id, r.bucket as hour, r.avg, r.min, r.max, r.n, r.bad_n,
  now() as read_at, r.bucket + interval '1 hour' as data_as_of
from rollup_1h r join tags t on t.id = r.tag_id left join machines m on m.id = t.machine_id;

-- Excursions (alarms) with the signed limit they broke and their acknowledgement.
create or replace view report.excursion_v1 with (security_barrier) as
select a.id as excursion_id, m.item_id as equipment_id, t.name as tag, t.unit, a.level, a.direction, a.limit_value, a.limit_version,
  a.start_ts, a.end_ts, a.worst, k.user_name as acknowledged_by, k.at as acknowledged_at, k.comment as acknowledge_comment,
  now() as read_at, coalesce(a.end_ts, now()) as data_as_of
from alarms a join tags t on t.id = a.tag_id left join machines m on m.id = t.machine_id left join alarm_acks k on k.alarm_id = a.id;

-- ML findings (suggestions for a person): anomaly, wear / remaining life, golden-batch deviation.
create or replace view report.finding_v1 with (security_barrier) as
select f.id as finding_id, m.item_id as equipment_id, f.kind, f.severity, f.title, f.start_ts, f.last_ts, f.closed_at,
  (f.detail->>'rul_days')::double precision as remaining_days, now() as read_at, f.last_ts as data_as_of
from findings f join machines m on m.id = f.machine_id;

-- Batches as the historian sees them (from the machine's batch-id tag).
create or replace view report.batch_v1 with (security_barrier) as
select b.id as batch_ref, m.item_id as equipment_id, b.batch_no, b.product, b.start_ts, b.end_ts, b.source,
  now() as read_at, coalesce(b.end_ts, now()) as data_as_of
from batches b join machines m on m.id = b.machine_id;

revoke all on report.tag_v1, report.tag_hourly_v1, report.excursion_v1, report.finding_v1, report.batch_v1 from public;
