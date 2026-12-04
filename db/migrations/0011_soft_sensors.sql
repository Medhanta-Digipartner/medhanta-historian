-- Historian upgrade phase 4 (owner 4 Dec 2026): C6 soft sensors.
-- A soft sensor predicts a lab result of a batch (tablet hardness, dissolution, assay, LOD ...) from its process tags,
-- learnt from paired history (LIMS result_v1 or TrueBatch reading_v1 read live; on a DEMO installation, simulated lab
-- results). It is a model like the others: versioned JSON in models (kind 'soft'), used only after a signed approval.
-- ADVISORY ONLY: every prediction is "predicted, not a release result"; nothing here is published for release.

alter table models drop constraint models_kind_check;
alter table models add constraint models_kind_check check (kind in ('mspc', 'golden', 'importance', 'pdm', 'soft'));
alter table findings drop constraint findings_kind_check;
alter table findings add constraint findings_kind_check check (kind in ('anomaly', 'pdm', 'golden', 'excursion', 'soft'));

-- DEMO ONLY: simulated lab results of the simulated press's batches (sim/lab.py physics, server/demolab.ts), made by
-- the demo seed on a demo installation (HISTORIAN_DEMO=1) only. Never plant data. Insert-only.
create table demo_lab_results (
  id bigint generated always as identity primary key,
  batch_id bigint not null references batches(id),
  test_key text not null check (test_key ~ '^[a-z][a-z0-9_]{1,40}$'),
  test_name text not null,
  value double precision not null,
  unit text not null default '',
  limit_text text not null default '',
  made_at timestamptz not null default now(),
  unique (batch_id, test_key)
);
create trigger demo_lab_results_insert_only before update or delete on demo_lab_results for each row execute function refuse_change();

-- The latest prediction of an approved soft sensor for a batch: refreshed while the batch runs, then kept as final
-- (with the model version that made it) once the batch has ended. The lab result is read live beside it.
create table soft_predictions (
  id bigint generated always as identity primary key,
  model_id bigint not null references models(id),
  batch_id bigint not null references batches(id),
  at timestamptz not null default now(),
  minutes integer not null,                         -- running minutes of the batch the prediction used
  pred double precision not null,
  lo double precision not null,
  hi double precision not null,
  status text check (status in ('in', 'near', 'out')),   -- against the spec on the model; null: no spec
  inside boolean not null,                          -- inside the training range (T² and SPE under their 99 % limits)
  final boolean not null default false,
  detail jsonb not null default '{}',
  unique (model_id, batch_id)
);
create index soft_predictions_batch on soft_predictions (batch_id);
create function soft_prediction_final() returns trigger language plpgsql as $$
begin
  if old.final then raise exception 'a final soft-sensor prediction never changes'; end if;
  return new;
end $$;
create trigger soft_predictions_final before update on soft_predictions for each row execute function soft_prediction_final();

grant select, insert on demo_lab_results, soft_predictions to historian_app;
grant update (at, minutes, pred, lo, hi, status, inside, final, detail) on soft_predictions to historian_app;
grant usage on all sequences in schema public to historian_app;

-- Soft-sensor findings stay inside the historian: a prediction is never a release result, so it is not published to
-- other products (same columns as before; only the soft rows are left out).
create or replace view report.finding_v1 with (security_barrier) as
select f.id as finding_id, m.item_id as equipment_id, f.kind, f.severity, f.title, f.start_ts, f.last_ts, f.closed_at,
  (f.detail->>'rul_days')::double precision as remaining_days, now() as read_at, f.last_ts as data_as_of,
  (select b.batch_no from batches b where b.machine_id = f.machine_id and b.start_ts <= f.start_ts and (b.end_ts is null or b.end_ts > f.start_ts)
    order by (b.source = 'truebatch') desc, b.start_ts desc limit 1) as batch_number
from findings f join machines m on m.id = f.machine_id
where f.kind <> 'soft';
revoke all on report.finding_v1 from public;
