-- pgTAP: migration 20261224082059_access_and_privacy_hardening.
--   - an archived editor loses the whole workspace; an editor without a profile
--     yet, and an Owner or Admin with an archived profile, don't;
--   - remove_workspace_member: who may remove whom, and the profile's unlink;
--   - a workspace keeps an owner, whoever writes, and can still be deleted;
--   - whoever pays for the running plan can't be removed;
--   - the scores an editor sees don't move with revenue, except through the
--     Win Rate they also see; an owner's do.
-- Billing rows: workspace_billing.test.sql. Two-session races:
-- supabase/tests/races/workspace_members.sh.
begin;
create extension if not exists pgtap with schema extensions;
select plan(87);

-- 'SQLSTATE:HINT' of the error a statement raises, or NULL when it succeeds.
create function pg_temp.err(stmt text)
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
-- 98000000N signs in as user N.
create function pg_temp.sign_in(n int)
returns void language sql as $$
  select set_config('request.jwt.claims',
    json_build_object('sub', '00000000-0000-4000-8000-00000098000' || n, 'role', 'authenticated')::text, true);
$$;
-- Every table with a workspace_id the current role may read, and shows rows of W1.
create function pg_temp.visible_tables()
returns text[] language plpgsql as $$
declare
  t     regclass;
  v_any boolean;
  v_out text[] := '{}';
begin
  for t in
    select c.oid::regclass
    from pg_catalog.pg_class c
    join pg_catalog.pg_attribute a on a.attrelid = c.oid and a.attname = 'workspace_id' and not a.attisdropped
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm')
      and has_column_privilege(c.oid, a.attnum, 'select')
    order by c.relname
  loop
    execute format('select exists (select 1 from %s where workspace_id = 980001)', t) into v_any;
    if v_any then v_out := v_out || t::text; end if;
  end loop;
  return v_out;
end;
$$;
grant execute on function pg_temp.err(text), pg_temp.affected(text), pg_temp.sign_in(int), pg_temp.visible_tables()
  to authenticated, anon, service_role;

-- ---------------------------------------------------------------------------
-- Fixtures. W1 980001: 1 owner, 2 admin, 3 Ava and 4 Ben (editors with a
-- profile), 5 an editor without one, 7 a second admin. W2 980002: 6 owner.
-- ---------------------------------------------------------------------------
insert into auth.users (id, email, email_confirmed_at)
select ('00000000-0000-4000-8000-00000098000' || n)::uuid, 'u' || n || '@hardening.test', now() from generate_series(1, 8) n;
insert into public.workspaces (id, name) overriding system value values (980001, 'W1'), (980002, 'W2');
insert into public.workspace_members (workspace_id, user_id, role) values
  (980001, '00000000-0000-4000-8000-000000980001', 'owner'),
  (980001, '00000000-0000-4000-8000-000000980002', 'admin'),
  (980001, '00000000-0000-4000-8000-000000980007', 'admin'),
  (980001, '00000000-0000-4000-8000-000000980003', 'editor'),
  (980001, '00000000-0000-4000-8000-000000980004', 'editor'),
  (980001, '00000000-0000-4000-8000-000000980005', 'editor'),
  (980002, '00000000-0000-4000-8000-000000980006', 'owner');
insert into public.editors (id, workspace_id, user_id, display_name) overriding system value values
  (980201, 980001, '00000000-0000-4000-8000-000000980003', 'Ava'),
  (980202, 980001, '00000000-0000-4000-8000-000000980004', 'Ben'),
  (980203, 980001, '00000000-0000-4000-8000-000000980002', 'Admin');
insert into public.products (id, workspace_id, name) overriding system value values (980301, 980001, 'P1');
insert into public.meta_connections (id, workspace_id, ad_account_id, currency) overriding system value
  values (980001, 980001, 'act_980001', 'USD');
insert into public.campaigns (id, workspace_id, connection_id, meta_campaign_id, name) overriding system value
  values (980001, 980001, 980001, '980001', 'Campaign');
insert into public.ad_sets (id, workspace_id, campaign_id, meta_adset_id, name) overriding system value
  values (980011, 980001, 980001, '980011', 'Set');
