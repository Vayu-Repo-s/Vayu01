-- pgTAP: migration 20261224064356_open_workspace_creation.
--   - create_free_workspace: service_role only; a confirmed email and a valid
--     name are all it needs; no limit per user; owner, default settings and no
--     billing row, so full access;
--   - it gives nobody a way into another workspace;
--   - the setup key and creation-grant objects are gone.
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
grant execute on function pg_temp.error_hint(text) to authenticated, service_role, anon;

delete from public.workspaces;
insert into auth.users (id, email, email_confirmed_at) values
  ('00000000-0000-4000-8000-000000980001', 'one@open.test', now()),
  ('00000000-0000-4000-8000-000000980002', 'two@open.test', now()),
  ('00000000-0000-4000-8000-000000980003', 'unconfirmed@open.test', null);
create temp table made (name text primary key, id bigint);
grant select, insert on made to authenticated, service_role;

-- ===========================================================================
-- 1. Privileges and removed objects
-- ===========================================================================
select ok(
  has_function_privilege('service_role', 'public.create_free_workspace(uuid, text)', 'execute')
  and not has_function_privilege('authenticated', 'public.create_free_workspace(uuid, text)', 'execute')
  and not has_function_privilege('anon', 'public.create_free_workspace(uuid, text)', 'execute'),
  'create_free_workspace is service_role only, so a client can''t skip the plan');
select ok(prosecdef and proconfig @> array['search_path=""'], 'it is SECURITY DEFINER with an empty search_path')
from pg_proc where oid = 'public.create_free_workspace(uuid, text)'::regprocedure;
select is((select count(*)::int from pg_proc
           where proname like '%creation_grant%' or proname like '%instance_setup%'
              or proname in ('create_workspace', 'create_initial_workspace', 'is_onboarding_open')), 0,
  'the setup and grant functions are gone');
select hasnt_table('private'::name, 'instance_setup'::name, 'the setup lock is gone');
select hasnt_table('private'::name, 'workspace_creation_grants'::name, 'the grants table is gone');

-- ===========================================================================
-- 2. Refusals
-- ===========================================================================
set local role service_role;
select is(pg_temp.error_hint($$select public.create_free_workspace('00000000-0000-4000-8000-000000980003', 'A')$$),
  '42501:email_unconfirmed', 'an unconfirmed email is refused');
select is(pg_temp.error_hint($$select public.create_free_workspace('00000000-0000-4000-8000-0000009800ff', 'A')$$),
  '42501:email_unconfirmed', 'an unknown user is refused');
select is(pg_temp.error_hint($$select public.create_free_workspace(null, 'A')$$),
  '42501:email_unconfirmed', 'a null user is refused');
select is(pg_temp.error_hint($$select public.create_free_workspace('00000000-0000-4000-8000-000000980001', '  ')$$),
  '22023:invalid_workspace_name', 'a blank name is refused');
select is(pg_temp.error_hint($$select public.create_free_workspace('00000000-0000-4000-8000-000000980001', repeat('x', 121))$$),
  '22023:invalid_workspace_name', 'a name over 120 characters is refused');

-- ===========================================================================
-- 3. Creation, as often as somebody likes
-- ===========================================================================
insert into made select 'one-' || n, public.create_free_workspace('00000000-0000-4000-8000-000000980001', '  Brand ' || n || ' ')
from generate_series(1, 5) n;
insert into made values ('two', public.create_free_workspace('00000000-0000-4000-8000-000000980002', 'Other'));
reset role;

select is((select count(*)::int from public.workspace_members
           where user_id = '00000000-0000-4000-8000-000000980001' and role = 'owner'), 5,
  'one login owns every workspace it made');
select is((select name from public.workspaces where id = (select id from made where name = 'one-3')), 'Brand 3', 'the name is trimmed');
select is((select count(*)::int from public.workspace_members), 6, 'the creator is the only member');
select is((select count(*)::int from public.workspace_settings), 6, 'each has default settings');
select is((select count(*)::int from public.workspace_billing), 0, 'none has a billing row');
select ok(not exists (select 1 from private.user_trial_claims where user_id::text like '%9800__'), 'and no trial is used up');

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000980001","role":"authenticated"}', true);
set local role authenticated;
select is((select access from public.get_workspace_billing((select id from made where name = 'one-5'))), 'full', 'the owner has full access');
select is((select count(*)::int from public.workspaces), 5, 'and sees only their own workspaces');
reset role;

select * from finish();
rollback;
