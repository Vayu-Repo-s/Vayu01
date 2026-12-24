-- pgTAP: migration 20261223050550_ad_tree_parent_immutable.
--   - an upsert or update that keeps the parent works, as service_role too;
--   - no role can move a campaign to another ad account, or an ad set or ad to
--     another parent, and a refused upsert changes nothing;
--   - deleting a parent still cascades, and clients can't call the guard.
-- Two-session races: supabase/tests/races/ad_tree_parent.sh.
begin;
create extension if not exists pgtap with schema extensions;
select plan(18);

-- 'SQLSTATE:HINT' of the error a statement raises, or NULL when it succeeds.
create function pg_temp.error_hint(stmt text)
returns text language plpgsql as $$
declare
  v_state text;
  v_hint  text;
begin
  execute stmt;
  return null;
exception when others then
  get stacked diagnostics v_state = returned_sqlstate, v_hint = pg_exception_hint;
  return v_state || ':' || coalesce(v_hint, '');
end;
$$;

-- One workspace, two ad accounts. Account 1: campaigns 1 and 2, sets 11 and 12, ad 101.
insert into public.workspaces (id, name) overriding system value values (970001, 'W');
insert into public.meta_connections (id, workspace_id, ad_account_id) overriding system value
  values (970001, 970001, 'act_1'), (970002, 970001, 'act_2');
insert into public.campaigns (id, workspace_id, connection_id, meta_campaign_id, name) overriding system value
  values (970001, 970001, 970001, '1', 'C1'), (970002, 970001, 970001, '2', 'C2');
insert into public.ad_sets (id, workspace_id, campaign_id, meta_adset_id, name) overriding system value
  values (970011, 970001, 970001, '11', 'S1'), (970012, 970001, 970001, '12', 'S2'), (970021, 970001, 970002, '21', 'S3');
insert into public.ads (id, workspace_id, campaign_id, ad_set_id, meta_ad_id, name) overriding system value
  values (970101, 970001, 970001, 970011, '101', 'A1');
insert into public.ad_daily_metrics (workspace_id, ad_id, date, spend) values (970001, 970101, '2026-12-01', 5);

set local role service_role;

-- Same parent: the upserts the importer and sync send still work.
select is(pg_temp.error_hint($$insert into public.campaigns (workspace_id, connection_id, meta_campaign_id, name)
  values (970001, 970001, '1', 'C1 new') on conflict (workspace_id, meta_campaign_id)
  do update set connection_id = excluded.connection_id, name = excluded.name$$), null, 'same-account campaign upsert works');
select is(pg_temp.error_hint($$insert into public.ad_sets (workspace_id, campaign_id, meta_adset_id, name)
  values (970001, 970001, '11', 'S1 new') on conflict (workspace_id, meta_adset_id)
  do update set campaign_id = excluded.campaign_id, name = excluded.name$$), null, 'same-campaign ad set upsert works');
select is(pg_temp.error_hint($$insert into public.ads (workspace_id, campaign_id, ad_set_id, meta_ad_id, name)
  values (970001, 970001, 970011, '101', 'A1 new') on conflict (workspace_id, meta_ad_id)
  do update set campaign_id = excluded.campaign_id, ad_set_id = excluded.ad_set_id, name = excluded.name$$), null, 'same-parent ad upsert works');
select is((select name from public.campaigns where id = 970001), 'C1 new', 'the campaign was renamed');
select is((select name from public.ad_sets where id = 970011), 'S1 new', 'the ad set was renamed');
select is((select name from public.ads where id = 970101), 'A1 new', 'the ad was renamed');

-- Another parent: refused, for upserts and plain updates.
select is(pg_temp.error_hint($$insert into public.campaigns (workspace_id, connection_id, meta_campaign_id, name)
  values (970001, 970001, '3', 'New'), (970001, 970002, '1', 'Moved') on conflict (workspace_id, meta_campaign_id)
  do update set connection_id = excluded.connection_id, name = excluded.name$$), '23514:ad_parent_immutable', 'a campaign cannot move to another ad account');
select is(pg_temp.error_hint($$insert into public.ad_sets (workspace_id, campaign_id, meta_adset_id, name)
  values (970001, 970002, '12', 'Moved') on conflict (workspace_id, meta_adset_id)
  do update set campaign_id = excluded.campaign_id, name = excluded.name$$), '23514:ad_parent_immutable', 'an ad set cannot move to another campaign');
select is(pg_temp.error_hint($$insert into public.ads (workspace_id, campaign_id, ad_set_id, meta_ad_id, name)
  values (970001, 970001, 970012, '101', 'Moved') on conflict (workspace_id, meta_ad_id)
  do update set campaign_id = excluded.campaign_id, ad_set_id = excluded.ad_set_id, name = excluded.name$$), '23514:ad_parent_immutable', 'an ad cannot move to another ad set');
select is(pg_temp.error_hint($$update public.ads set campaign_id = 970002, ad_set_id = 970021 where id = 970101$$),
  '23514:ad_parent_immutable', 'an ad cannot move to another campaign');

reset role;
select is(pg_temp.error_hint($$update public.campaigns set connection_id = 970002 where id = 970001$$),
  '23514:ad_parent_immutable', 'the table owner is refused too');

select is((select connection_id || ':' || name from public.campaigns where id = 970001), '970001:C1 new', 'the refused campaign is unchanged');
select is((select count(*) from public.campaigns where workspace_id = 970001), 2::bigint, 'a refused batch saves none of its rows');
select is((select campaign_id || ':' || name from public.ad_sets where id = 970012), '970001:S2', 'the refused ad set is unchanged');
select is((select campaign_id || ':' || ad_set_id || ':' || name from public.ads where id = 970101), '970001:970011:A1 new', 'the refused ad is unchanged');

select ok(not has_function_privilege('authenticated', 'private.ad_tree_guard_parent()', 'execute'), 'authenticated cannot call the guard');
select ok(not has_function_privilege('anon', 'private.ad_tree_guard_parent()', 'execute'), 'anon cannot call the guard');

delete from public.meta_connections where id = 970001;
select is((select count(*) from public.ad_daily_metrics where ad_id = 970101), 0::bigint, 'deleting the ad account still cascades');

select * from finish();
rollback;
