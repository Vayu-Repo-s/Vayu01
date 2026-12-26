-- pgTAP: migration 20261226045827_smart_meta_sync.
--   - workspace_settings.meta_sync_days: default 7, 1 to 365, Owner/Admin only;
--   - meta_synced_days: Owner/Admin of the workspace read it, editors, other
--     workspaces and anon don't, and no client writes it;
--   - a row can't pair a connection with another workspace, and goes with its
--     connection.
begin;
create extension if not exists pgtap with schema extensions;
select plan(31);

create function pg_temp.err(stmt text)
returns text language plpgsql as $$
begin
  execute stmt;
  return null;
exception when others then
  return sqlstate;
end;
$$;
create function pg_temp.uid(n integer)
returns uuid language sql immutable as $$ select ('00000000-0000-4000-8000-00000099' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.sign_in(n integer)
returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', pg_temp.uid(n), 'role', 'authenticated')::text, true);
$$;
grant execute on function pg_temp.err(text), pg_temp.uid(integer), pg_temp.sign_in(integer) to authenticated, service_role, anon;

-- 1 owner, 2 admin, 3 editor of workspace 995001; 4 owner of 995002; 5 nobody.
insert into auth.users (id, email, email_confirmed_at)
select pg_temp.uid(n), 'user' || n || '@smart-sync.test', now() from generate_series(1, 5) n;
insert into public.workspaces (id, name, created_by) overriding system value
values (995001, 'Smart A', pg_temp.uid(1)), (995002, 'Smart B', pg_temp.uid(4));
insert into public.workspace_settings (workspace_id) values (995001), (995002) on conflict do nothing;
insert into public.workspace_members (workspace_id, user_id, role) values
  (995001, pg_temp.uid(1), 'owner'), (995001, pg_temp.uid(2), 'admin'), (995001, pg_temp.uid(3), 'editor'),
  (995002, pg_temp.uid(4), 'owner')
on conflict do nothing;
insert into public.meta_connections (id, workspace_id, ad_account_id) overriding system value
values (995001, 995001, 'act_995001'), (995002, 995002, 'act_995002');

-- ===========================================================================
-- 1. The sync window
-- ===========================================================================
select is((select meta_sync_days from public.workspace_settings where workspace_id = 995001), 7, 'the window is 7 days by default');
select is(pg_temp.err(format('update public.workspace_settings set meta_sync_days = %s where workspace_id = 995001', d)), e,
  'a window of ' || d || ' days')
from (values ('1', null), ('365', null), ('0', '23514'), ('366', '23514'), ('null', '23502')) v(d, e);

-- ===========================================================================
-- 2. The ledger: privileges and constraints
-- ===========================================================================
select ok((select relrowsecurity from pg_class where oid = 'public.meta_synced_days'::regclass), 'RLS is on');
select ok(not has_table_privilege('authenticated', 'public.meta_synced_days', p), 'authenticated has no ' || p)
from unnest(array['insert', 'update', 'delete', 'truncate']) p;
select ok(not has_table_privilege('anon', 'public.meta_synced_days', 'select, insert, update, delete'), 'anon has nothing');

set local role service_role;
select is(pg_temp.err($$
  insert into public.meta_synced_days (connection_id, workspace_id, metric_date, purchase_action_type) values
    (995001, 995001, '2026-12-25', 'omni_purchase'), (995001, 995001, '2026-12-26', 'omni_purchase'),
    (995002, 995002, '2026-12-26', 'omni_purchase')
$$), null, 'the sync records days');
select is(pg_temp.err($$
  insert into public.meta_synced_days (connection_id, workspace_id, metric_date, synced_at, purchase_action_type)
  values (995001, 995001, '2026-12-26', '2026-12-26 10:00+00', 'omni_purchase')
  on conflict (connection_id, metric_date) do update set synced_at = excluded.synced_at
$$), null, 'reading a day again updates its row');
select is((select count(*) from public.meta_synced_days where connection_id = 995001), 2::bigint, 'still one row per day');
select is(pg_temp.err($$
  insert into public.meta_synced_days (connection_id, workspace_id, metric_date, purchase_action_type)
  values (995001, 995002, '2026-12-24', 'omni_purchase')
$$), '23503', 'a connection can''t be paired with another workspace');
reset role;

-- ===========================================================================
-- 3. Who sees what
-- ===========================================================================
set local role authenticated;
select pg_temp.sign_in(1) \g /dev/null
select is((select count(*) from public.meta_synced_days), 2::bigint, 'an owner sees only the days of their workspace');
select is(pg_temp.err($$ insert into public.meta_synced_days (connection_id, workspace_id, metric_date, purchase_action_type) values (995001, 995001, '2026-12-01', 'x') $$), '42501', 'an owner can''t add a day');
select is(pg_temp.err($$ update public.meta_synced_days set synced_at = now() $$), '42501', 'an owner can''t change a day');
select is(pg_temp.err($$ delete from public.meta_synced_days $$), '42501', 'an owner can''t delete a day');
select is(pg_temp.err($$ update public.workspace_settings set meta_sync_days = 30 where workspace_id = 995001 $$), null, 'an owner may set the window');
select is((select meta_sync_days from public.workspace_settings where workspace_id = 995001), 30, 'the window is saved');
select pg_temp.sign_in(2) \g /dev/null
select is((select count(*) from public.meta_synced_days), 2::bigint, 'an admin sees the days');
select pg_temp.sign_in(3) \g /dev/null
select is((select count(*) from public.meta_synced_days), 0::bigint, 'an editor sees no day');
select is((select count(*) from public.workspace_settings), 0::bigint, 'an editor sees no window');
update public.workspace_settings set meta_sync_days = 90 where workspace_id = 995001;
select pg_temp.sign_in(4) \g /dev/null
select is((select array_agg(workspace_id) from public.meta_synced_days), array[995002::bigint], 'another owner sees only their own');
update public.workspace_settings set meta_sync_days = 90 where workspace_id = 995001;
select pg_temp.sign_in(5) \g /dev/null
select is((select count(*) from public.meta_synced_days), 0::bigint, 'an outsider sees nothing');
reset role;
select is((select meta_sync_days from public.workspace_settings where workspace_id = 995001), 30, 'an editor and another owner changed nothing');
set local role anon;
select is(pg_temp.err('select * from public.meta_synced_days'), '42501', 'anon is refused');
reset role;

-- ===========================================================================
-- 4. Deleting the connection
-- ===========================================================================
delete from public.meta_connections where id = 995001;
select is((select count(*) from public.meta_synced_days where connection_id = 995001), 0::bigint, 'the days go with their connection');
select is((select count(*) from public.meta_synced_days where connection_id = 995002), 1::bigint, 'other connections keep theirs');

select * from finish();
rollback;
