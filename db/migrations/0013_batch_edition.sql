-- TrueBatch editions (gap found 5 Dec): batch context, CPV, golden batch and soft sensors for capsule and injectable
-- batches too, not only tablets. The historian reads the same four views (equipment_use_v1, batch_fact_v1,
-- material_use_v1, reading_v1) from every linked TrueBatch edition, each its own product and database:
-- truebatch (Tablets), truebatch_capsules, truebatch_injectables. A batch keeps the edition it came from, so its lots,
-- release state and limits are read from that edition. Batches from a machine's batch-id tag have none.
alter table batches add column edition text
  check (edition in ('truebatch', 'truebatch_capsules', 'truebatch_injectables'));

-- Every TrueBatch batch so far came from TrueBatch Tablets (the only edition read before).
update batches set edition = 'truebatch' where source = 'truebatch' and edition is null;

-- An existing batch whose edition was not known yet gets it (never changed once set: see server/context.ts).
grant update (edition) on batches to historian_app;

-- The published batches say their edition (new LAST column; nothing renamed or removed).
create or replace view report.batch_v1 with (security_barrier) as
select b.id as batch_ref, m.item_id as equipment_id, b.batch_no, coalesce(pm.master_code, b.product) as product, b.start_ts, b.end_ts, b.source,
  now() as read_at, coalesce(b.end_ts, now()) as data_as_of,
  b.product as machine_product_code,
  b.edition
from batches b join machines m on m.id = b.machine_id
left join product_code_map pm on pm.machine_code = b.product;
