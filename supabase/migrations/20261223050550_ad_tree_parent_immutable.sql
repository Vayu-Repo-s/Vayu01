-- Migration 15: an ad's place in the Meta tree never changes.
--
-- Imports and syncs upsert on (workspace_id, meta_*_id), so without a guard the
-- later of two concurrent writers could move a campaign to another ad account,
-- or an ad set or ad to another parent, and take its metric history and editor
-- links along. The API checks this before writing, but only the database can
-- close the gap between that check and the write: ON CONFLICT DO UPDATE waits
-- for the other writer's row lock, then runs these triggers on the committed row.
--
-- Upserts that keep the same parent never fire them. The guard applies to every
-- role, service_role included. workspace_id needs no trigger of its own: the
-- composite foreign keys tie it to the parent.

create function private.ad_tree_guard_parent()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'The parent of a row in % cannot change.', tg_table_name
    using errcode = 'check_violation', hint = 'ad_parent_immutable';
end;
$$;

revoke all on function private.ad_tree_guard_parent() from public, anon, authenticated;

create trigger campaigns_guard_parent
  before update on public.campaigns
  for each row
  when (new.connection_id is distinct from old.connection_id)
  execute function private.ad_tree_guard_parent();

create trigger ad_sets_guard_parent
  before update on public.ad_sets
  for each row
  when (new.campaign_id is distinct from old.campaign_id)
  execute function private.ad_tree_guard_parent();

create trigger ads_guard_parent
  before update on public.ads
  for each row
  when (new.campaign_id is distinct from old.campaign_id or new.ad_set_id is distinct from old.ad_set_id)
  execute function private.ad_tree_guard_parent();
