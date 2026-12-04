-- Limits in use: alarms, reports, trends and readings use only limits approved with an e-signature (GMP). An unsigned
-- version (e.g. a demo seed from an older release) shows on Set-up as "not signed, not used for alarms" until QA signs it.
-- In use = the newest SIGNED version of a tag (current_limits keeps the newest version, signed or not, for Set-up).
create view signed_limits as
  select distinct on (tag_id) * from tag_limits where signature_id is not null order by tag_id, version desc;
grant select on signed_limits to historian_app;
