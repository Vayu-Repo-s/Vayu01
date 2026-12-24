-- pgTAP: migration 20261222194722_workspace_creation_grants, several workspaces
-- per login (its creation grants were removed by Migration 26).
--   - one login with a different role in each workspace: roles never mix,
--     editors see no money, and nothing crosses to another brand;
--   - tenant hardening: no direct membership writes, workspace_id is fixed.
begin;
create extension if not exists pgtap with schema extensions;
select plan(29);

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
create function pg_temp.error_code(stmt text)
returns text language sql as $$ select split_part(pg_temp.error_hint(stmt), ':', 1) $$;
-- Rows a DML statement touched, under the current role and RLS.
create function pg_temp.affected(stmt text)
returns bigint language plpgsql as $$
declare n bigint;
begin
  execute stmt;
  get diagnostics n = row_count;
  return n;
end;
$$;
create function pg_temp.sign_in(p_user text)
returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;
grant execute on function pg_temp.error_hint(text), pg_temp.error_code(text), pg_temp.affected(text), pg_temp.sign_in(text)
  to authenticated, service_role, anon;

-- Start from an empty database (rolled back at the end).
delete from public.workspaces;

insert into auth.users (id, email, email_confirmed_at) values
  ('00000000-0000-4000-8000-000000960001', 'first@example.test', now()),
  ('00000000-0000-4000-8000-000000960002', 'multi@example.test', now()),
  ('00000000-0000-4000-8000-000000960003', 'other@example.test', now());

create temp table made (name text primary key, id bigint);
grant select, insert on made to authenticated, service_role;

set local role service_role;
insert into made values
  ('first', public.create_free_workspace('00000000-0000-4000-8000-000000960001', 'First')),
  ('a', public.create_free_workspace('00000000-0000-4000-8000-000000960002', 'Brand A'));
reset role;

-- ===========================================================================
-- 1. One login, a different role in each workspace
--    multi: owner of A, editor in B, admin of C, nothing in D.
-- ===========================================================================
insert into public.workspaces (id, name) overriding system value values (960020, 'B'), (960030, 'C'), (960040, 'D');
insert into public.workspace_members (workspace_id, user_id, role) values
  (960020, '00000000-0000-4000-8000-000000960003', 'owner'),
  (960020, '00000000-0000-4000-8000-000000960002', 'editor'),
  (960030, '00000000-0000-4000-8000-000000960002', 'admin'),
  (960040, '00000000-0000-4000-8000-000000960003', 'owner');
insert into public.editors (id, workspace_id, user_id, display_name) overriding system value values
  (960021, 960020, '00000000-0000-4000-8000-000000960002', 'Multi'),
  (960022, 960020, null, 'Colleague'),
  (960031, 960030, null, 'C editor'),
  -- A stale profile in a workspace the login doesn't belong to.
  (960041, 960040, '00000000-0000-4000-8000-000000960002', 'Stale');
insert into public.products (id, workspace_id, name) overriding system value values
  (960023, 960020, 'B product'), (960033, 960030, 'C product');
-- The same Meta account, campaign and ad ids in B, C and D: brands may share an ad account.
insert into public.meta_connections (id, workspace_id, ad_account_id, currency) overriding system value
  select w, w, 'act_96', 'USD' from unnest(array[960020, 960030, 960040]) w;
insert into public.campaigns (id, workspace_id, connection_id, meta_campaign_id, name) overriding system value
  select w, w, w, '96', 'Campaign' from unnest(array[960020, 960030, 960040]) w;
insert into public.ad_sets (id, workspace_id, campaign_id, meta_adset_id, name) overriding system value
  select w, w, w, '96', 'Set' from unnest(array[960020, 960030, 960040]) w;
insert into public.ads (id, workspace_id, campaign_id, ad_set_id, meta_ad_id, name) overriding system value
  select w, w, w, w, '96', 'Ad' from unnest(array[960020, 960030, 960040]) w;
insert into public.ad_daily_metrics (workspace_id, ad_id, date, spend, impressions, purchase_value)
  select w, w, '2026-11-01', 100, 1000, 300 from unnest(array[960020, 960030, 960040]) w;

select pg_temp.sign_in('00000000-0000-4000-8000-000000960002');
set local role authenticated;
select results_eq('select workspace_id, role::text from public.workspace_members where user_id = auth.uid() and workspace_id >= 960000 order by 1',
  $$values (960020::bigint, 'editor'), (960030::bigint, 'admin')$$, 'roles are independent per workspace');
select results_eq('select id from public.workspaces where id >= 960000 order by 1', array[960020, 960030]::bigint[], 'only their workspaces are visible');
select results_eq('select distinct workspace_id from public.ad_daily_metrics', array[960030]::bigint[],
  'money is readable only where they manage, never where they are an editor');
