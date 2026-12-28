-- pgTAP: migration 20261225051643_zernio_connect.
--   - a connection's provider always agrees with its saved token, and no
--     client can choose it;
--   - workspace_zernio and both functions are for the server only;
--   - connecting keeps history and drops a pasted token, for the workspace's
--     own login only;
--   - disconnecting keeps history and returns the login once nothing uses it.
begin;
create extension if not exists pgtap with schema extensions;
select plan(70);

-- 'SQLSTATE:HINT' of the error a statement raises, or NULL when it succeeds.
-- Postgres's own hint about a missing grant is left out.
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
  return v_state || ':' || case when v_hint like 'Grant the required%' then '' else coalesce(v_hint, '') end;
end;
$$;
-- 99000000N signs in as user N.
create function pg_temp.sign_in(n int)
returns void language sql as $$
  select set_config('request.jwt.claims',
    json_build_object('sub', '00000000-0000-4000-8000-00000099000' || n, 'role', 'authenticated')::text, true);
$$;
grant execute on function pg_temp.err(text), pg_temp.sign_in(int) to authenticated, anon, service_role;

-- ---------------------------------------------------------------------------
-- Fixtures. W1 990001: 1 owner, 2 admin, 3 editor. W2 990002: 4 owner.
-- ---------------------------------------------------------------------------
insert into auth.users (id, email, email_confirmed_at)
select ('00000000-0000-4000-8000-00000099000' || n)::uuid, 'u' || n || '@zernio.test', now() from generate_series(1, 4) n;
insert into public.workspaces (id, name) overriding system value values (990001, 'W1'), (990002, 'W2');
insert into public.workspace_members (workspace_id, user_id, role) values
  (990001, '00000000-0000-4000-8000-000000990001', 'owner'),
  (990001, '00000000-0000-4000-8000-000000990002', 'admin'),
  (990001, '00000000-0000-4000-8000-000000990003', 'editor'),
  (990002, '00000000-0000-4000-8000-000000990004', 'owner');
insert into public.meta_connections (id, workspace_id, ad_account_id, display_name, currency, last_synced_at)
  overriding system value values
  (990011, 990001, 'act_990011', 'Mine', 'USD', now()),
  (990012, 990001, 'act_990012', null, null, null),
  (990021, 990002, 'act_990021', null, 'USD', null);
insert into public.campaigns (id, workspace_id, connection_id, meta_campaign_id, name) overriding system value
  values (990001, 990001, 990011, '990001', 'Campaign');
insert into public.ad_sets (id, workspace_id, campaign_id, meta_adset_id, name) overriding system value
  values (990001, 990001, 990001, '990001', 'Set');
insert into public.ads (id, workspace_id, campaign_id, ad_set_id, meta_ad_id, name) overriding system value
  values (990001, 990001, 990001, 990001, '990001', 'Ad');
insert into public.ad_daily_metrics (workspace_id, ad_id, date, spend) values (990001, 990001, '2026-12-01', 10);

-- ---------------------------------------------------------------------------
-- 1. provider
-- ---------------------------------------------------------------------------
select is((select provider::text from public.meta_connections where id = 990011), 'csv_only',
  'a connection without a token starts as csv_only');
select is(pg_temp.err($$ update public.meta_connections set provider = 'meta_token' where id = 990011 $$), '23514:',
  'meta_token needs a saved token');
select is(pg_temp.err($$ update public.meta_connections set access_token_secret_id = gen_random_uuid() where id = 990011 $$),
  '23514:', 'a saved token needs meta_token');
select ok(not has_column_privilege('authenticated', 'public.meta_connections', 'provider', 'insert'),
  'authenticated cannot insert provider');
select ok(not has_column_privilege('authenticated', 'public.meta_connections', 'provider', 'update'),
  'authenticated cannot update provider');
select ok(not has_column_privilege('anon', 'public.meta_connections', 'provider', 'select'),
  'anon cannot read provider');

set local role authenticated;
select pg_temp.sign_in(1);
select is(pg_temp.err($$ update public.meta_connections set provider = 'zernio' where id = 990011 $$), '42501:',
  'an owner cannot set provider directly');
