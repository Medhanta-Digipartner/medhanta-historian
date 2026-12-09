-- Auditor views, round 3 ("tag coding", 1.28.44): report.tag_v1 says what the Historian itself stores about each tag,
-- so an auditor reads the limits and grouping of a tag without opening Set-up. New LAST columns only (nothing renamed,
-- removed or retyped):
--   area, line         the labels of the nearest 'area' and 'line' nodes above the tag in the asset tree (the tag's own
--                      asset node if it has one, else its machine's node); null without an asset model. The Historian
--                      keeps no room code or room grade (master data does, by the machine's equipment_id).
--   cpp                the tag is marked a critical process parameter.
--   spec_key           the master spec test key the tag maps to (the same name as cpv_parameter_v1.spec_key).
--   alert_lo, alert_hi, action_lo, action_hi, limit_delay_s, limit_version
--                      the limits in use: the newest version approved with an e-signature (unsigned versions are not used
--                      for alarms, so they are not published); null when the tag has no signed limits.
--   limit_signed_by, limit_signed_at
--                      who approved that limit version (printed name) and when.
-- data_as_of also moves with a newly signed limit version.
-- Not stored in the Historian, so not published: a measured-quantity code (only the unit and the free description
-- exist), a utility system / loop code (the machine itself is the utility item: equipment_id), the rooms on each side of a
-- differential-pressure tag.
create or replace view report.tag_v1 with (security_barrier) as
select t.id as tag_id, t.name, m.item_id as equipment_id, t.tag_group, t.description, t.unit, t.data_type, t.kind, t.role, t.active,
  now() as read_at, greatest(t.created_at, s.signed_at) as data_as_of,
  g.area, g.line, t.cpp, t.spec_test_key as spec_key,
  l.alert_lo, l.alert_hi, l.action_lo, l.action_hi, l.delay_s as limit_delay_s, l.version as limit_version,
  s.signer_name as limit_signed_by, s.signed_at as limit_signed_at
from tags t
left join machines m on m.id = t.machine_id
left join signed_limits l on l.tag_id = t.id
left join signatures s on s.id = l.signature_id
left join lateral (
  with recursive climb as (
    select n.parent_id, n.kind, n.label, 0 as depth from asset_nodes n
    where n.id = coalesce(t.asset_node_id, (select x.id from asset_nodes x where x.machine_id = t.machine_id))
    union all
    select p.parent_id, p.kind, p.label, c.depth + 1 from climb c join asset_nodes p on p.id = c.parent_id where c.depth < 20
  )
  select (array_agg(c.label order by c.depth) filter (where c.kind = 'area'))[1] as area,
         (array_agg(c.label order by c.depth) filter (where c.kind = 'line'))[1] as line
  from climb c
) g on true;