insert into public.ads (id, workspace_id, campaign_id, ad_set_id, meta_ad_id, name, video_id, video_length_sec)
  overriding system value values
  (980101, 980001, 980001, 980011, '980101', 'A1', 'vid_1', 30),
  (980102, 980001, 980001, 980011, '980102', 'A2', 'vid_2', 30);
insert into public.editor_ad_links (workspace_id, editor_id, product_id, role, scope, ad_id) values
  (980001, 980201, 980301, 'full', 'ad', 980101),
  (980001, 980202, 980301, 'full', 'ad', 980102);
insert into public.ad_daily_metrics
  (workspace_id, ad_id, date, spend, impressions, video_3s_views, thruplays, purchases, purchase_value,
   outbound_clicks, inline_link_clicks, landing_page_views, add_to_cart)
values
  (980001, 980101, '2026-11-03', 200, 10000, 2000, 300, 5, 100, 50, 50, 0, 0),
  (980001, 980102, '2026-11-03', 200, 10000, 1500, 200, 5, 480, 40, 40, 0, 0);
insert into public.creative_library_columns (id, workspace_id, name, column_type) overriding system value
  values (980401, 980001, 'Notes', 'text');
insert into public.creative_tag_groups (id, workspace_id, name) overriding system value values (980501, 980001, 'Style');
insert into public.creative_tag_options (id, workspace_id, group_id, name) overriding system value
  values (980601, 980001, 980501, 'UGC');
insert into public.workspace_walkthrough_state (workspace_id, user_id)
  values (980001, '00000000-0000-4000-8000-000000980003');

-- What the calls below return for whoever is signed in.
create function pg_temp.calls()
returns table (name text, result text) language sql as $$
  select v.name, pg_temp.err(v.stmt) from (values
    ('leaderboard', $q$select public.get_workspace_leaderboard(980001, '2026-11-01', '2026-11-07')$q$),
    ('library items', $q$select public.get_creative_library_items(980001, '2026-11-01', '2026-11-07')$q$),
    ('library editors', $q$select public.get_creative_library_editors(980001)$q$),
    ('product options', $q$select public.get_workspace_product_options(980001)$q$),
    ('billing state', $q$select public.get_workspace_billing(980001)$q$),
    ('set a cell', $q$select public.set_creative_library_cell(980001, 980101, 980401, '"x"')$q$),
    ('set ad tags', $q$select public.set_creative_ad_tags(980001, 980101, '{980601}')$q$),
    ('set one ad tag', $q$select public.set_creative_ad_tag(980001, 980101, 980601, true)$q$)) v(name, stmt)
$$;
grant execute on function pg_temp.calls() to authenticated;

-- ===========================================================================
-- 1. Archived editors
-- ===========================================================================
select pg_temp.sign_in(3);
set local role authenticated;
select is((select count(*) from pg_temp.calls() where result is not null), 0::bigint, 'an active editor can make all of these calls');
select ok(pg_temp.visible_tables() @> '{creative_library_columns,creative_tag_groups,creative_tag_options,creative_library_cell_values,creative_ad_tags,editors,workspace_members,workspace_walkthrough_state}',
  'and sees rows in these tables');
select is((select count(*) from public.workspaces where id = 980001), 1::bigint, 'and the workspace');
reset role;

update public.editors set is_active = false where id = 980201;
set local role authenticated;
select is(result, 'P0002:workspace_not_found', 'archived: ' || name || ' answers like another workspace')
from pg_temp.calls() where name not like 'set %';
select ok(result is not null, 'archived: ' || name || ' is refused') from pg_temp.calls() where name like 'set %';
select is(pg_temp.visible_tables(), '{}'::text[], 'archived: no table shows a row of the workspace, their own membership included');
select is((select count(*) from public.workspaces where id = 980001), 0::bigint, 'archived: nor does workspaces');
select ok(pg_temp.err($$select public.get_my_editor_performance(980001, '2026-11-01', '2026-11-07')$$) like '42501:%', 'archived: no own performance');
select ok(pg_temp.err($$select public.submit_editor_brief(980001, 980301, 'full', 'T', 'https://drive.google.com/file/d/x', null)$$) is not null,
  'archived: no submission');
