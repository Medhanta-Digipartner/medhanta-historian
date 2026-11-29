-- The partition and retention functions run as the owner (security definer) with a pinned search_path. 0001 pinned
-- it to `public`; pin it to the schema the historian is installed in instead (public on the platform, a test schema
-- in the tests), so the functions always act on this installation's own tables.
do $do$
declare s text := current_schema();
begin
  execute format($f$
    create or replace function ensure_partitions(days_back int default 2, days_ahead int default 3) returns int
    language plpgsql security definer set search_path = %1$I, pg_temp as $b$
    begin
      return ensure_partitions_range(current_date - days_back, current_date + days_ahead);
    end $b$$f$, s);
  execute format($f$
    create or replace function ensure_partitions_range(from_day date, to_day date) returns int
    language plpgsql security definer set search_path = %1$I, pg_temp as $b$
    declare d date; made int := 0; name text;
    begin
      if to_day - from_day > 400 then raise exception 'range too long'; end if;
      for d in select generate_series(from_day, to_day, interval '1 day')::date loop
        name := 'samples_' || to_char(d, 'YYYYMMDD');
        if not exists (select from pg_class where relname = name and relnamespace = %1$L::regnamespace) then
          execute format('create table %%I.%%I partition of %%I.samples for values from (%%L) to (%%L)', %1$L, name, %1$L, d, d + 1);
          made := made + 1;
        end if;
      end loop;
      return made;
    end $b$$f$, s);
  execute format($f$
    create or replace function apply_retention() returns int
    language plpgsql security definer set search_path = %1$I, pg_temp as $b$
    declare r record; keep int; dropped int := 0;
    begin
      select coalesce(max(raw_days), 400) into keep from tags where active;
      for r in select c.relname from pg_inherits i join pg_class c on c.oid = i.inhrelid
               where i.inhparent = (%1$L || '.samples')::regclass and c.relname ~ '^samples_[0-9]{8}$'
                 and to_date(substr(c.relname, 9), 'YYYYMMDD') < current_date - keep loop
        insert into retention_log (what, detail) values ('drop_partition', jsonb_build_object('partition', r.relname, 'keep_days', keep));
        execute format('drop table %%I.%%I', %1$L, r.relname);
        dropped := dropped + 1;
      end loop;
      return dropped;
    end $b$$f$, s);
end $do$;