select is(pg_temp.error_code($$select public.get_owner_scoreboard(960020, '2026-11-01', '2026-11-02')$$), '42501',
  'owning one workspace gives no scoreboard in the one they edit for');
select is(pg_temp.error_code($$select public.get_owner_editor_detail(960030, 960022, '2026-11-01', '2026-11-02')$$), 'P0002',
  'an editor id of one workspace isn''t found through another');
select lives_ok($$select public.get_owner_scoreboard(960030, '2026-11-01', '2026-11-02')$$, 'their own scoreboard works');
select ok(public.get_my_editor_performance(960020, '2026-11-01', '2026-11-02')::text !~* 'spend|roas|purchase_value|currency',
  'the editor view of B has no money');
select is(pg_temp.error_code($$select public.get_my_editor_performance(960040, '2026-11-01', '2026-11-02')$$), '42501',
  'a profile without membership gives nothing');
select is(pg_temp.error_code($$select public.get_workspace_leaderboard(960040, '2026-11-01', '2026-11-02')$$), 'P0002', 'no leaderboard of D');
select results_eq('select id from public.editors where id >= 960000 order by 1', array[960021, 960031]::bigint[],
  'their own profile in B, the roster in C, nothing in D');
select results_eq('select id from public.products where id >= 960000', array[960033]::bigint[], 'no product targets of B');
select is((select count(*)::int from public.meta_connections where workspace_id <> 960030), 0, 'connections only where they manage');
select is(pg_temp.error_code($$select public.set_meta_token(960020, 'xxxxxxxxxxxxxxxxxxxxxxxx')$$), '42501', 'no token write in B');
select is(pg_temp.error_code('select public.get_meta_token(960030)'), '42501', 'nor any token read');
select is(pg_temp.error_hint('select public.rotate_workspace_join_code(960020)'), 'P0002:workspace_not_found', 'no join code of B');
select is(pg_temp.error_hint($$select public.create_workspace_invite(960020, 'x@example.test', 'editor')$$), 'P0002:workspace_not_found', 'no invites to B');
select is(pg_temp.error_hint($$select public.create_workspace_invite(960030, 'x@example.test', 'admin')$$), '42501:invite_owner_only',
  'admin of C stays admin there, although owner of A');
-- Realtime: the receive policy on realtime.messages uses exactly this list.
select ok((select array_agg('workspace:' || w) from private.user_workspace_ids() w) @> array['workspace:960020', 'workspace:960030']
  and not (select array_agg('workspace:' || w) from private.user_workspace_ids() w) @> array['workspace:960040'],
  'Realtime topics are limited to their workspaces');

-- ===========================================================================
-- 2. Tenant hardening
-- ===========================================================================
select is(pg_temp.error_code(format('insert into public.workspace_members (workspace_id, user_id, role) values (%s, %L, %L)',
    (select id from made where name = 'a'), '00000000-0000-4000-8000-000000960003', 'editor')),
  '42501', 'an owner can''t add someone without their acceptance');
select is(pg_temp.error_code($$update public.workspace_members set user_id = '00000000-0000-4000-8000-000000960001' where workspace_id = 960020$$),
  '42501', 'nor reassign a membership');
select is(pg_temp.error_hint(format('update public.editors set workspace_id = %s where id = 960031', (select id from made where name = 'a'))),
  '23514:workspace_immutable', 'an editor can''t move between two brands of one manager');
select is(pg_temp.error_hint(format('update public.products set workspace_id = %s where id = 960033', (select id from made where name = 'a'))),
  '23514:workspace_immutable', 'nor a product');
select is(pg_temp.error_hint('update public.workspace_settings set workspace_id = 960040 where workspace_id = 960030'),
  '23514:workspace_immutable', 'nor the settings');
select is(pg_temp.affected($$update public.editors set display_name = 'Renamed' where id = 960031$$), 1::bigint, 'ordinary edits still work');
reset role;

select pg_temp.sign_in('00000000-0000-4000-8000-000000960003');
set local role authenticated;
select is(pg_temp.affected($$update public.workspace_members set role = 'admin' where workspace_id = 960020 and user_id = '00000000-0000-4000-8000-000000960002'$$),
  1::bigint, 'an owner still changes roles in their own workspace');
select is(pg_temp.affected($$update public.workspace_members set role = 'editor' where workspace_id = 960030$$), 0::bigint, 'but not in another');
select is(pg_temp.affected($$delete from public.workspace_members where workspace_id = 960020 and user_id = '00000000-0000-4000-8000-000000960002'$$),
  1::bigint, 'and still removes members');
reset role;

select pg_temp.sign_in('00000000-0000-4000-8000-000000960002');
set local role authenticated;
select is((select count(*)::int from public.workspaces where id = 960020), 0, 'a removed member loses that workspace at once');
select is((select count(*)::int from public.workspaces where id = 960030), 1, 'and keeps the others');
reset role;

select * from finish();
rollback;