select ok(pg_temp.err($$select public.regenerate_my_avatar(980001)$$) is not null, 'archived: no new avatar');
select ok(pg_temp.err($$insert into public.creative_library_columns (workspace_id, name, column_type) values (980001, 'x', 'text')$$) like '42501:%',
  'archived: cannot add a column');
select ok(pg_temp.err($$insert into public.creative_tag_groups (workspace_id, name) values (980001, 'x')$$) like '42501:%', 'archived: cannot add a tag group');
select ok(pg_temp.err($$insert into public.workspace_feedback (workspace_id, kind, message) values (980001, 'bug', 'x')$$) like '42501:%',
  'archived: cannot send feedback');
select is(pg_temp.affected($$update public.creative_library_columns set name = 'x' where id = 980401$$), 0::bigint, 'archived: cannot rename a column');
select is(pg_temp.affected($$delete from public.creative_library_columns where id = 980401$$), 0::bigint, 'archived: cannot delete a column');
select is(pg_temp.affected($$delete from public.creative_tag_options where id = 980601$$), 0::bigint, 'archived: cannot delete a tag');
select is(pg_temp.err($$select public.remove_workspace_member(980001, '00000000-0000-4000-8000-000000980004')$$), 'P0002:workspace_not_found',
  'archived: cannot remove anyone');
select is((select count(*) from private.user_workspace_ids()), 0::bigint, 'archived: no workspace for the Realtime channel policy');
reset role;

update public.editors set is_active = true where id = 980201;
set local role authenticated;
select is((select count(*) from pg_temp.calls() where result is not null), 0::bigint, 'reactivating gives everything back');
select pg_temp.sign_in(5);
select is((select count(*) from pg_temp.calls() where result is not null), 0::bigint, 'an editor without a profile yet keeps access');
reset role;
update public.editors set is_active = false where id = 980203;
select pg_temp.sign_in(2);
set local role authenticated;
select is((select count(*) from pg_temp.calls() where result is not null), 0::bigint, 'an admin whose own profile is archived keeps access');
select lives_ok($$select public.get_owner_scoreboard(980001, '2026-11-01', '2026-11-07')$$, 'and the scoreboard');
reset role;
update public.workspace_members set role = 'owner' where workspace_id = 980001 and user_id = '00000000-0000-4000-8000-000000980002';
set local role authenticated;
select lives_ok($$select public.get_owner_scoreboard(980001, '2026-11-01', '2026-11-07')$$, 'so does an owner');
reset role;
update public.workspace_members set role = 'admin' where workspace_id = 980001 and user_id = '00000000-0000-4000-8000-000000980002';

-- ===========================================================================
-- 2. Editor-facing scores without ROAS
-- ===========================================================================
create function pg_temp.payloads(n int)
returns jsonb language plpgsql as $$
begin
  perform pg_temp.sign_in(n);
  return jsonb_build_object(
    'board', public.get_workspace_leaderboard(980001, '2026-11-01', '2026-11-07'),
    'mine', case when n = 3 then public.get_my_editor_performance(980001, '2026-11-01', '2026-11-07') end);
end;
$$;
create temp table seen (name text primary key, doc jsonb);
grant select, insert on seen to authenticated;
grant execute on function pg_temp.payloads(int) to authenticated;
set local role authenticated;
insert into seen values ('ava', pg_temp.payloads(3)), ('unlinked', pg_temp.payloads(5)), ('admin', pg_temp.payloads(2)), ('owner', pg_temp.payloads(1));
reset role;
-- Revenue moves on both ads; neither crosses the winner line, so nothing an
-- editor may know changes. Spend stays.
update public.ad_daily_metrics set purchase_value = 420, purchases = 9 where ad_id = 980101;
update public.ad_daily_metrics set purchase_value = 30, purchases = 1 where ad_id = 980102;
set local role authenticated;
insert into seen values ('ava2', pg_temp.payloads(3)), ('unlinked2', pg_temp.payloads(5)), ('admin2', pg_temp.payloads(2)), ('owner2', pg_temp.payloads(1));
reset role;
select ok((select jsonb_array_length(doc -> 'board' -> 'top_creatives') = 2 and doc -> 'mine' -> 'creative_score' <> 'null' from seen where name = 'ava'),
  'the fixture has two scored creatives');
