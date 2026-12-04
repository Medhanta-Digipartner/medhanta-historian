-- R10-5 (screen check 1.28.30): published views carry the MASTER-DATA product code. A machine may send its own product
-- code (e.g. PARA500); the installation maps it to the master code (HISTORIAN_PRODUCT_CODES="PARA500=FG-PCM500,...").
-- The app writes that map into app_settings ('product_codes') at start, so the views can apply it. Readers (QMS PQR,
-- Deviations) match by the master code; the machine's own code is kept in a new LAST column machine_product_code.
-- Columns are only added at the end; nothing is renamed or removed.

-- The map as rows: machine code -> master code (first pair wins for a machine code).
create view product_code_map as
select distinct on (machine_code) machine_code, master_code
from (select trim(split_part(p, '=', 1)) as machine_code, trim(split_part(p, '=', 2)) as master_code, o
      from app_settings s cross join lateral unnest(string_to_array(s.value, ',')) with ordinality as u(p, o)
      where s.key = 'product_codes') x
where machine_code <> '' and master_code <> ''
order by machine_code, o;
grant select on product_code_map to historian_app;

create or replace view report.cpv_parameter_v1 with (security_barrier) as
select c.id as parameter_row_id, coalesce(pm.master_code, c.product) as product_code, c.batch_no as batch_number, m.item_id as equipment_id, t.name as tag, t.unit,
  t.spec_test_key as spec_key, c.start_ts as batch_start, c.end_ts as batch_end, c.n, c.avg, c.min, c.max, c.sd, c.bad_n,
  c.valid_lo, c.valid_hi, c.valid_source, c.valid_ref, c.outside_s as outside_seconds, c.in_range,
  now() as read_at, c.computed_at as data_as_of,
  c.product as machine_product_code
from cpv_parameters c join tags t on t.id = c.tag_id join machines m on m.id = c.machine_id
left join product_code_map pm on pm.machine_code = c.product;

create or replace view report.cpv_report_v1 with (security_barrier) as
select r.id as report_id, coalesce(pm.master_code, r.product) as product_code, r.product_name, r.period_from, r.period_to, r.conclusion, r.summary,
  r.approved_by_name as approved_by, r.approved_at, 'in-process parameters (historian)'::text as scope,
  now() as read_at, r.approved_at as data_as_of,
  r.product as machine_product_code
from cpv_reports r
left join product_code_map pm on pm.machine_code = r.product;

create or replace view report.deviation_note_v1 with (security_barrier) as
select n.id as note_id, 'historian:note:' || n.id as source_ref, n.batch_no as batch_number, coalesce(pm.master_code, nullif(n.product, '')) as product_code,
  n.step, n.note, null::text as reference, null::text as status, n.noted_at, now() as read_at,
  greatest(n.last_at, n.decided_at) as data_as_of, n.decision,
  case when n.decision = 'sent' then n.decided_at end as sent_at,
  m.item_id as equipment_id, nullif(n.equipment_code, '') as equipment_code, n.title, n.event_at, n.last_at, n.events, n.source as kind,
  (select s.value from app_settings s where s.key = 'public_url') || '/#/snapshot/' || n.id as trend_url,
  n.decided_by_name as sent_by,
  nullif(n.product, '') as machine_product_code
from deviation_notes n join machines m on m.id = n.machine_id
left join product_code_map pm on pm.machine_code = n.product;

create or replace view report.batch_v1 with (security_barrier) as
select b.id as batch_ref, m.item_id as equipment_id, b.batch_no, coalesce(pm.master_code, b.product) as product, b.start_ts, b.end_ts, b.source,
  now() as read_at, coalesce(b.end_ts, now()) as data_as_of,
  b.product as machine_product_code
from batches b join machines m on m.id = b.machine_id
left join product_code_map pm on pm.machine_code = b.product;

revoke all on report.cpv_parameter_v1, report.cpv_report_v1, report.deviation_note_v1, report.batch_v1 from public;