select is(pg_temp.err($$ insert into public.meta_connections (workspace_id, ad_account_id, provider)
  values (990001, 'act_1', 'zernio') $$), '42501:', 'an owner cannot insert a zernio connection');
select is((select count(*) from public.meta_connections where provider = 'csv_only' and workspace_id = 990001), 2::bigint,
  'an owner reads provider');
reset role; -- Seed legacy token data as the database owner.
select is(pg_temp.err($$ select public.set_meta_token(990011, repeat('t', 40)) $$), null, 'an owner saves a token');
set local role authenticated;
select is((select provider::text from public.meta_connections where id = 990011), 'meta_token',
  'saving a token makes it a token connection');
select pg_temp.sign_in(3);
select is((select count(*) from public.meta_connections), 0::bigint, 'an editor sees no connection');
select is(pg_temp.err($$ select public.set_meta_token(990011, repeat('t', 40)) $$), '42501:', 'an editor cannot save a token');
select pg_temp.sign_in(4);
select is((select count(*) from public.meta_connections where workspace_id = 990001), 0::bigint,
  'another workspace sees no connection');

-- ---------------------------------------------------------------------------
-- 2. The server only
-- ---------------------------------------------------------------------------
select pg_temp.sign_in(1);
select is(pg_temp.err($$ select * from public.workspace_zernio $$), '42501:', 'an owner cannot read workspace_zernio');
select is(pg_temp.err($$ insert into public.workspace_zernio (workspace_id) values (990001) $$), '42501:',
  'an owner cannot insert into workspace_zernio');
select is(pg_temp.err($$ update public.workspace_zernio set zernio_profile_id = 'x' $$), '42501:',
  'an owner cannot update workspace_zernio');
select is(pg_temp.err($$ delete from public.workspace_zernio $$), '42501:', 'an owner cannot delete from workspace_zernio');
select is(pg_temp.err($$ select * from public.connect_zernio_ad_account(990001, 'acc1', 'act_990011') $$), '42501:',
  'an owner cannot call connect_zernio_ad_account');
select is(pg_temp.err($$ select * from public.disconnect_meta_connection(990001, 990011) $$), '42501:',
  'an owner cannot call disconnect_meta_connection');
select pg_temp.sign_in(3);
select is(pg_temp.err($$ select * from public.workspace_zernio $$), '42501:', 'an editor cannot read workspace_zernio');
set local role anon;
select is(pg_temp.err($$ select * from public.workspace_zernio $$), '42501:', 'anon cannot read workspace_zernio');
select is(pg_temp.err($$ select * from public.connect_zernio_ad_account(990001, 'acc1', 'act_990011') $$), '42501:',
  'anon cannot call connect_zernio_ad_account');
select is(pg_temp.err($$ select * from public.disconnect_meta_connection(990001, 990011) $$), '42501:',
  'anon cannot call disconnect_meta_connection');
reset role;
select ok((select relrowsecurity from pg_class where oid = 'public.workspace_zernio'::regclass), 'RLS is on');

-- ---------------------------------------------------------------------------
-- 3. workspace_zernio rows
-- ---------------------------------------------------------------------------
set local role service_role;
select is(pg_temp.err($$ insert into public.workspace_zernio (workspace_id) values (990001), (990002) $$), null,
  'the server adds a row per workspace');
select is((select count(distinct external_id) from public.workspace_zernio where workspace_id in (990001, 990002)), 2::bigint,
  'each gets its own external id');
select is(pg_temp.err($$ update public.workspace_zernio set zernio_account_id = 'acc1' where workspace_id = 990001 $$), '23514:',
  'a login needs a profile');
select is(pg_temp.err($$ update public.workspace_zernio set zernio_profile_id = 'a/b?c' where workspace_id = 990001 $$), '23514:',
  'an id with other characters is refused');
select is(pg_temp.err($$ update public.workspace_zernio set zernio_profile_id = 'prof1', zernio_account_id = 'acc1'
  where workspace_id = 990001 $$), null, 'W1 gets a profile and a login');
select is(pg_temp.err($$ update public.workspace_zernio set zernio_profile_id = 'prof1' where workspace_id = 990002 $$), '23505:',
  'two workspaces cannot share a profile');