select is((select doc from seen where name = 'ava2'), (select doc from seen where name = 'ava'), 'an editor''s leaderboard and own scores ignore revenue');
select is((select doc from seen where name = 'unlinked2'), (select doc from seen where name = 'unlinked'), 'also without a profile');
select isnt((select doc -> 'board' -> 'top_creatives' from seen where name = 'owner2'), (select doc -> 'board' -> 'top_creatives' from seen where name = 'owner'),
  'an owner''s top creatives follow it');
select isnt((select doc -> 'board' -> 'editors' from seen where name = 'owner2'), (select doc -> 'board' -> 'editors' from seen where name = 'owner'),
  'and so do the owner''s editor scores');
select is((select doc from seen where name = 'admin2') #- '{board,editors}', (select doc from seen where name = 'owner2') #- '{board,editors}',
  'an admin sees the owner''s top creatives');
select is((select doc -> 'mine' -> 'creative_score' from seen where name = 'ava'),
  (select e -> 'creative_score' from seen, jsonb_array_elements(doc -> 'board' -> 'editors') e where name = 'ava' and (e ->> 'is_viewer')::boolean),
  'an editor''s own page and leaderboard row agree');

-- ===========================================================================
-- 3. Removing members
-- ===========================================================================
create function pg_temp.remove(n int, p_workspace bigint default 980001)
returns text language sql as $$
  select pg_temp.err(format('select public.remove_workspace_member(%s, %L)', p_workspace, '00000000-0000-4000-8000-00000098000' || n));
$$;
grant execute on function pg_temp.remove(int, bigint) to authenticated, anon, service_role;

set local role anon;
select is(pg_temp.remove(4), '42501:', 'anon cannot call it');
set local role service_role;
select is(pg_temp.remove(4), '42501:', 'nor can service_role: it has no caller to check');
set local role authenticated;
select set_config('request.jwt.claims', '', true);
select is(pg_temp.remove(4), '42501:', 'nor can a client without a user');
select pg_temp.sign_in(3);
select is(pg_temp.remove(4), '42501:member_manager_only', 'an editor removes nobody');
select is(pg_temp.remove(3), '42501:member_manager_only', 'not even themself');
select is(pg_temp.affected($$delete from public.workspace_members where workspace_id = 980001$$), 0::bigint, 'nor by a direct delete');
select pg_temp.sign_in(6);
select is(pg_temp.remove(4), 'P0002:workspace_not_found', 'for an outsider the workspace does not exist');
select pg_temp.sign_in(2);
select is(pg_temp.remove(1), '42501:member_owner_only', 'an admin cannot remove an owner');
select is(pg_temp.remove(7), '42501:member_owner_only', 'nor another admin');
select is(pg_temp.remove(2), '42501:member_owner_only', 'nor themself');
select is(pg_temp.affected($$delete from public.workspace_members where workspace_id = 980001 and role <> 'editor'$$), 0::bigint, 'nor by a direct delete');
select is(pg_temp.remove(6), 'P0002:member_not_found', 'a member of another workspace is not one here');
select is(pg_temp.remove(4, 980002), 'P0002:workspace_not_found', 'nor can they remove from another workspace');
select results_eq($$select * from public.remove_workspace_member(980001, '00000000-0000-4000-8000-000000980004')$$,
  $$values ('00000000-0000-4000-8000-000000980004'::uuid, 'editor'::public.workspace_role, 980202::bigint)$$, 'an admin removes an editor');
select is(pg_temp.remove(4), 'P0002:member_not_found', 'once');
reset role;
select is((select concat_ws('/', coalesce(user_id::text, 'nobody'), is_active, display_name) from public.editors where id = 980202), 'nobody/t/Ben',
  'the profile stays, linked to nobody');
