-- Historian upgrade phase 1 (part B): a light asset hierarchy over master data, and signed/versioned derived-tag
-- formulas for GMP-bearing calculated tags. Self-contained: no new published view, no cross-product read. The asset
-- tree is a read/display model (site -> area -> line -> machine -> component), pulled not typed: a machine node maps to
-- a historian machine (which is a master-data item); areas and lines are the only typed grouping. Every change is
-- audited like other config; a GMP-bearing derived-tag formula change is e-signed (reuse historian.limit.sign).

-- Asset nodes. Only a machine node carries a machine_id (the id map to master data); site/area/line/component group.
create table asset_nodes (
  id bigint generated always as identity primary key,
  parent_id bigint references asset_nodes(id),
  kind text not null check (kind in ('site', 'area', 'line', 'machine', 'component')),
  machine_id bigint references machines(id),
  label text not null check (length(trim(label)) between 1 and 80),
  sort int not null default 0,
  version int not null default 1,
  created_at timestamptz not null default now(),
  created_by bigint references users(id),
  -- only a machine node names a machine; the others are grouping/labels
  check ((kind = 'machine') = (machine_id is not null)),
  -- a node is not its own parent (deeper cycles are refused in the app)
  check (parent_id is null or parent_id <> id)
);
-- one historian machine appears at most once in the tree
create unique index asset_nodes_machine_once on asset_nodes (machine_id) where machine_id is not null;
create index asset_nodes_parent on asset_nodes (parent_id);

-- A tag may be scoped to an asset node (an asset-scoped derived tag on a line/component), beyond its machine.
alter table tags add column asset_node_id bigint references asset_nodes(id);
-- A critical process parameter (CPP): marks a tag whose formula/limits are GMP-bearing (feeds CPV later). A derived
-- tag that is a CPP, or that has signed limits, needs an e-signature to change its formula.
alter table tags add column cpp boolean not null default false;
-- The master spec test this tag maps to (LIMS test_key), used by the CPV programme in a later phase. Information only now.
alter table tags add column spec_test_key text;

-- Signed/versioned history of a GMP-bearing derived tag's formula (insert-only). The live expression stays on
-- tags.expression; this records who changed it to what, with the signature and reason. Plain engineering calc tags are
-- audited but not versioned here.
create table derived_tag_versions (
  tag_id integer not null references tags(id),
  version integer not null,
  expression text not null,
  signature_id bigint references signatures(id),
  reason text,
  created_at timestamptz not null default now(),
  created_by_name text not null,
  primary key (tag_id, version)
);
create trigger derived_tag_versions_insert_only before update or delete on derived_tag_versions for each row execute function refuse_change();

-- Grants: the app login gets what it needs, table by table (default privileges were revoked in 0001).
grant select, insert on asset_nodes, derived_tag_versions to historian_app;
grant update (parent_id, kind, machine_id, label, sort, version) on asset_nodes to historian_app;
grant update (asset_node_id, cpp, spec_test_key) on tags to historian_app;
grant usage on all sequences in schema public to historian_app;