select is(pg_temp.err($$ update public.workspace_zernio set zernio_profile_id = 'prof2', zernio_account_id = 'acc1'
  where workspace_id = 990002 $$), '23505:', 'two workspaces cannot share a login');

-- ---------------------------------------------------------------------------
-- 4. connect_zernio_ad_account
-- ---------------------------------------------------------------------------
select is(pg_temp.err($$ select * from public.connect_zernio_ad_account(990002, 'acc1', 'act_990021') $$),
  'P0002:zernio_not_connected', 'another workspace cannot use the login');
select is(pg_temp.err($$ select * from public.connect_zernio_ad_account(990001, 'acc9', 'act_990011') $$),
  'P0002:zernio_not_connected', 'a login that was replaced is refused');
select is(pg_temp.err($$ select * from public.connect_zernio_ad_account(990001, 'acc1', 'act_990011', 'X', 'EUR') $$),
  '23514:currency_mismatch', 'another currency is refused');
select is(pg_temp.err($$ select * from public.connect_zernio_ad_account(990001, 'acc1', 'act_990011', 'X') $$),
  '23514:currency_mismatch', 'and so is an unknown one');
update public.meta_connections set status = 'syncing' where id = 990011;
select is(pg_temp.err($$ select * from public.connect_zernio_ad_account(990001, 'acc1', 'act_990011', 'X', 'USD') $$),
  '55006:sync_running', 'a running sync is not interrupted');
select is(pg_temp.err($$ select * from public.disconnect_meta_connection(990001, 990011) $$),
  '55006:sync_running', 'nor by disconnecting');
update public.meta_connections
set status = 'error', last_sync_error = 'x', next_sync_allowed_at = now() + interval '1 hour' where id = 990011;
reset role;
create temp table secret as select access_token_secret_id as id from public.meta_connections where id = 990011;
select is((select count(*) from vault.secrets s join secret using (id)), 1::bigint, 'the token is in Vault');

set local role service_role;
select results_eq(
  $$ select connection_id, created from public.connect_zernio_ad_account(990001, 'acc1', 'act_990011', 'Meta name', 'USD', 'UTC') $$,
  $$ values (990011::bigint, false) $$, 'an existing account is reused');
select results_eq(
  $$ select provider::text, status::text, display_name, timezone_name, last_sync_error,
       access_token_secret_id is null, next_sync_allowed_at is null
     from public.meta_connections where id = 990011 $$,
  $$ values ('zernio', 'ok', 'Mine', 'UTC', null::text, true, true) $$,
  'it moves to zernio, keeps its name and starts clean');
reset role;
select is((select count(*) from vault.secrets s join secret using (id)), 0::bigint, 'the pasted token is deleted');
select is((select count(*) from public.ad_daily_metrics where workspace_id = 990001), 1::bigint, 'the metrics stay');

set local role service_role;
update public.meta_connections set next_sync_allowed_at = now() + interval '1 hour' where id = 990011;
select is((select created from public.connect_zernio_ad_account(990001, 'acc1', 'act_990011', null, 'USD')), false,
  'connecting again is harmless');
select ok((select next_sync_allowed_at is not null from public.meta_connections where id = 990011),
  'and keeps a wait Meta asked for');
select is((select created from public.connect_zernio_ad_account(990001, 'acc1', 'act_990013', 'New', 'EUR', 'UTC')), true,
  'a new account gets a connection');
select results_eq(
  $$ select workspace_id, provider::text, status::text, currency from public.meta_connections where ad_account_id = 'act_990013' $$,
  $$ values (990001::bigint, 'zernio', 'never_synced', 'EUR') $$, 'in the right workspace');

reset role;
set local role authenticated;
select pg_temp.sign_in(1);
reset role; -- Seed legacy token data as the database owner.
select is(pg_temp.err($$ select public.set_meta_token(990011, repeat('t', 40)) $$), null, 'a token can replace Zernio');
set local role authenticated;
select is((select provider::text from public.meta_connections where id = 990011), 'meta_token', 'and wins');
reset role;
select results_eq(
  $$ select zernio_account_id, removing_account_id from public.workspace_zernio where workspace_id = 990001 $$,
  $$ values ('acc1', null::text) $$, 'the login stays while another connection uses it');