select is((select count(*) from public.editor_ad_links where editor_id = 980202), 1::bigint, 'with its ads');
select pg_temp.sign_in(4);
set local role authenticated;
select is(pg_temp.visible_tables(), '{}'::text[], 'the removed editor sees nothing');
select pg_temp.sign_in(1);
select results_eq($$select * from public.remove_workspace_member(980001, '00000000-0000-4000-8000-000000980005')$$,
  $$values ('00000000-0000-4000-8000-000000980005'::uuid, 'editor'::public.workspace_role, null::bigint)$$, 'an owner removes an editor without a profile');
select results_eq($$select * from public.remove_workspace_member(980001, '00000000-0000-4000-8000-000000980007')$$,
  $$values ('00000000-0000-4000-8000-000000980007'::uuid, 'admin'::public.workspace_role, null::bigint)$$, 'and an admin');
reset role;
-- Archive, remove, invite back.
update public.editors set is_active = false where id = 980201;
set local role authenticated;
select is(pg_temp.remove(3), null, 'an archived editor can be removed');
reset role;
select lives_ok($$insert into public.workspace_members (workspace_id, user_id, role) values (980001, '00000000-0000-4000-8000-000000980003', 'editor')$$,
  'and added again');
select pg_temp.sign_in(3);
set local role authenticated;
select is((select count(*) from pg_temp.calls() where result is not null), 0::bigint, 'the old archived profile no longer locks them out');
reset role;

-- ===========================================================================
-- 4. The last owner
-- ===========================================================================
select pg_temp.sign_in(1);
set local role authenticated;
select is(pg_temp.remove(1), '23514:last_owner_required', 'the only owner cannot leave');
select is(pg_temp.err($$delete from public.workspace_members where workspace_id = 980001 and user_id = '00000000-0000-4000-8000-000000980001'$$),
  '23514:last_owner_required', 'nor by a direct delete');
select is(pg_temp.err($$update public.workspace_members set role = 'admin' where workspace_id = 980001 and user_id = '00000000-0000-4000-8000-000000980001'$$),
  '23514:last_owner_required', 'nor be demoted by a direct update');
reset role;
set local role service_role;
select is(pg_temp.err($$delete from public.workspace_members where workspace_id = 980001$$), '23514:last_owner_required', 'service_role is held to it too');
reset role;
select is(pg_temp.err($$delete from auth.users where id = '00000000-0000-4000-8000-000000980001'$$), '23514:last_owner_required',
  'and so is deleting the only owner''s account');
insert into public.workspace_members (workspace_id, user_id, role) values (980001, '00000000-0000-4000-8000-000000980008', 'owner');
select is(pg_temp.err($$delete from public.workspace_members where workspace_id = 980001 and role = 'owner'$$), '23514:last_owner_required',
  'two owners cannot go in one statement');
select is(pg_temp.err($$update public.workspace_members set role = 'admin' where workspace_id = 980001 and role = 'owner'$$), '23514:last_owner_required',
  'nor be demoted in one');
select is((select count(*) from public.workspace_members where workspace_id = 980001 and role = 'owner'), 2::bigint, 'both are still owners');
set local role authenticated;
select is(pg_temp.affected($$update public.workspace_members set role = 'admin' where workspace_id = 980001 and user_id = '00000000-0000-4000-8000-000000980001'$$),
  1::bigint, 'with a second owner, one can step down');
reset role;
update public.workspace_members set role = 'owner' where workspace_id = 980001 and user_id = '00000000-0000-4000-8000-000000980001';
set local role authenticated;
select is(pg_temp.remove(8), null, 'an owner removes another owner');
select is(pg_temp.remove(1), '23514:last_owner_required', 'and is the last one again');
reset role;

-- ===========================================================================
-- 5. Whoever pays for the running plan. 8 pays for W1, which also covers W2.
-- ===========================================================================
insert into public.workspace_members (workspace_id, user_id, role) values
  (980001, '00000000-0000-4000-8000-000000980008', 'owner'), (980002, '00000000-0000-4000-8000-000000980008', 'owner');