-- ---------------------------------------------------------------------------
-- 5. disconnect_meta_connection
-- ---------------------------------------------------------------------------
set local role service_role;
select is(pg_temp.err($$ select * from public.disconnect_meta_connection(990002, 990011) $$), 'P0002:',
  'another workspace cannot disconnect it');
select is((select provider::text from public.meta_connections where id = 990011), 'meta_token', 'nothing changed');
select results_eq(
  $$ select was_provider::text, removing_account_id from public.disconnect_meta_connection(990001, 990011) $$,
  $$ values ('meta_token', null::text) $$, 'dropping a token leaves the Zernio login');
select results_eq(
  $$ select provider::text, access_token_secret_id is null, status::text from public.meta_connections where id = 990011 $$,
  $$ values ('csv_only', true, 'ok') $$, 'the connection is CSV-only');
select is((select count(*) from public.ad_daily_metrics where workspace_id = 990001), 1::bigint, 'the metrics stay');
select is((select count(*) from public.ads where workspace_id = 990001), 1::bigint, 'and the ads');

select lives_ok($$ select * from public.connect_zernio_ad_account(990001, 'acc1', 'act_990011', null, 'USD') $$,
  'it can be connected again');
select results_eq(
  $$ select was_provider::text, removing_account_id from public.disconnect_meta_connection(990001, 990011) $$,
  $$ values ('zernio', null::text) $$, 'a login another connection uses is kept');
select results_eq(
  $$ select d.was_provider::text, d.removing_account_id from public.meta_connections c,
       public.disconnect_meta_connection(990001, c.id) d where c.ad_account_id = 'act_990013' $$,
  $$ values ('zernio', 'acc1') $$, 'the last one returns the login for removal');
select results_eq(
  $$ select zernio_profile_id, zernio_account_id, removing_account_id from public.workspace_zernio where workspace_id = 990001 $$,
  $$ values ('prof1', null::text, 'acc1') $$, 'the workspace keeps its profile only');
select results_eq(
  $$ select was_provider::text, removing_account_id from public.disconnect_meta_connection(990001, 990011) $$,
  $$ values ('csv_only', 'acc1') $$, 'a second call returns the login again');
select is(pg_temp.err($$ select * from public.connect_zernio_ad_account(990001, 'acc1', 'act_990011', null, 'USD') $$),
  'P0002:zernio_not_connected', 'a removed login cannot be used');

-- A token over the last Zernio connection lets go of the login too.
update public.workspace_zernio set zernio_account_id = 'acc1', removing_account_id = null where workspace_id = 990001;
select lives_ok($$ select * from public.connect_zernio_ad_account(990001, 'acc1', 'act_990011', null, 'USD') $$,
  'after a new sign-in it can be connected again');
update public.workspace_zernio set zernio_profile_id = 'prof2', zernio_account_id = 'acc2' where workspace_id = 990002;
select lives_ok($$ select * from public.connect_zernio_ad_account(990002, 'acc2', 'act_990021', null, 'USD') $$,
  'W2 connects its own');
set local role authenticated;
select pg_temp.sign_in(1);
reset role; -- Seed legacy token data as the database owner.
select is(pg_temp.err($$ select public.set_meta_token(990011, repeat('t', 40)) $$), null, 'a token replaces the last one');
set local role authenticated;
select is(pg_temp.err($$ select private.release_unused_zernio_login(990002) $$), '42501:', 'an owner cannot let go of a login directly');
reset role;
select results_eq(
  $$ select zernio_profile_id, zernio_account_id, removing_account_id from public.workspace_zernio where workspace_id = 990001 $$,
  $$ values ('prof1', null::text, 'acc1') $$, 'its login waits to be removed');
select results_eq(
  $$ select zernio_account_id, removing_account_id from public.workspace_zernio where workspace_id = 990002 $$,
  $$ values ('acc2', null::text) $$, 'and W2 keeps its login');

delete from public.workspaces where id = 990001;
select is((select count(*) from public.workspace_zernio where workspace_id = 990001), 0::bigint,
  'deleting the workspace deletes its row');
select is((select count(*) from public.workspace_zernio where workspace_id = 990002), 1::bigint, 'and no other');

select * from finish();
rollback;