insert into public.workspace_billing (workspace_id, billing_owner_id, status, dodo_customer_id, dodo_payer_user_id, dodo_subscription_id, current_period_end) values
  (980001, '00000000-0000-4000-8000-000000980008', 'active', 'cus_980001', '00000000-0000-4000-8000-000000980008', 'sub_980001', now() + interval '20 days'),
  (980002, '00000000-0000-4000-8000-000000980008', 'expired', null, null, null, null);
-- Sets W1's plan, then has user N try to remove the payer.
create function pg_temp.remove_payer(p_status text, p_end timestamptz, n int default 1, p_workspace bigint default 980001)
returns text language plpgsql security definer as $$
begin
  update public.workspace_billing set status = p_status, current_period_end = p_end where workspace_id = 980001;
  perform pg_temp.sign_in(n);
  return pg_temp.remove(8, p_workspace);
end;
$$;
select is(pg_temp.remove_payer('active', now() + interval '20 days'), '23514:active_billing_payer', 'an active plan keeps its payer');
select is(pg_temp.remove_payer('active', null), '23514:active_billing_payer', 'also without a period end');
select is(pg_temp.remove_payer('past_due', now() - interval '1 day'), '23514:active_billing_payer', 'so does one with a payment to fix, grace over or not');
select is(pg_temp.remove_payer('cancelled', now() + interval '1 day'), '23514:active_billing_payer', 'and a cancelled one that still runs');
select is(pg_temp.remove_payer('active', null, 6, 980002), '23514:active_billing_payer', 'also in a workspace that plan covers');
select is((select count(*) from public.workspace_members where user_id = '00000000-0000-4000-8000-000000980008'), 2::bigint, 'a refusal removes nothing');
select pg_temp.sign_in(8);
set local role authenticated;
select is(pg_temp.remove(8), '23514:active_billing_payer', 'the payer cannot leave either');
select is(pg_temp.remove(2), null, 'but can remove somebody else');
reset role;
update public.workspace_billing set status = 'active', billing_owner_id = null, dodo_payer_user_id = '00000000-0000-4000-8000-000000980006',
  dodo_customer_id = 'cus_980002', dodo_subscription_id = 'sub_980002' where workspace_id = 980002;
select is(pg_temp.remove_payer('active', null, 6, 980002), null, 'a workspace with its own plan lets the payer of another one go');
select is(pg_temp.remove(6, 980002), '23514:last_owner_required', 'a payer who is the only owner is told that first');
select is(pg_temp.remove_payer('cancelled', now() - interval '1 second'), null, 'once the plan has ended its payer can be removed');
insert into public.workspace_members (workspace_id, user_id, role) values (980001, '00000000-0000-4000-8000-000000980008', 'owner');
select is(pg_temp.remove_payer('expired', now() - interval '1 second'), null, 'also when it expired');
update public.workspace_billing set status = 'active' where workspace_id = 980001;
select pg_temp.sign_in(1);

update public.editors set user_id = '00000000-0000-4000-8000-000000980003' where id = 980202;
-- By the server only, since Migration 32 (account_workspace_lifecycle.test.sql).
select is(pg_temp.affected($$delete from public.workspaces where id = 980001$$), 1::bigint, 'the workspace itself can still be deleted, whatever its plan');
select is((select count(*) from public.workspace_members where workspace_id = 980001)
        + (select count(*) from public.editors where workspace_id = 980001), 0::bigint, 'with its owner, members and linked profiles');
select is(pg_temp.err($$delete from auth.users where id = '00000000-0000-4000-8000-000000980001'$$), null, 'and then the account can go');

-- ===========================================================================
-- 6. Privileges
-- ===========================================================================
select is(
  (select array_agg(p.proname::text order by p.proname) from pg_catalog.pg_proc p
   where p.pronamespace = 'private'::regnamespace
     and p.proname in ('my_memberships', 'lock_workspace_owners', 'workspace_members_keep_owner', 'workspace_members_unlink_editor', 'analytics_editor_rollup')
     and (has_function_privilege('authenticated', p.oid, 'execute') or has_function_privilege('anon', p.oid, 'execute'))),
  null, 'no client can call the new helpers');
select ok(not has_table_privilege('authenticated', 'public.workspace_members', 'truncate'), 'nor truncate the members');

select * from finish();
rollback;
