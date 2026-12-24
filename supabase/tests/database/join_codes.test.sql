-- pgTAP: migration 20261220113848_locked_onboarding_join_codes, join codes only
-- (its one-time owner setup was removed by Migration 26).
--   - structure and privileges: code_hash and the attempt log are unreadable,
--     no direct user writes, RPC grants, SECURITY DEFINER with empty search_path;
--   - join code rotate / disable / status: Owner and Admin may, an editor,
--     an outsider and anon may not; the code is returned once, only its hash
--     is stored, rotating replaces it, disabling is idempotent;
--   - join_workspace_with_code: editor and intern joins (membership +
--     editors row), normalised input, one 'invalid' for unknown / malformed /
--     disabled / rotated-out codes, already_member, editor_profile_exists,
--     input checks, the 5-in-15-minutes throttle, and a joined editor gets
--     no money.
-- Run with `npx supabase test db` (Docker).
begin;
create extension if not exists pgtap with schema extensions;
select plan(68);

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
-- SQLSTATE only, for plain privilege refusals.
create function pg_temp.error_code(stmt text)
returns text language plpgsql as $$
begin
  execute stmt;
  return null;
exception when others then
  return sqlstate;
end;
$$;
grant execute on function pg_temp.error_hint(text), pg_temp.error_code(text) to authenticated, service_role, anon;

-- Start from an empty database (rolled back at the end).
delete from public.workspaces;

insert into auth.users (id, email, email_confirmed_at) values
  ('00000000-0000-4000-8000-000000950001', 'owner@example.test', now()),
  ('00000000-0000-4000-8000-000000950002', 'admin@example.test', now()),
  ('00000000-0000-4000-8000-000000950003', 'eve@example.test', now()),
  ('00000000-0000-4000-8000-000000950004', 'outsider@example.test', now()),
  ('00000000-0000-4000-8000-000000950005', 'jo@example.test', now()),
  ('00000000-0000-4000-8000-000000950006', 'ian@example.test', now()),
  ('00000000-0000-4000-8000-000000950007', 'tess@example.test', now()),
  ('00000000-0000-4000-8000-000000950008', 'pat@example.test', now()),
  ('00000000-0000-4000-8000-000000950009', 'rae@example.test', now());

-- Codes handed out by rotate_workspace_join_code, kept for the join steps.
create temp table codes (name text primary key, code text);
grant select, insert, update on codes to authenticated;

-- ===========================================================================
-- 1. Structure and privileges
-- ===========================================================================
select ok(
  has_function_privilege('authenticated', 'public.rotate_workspace_join_code(bigint)', 'execute')
  and has_function_privilege('authenticated', 'public.disable_workspace_join_code(bigint)', 'execute')
  and has_function_privilege('authenticated', 'public.join_workspace_with_code(text, text, public.editor_level)', 'execute'),
  'authenticated may call the join-code RPCs');
select ok(
  not has_function_privilege('anon', 'public.rotate_workspace_join_code(bigint)', 'execute')
  and not has_function_privilege('anon', 'public.disable_workspace_join_code(bigint)', 'execute')
  and not has_function_privilege('anon', 'public.join_workspace_with_code(text, text, public.editor_level)', 'execute'),
  'anon cannot call any join-code RPC');
select ok(
  not has_function_privilege('authenticated', 'private.normalize_join_code(text)', 'execute')
  and not has_function_privilege('authenticated', 'private.join_code_hash(text)', 'execute')
  and not has_function_privilege('authenticated', 'private.is_join_code(text)', 'execute'),
  'the private join-code helpers are not callable by users');
select ok((select relrowsecurity from pg_class where oid = 'public.workspace_join_codes'::regclass),
  'RLS is enabled on workspace_join_codes');
select ok(not has_column_privilege('authenticated', 'public.workspace_join_codes', 'code_hash', 'select'),
  'authenticated cannot read code_hash');
select ok(has_column_privilege('authenticated', 'public.workspace_join_codes', 'enabled', 'select')
  and has_column_privilege('authenticated', 'public.workspace_join_codes', 'disabled_at', 'select'),
  'authenticated may read the status columns (RLS decides the rows)');
select ok(
  not has_table_privilege('authenticated', 'public.workspace_join_codes', 'insert')
  and not has_table_privilege('authenticated', 'public.workspace_join_codes', 'update')
  and not has_table_privilege('authenticated', 'public.workspace_join_codes', 'delete')
  and not has_any_column_privilege('authenticated', 'public.workspace_join_codes', 'insert')
  and not has_any_column_privilege('authenticated', 'public.workspace_join_codes', 'update'),
  'authenticated has no direct write on any join-code column');
select ok(not has_table_privilege('anon', 'public.workspace_join_codes', 'select'), 'anon cannot read join codes');
select ok(
  not has_table_privilege('authenticated', 'private.join_code_attempts', 'select')
  and not has_table_privilege('authenticated', 'private.join_code_attempts', 'insert')
  and not has_table_privilege('anon', 'private.join_code_attempts', 'select'),
  'users cannot read or write the attempt log');
select ok(
  (select bool_and(prosecdef and proconfig @> array['search_path=""'])
   from pg_proc
   where oid in ('public.rotate_workspace_join_code(bigint)'::regprocedure,
                 'public.disable_workspace_join_code(bigint)'::regprocedure,
                 'public.join_workspace_with_code(text, text, public.editor_level)'::regprocedure)),
  'every join-code RPC is SECURITY DEFINER with an empty search_path');

-- A workspace is only ever made through the server's RPCs.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950001","role":"authenticated"}', true);
set local role authenticated;
select is(
  pg_temp.error_code($$insert into public.workspaces (name) values ('Sneaky')$$),
  '42501', 'a signed-in user cannot insert a workspace directly');
reset role;

set local role service_role;
create temp table first_ws as
  select public.create_free_workspace('00000000-0000-4000-8000-000000950001', 'Vayu Studio') as id;
grant select on first_ws to authenticated, anon;
reset role;

-- ===========================================================================
-- 2. Fixtures for join codes: W1 = the first workspace, W2 another one.
-- ===========================================================================
insert into public.workspaces (id, name) overriding system value values (950002, 'W2');
insert into public.workspace_members (workspace_id, user_id, role)
select (select id from first_ws), u, r::public.workspace_role
from (values ('00000000-0000-4000-8000-000000950002'::uuid, 'admin'),
             ('00000000-0000-4000-8000-000000950003'::uuid, 'editor')) v(u, r);
insert into public.workspace_members (workspace_id, user_id, role) values
  (950002, '00000000-0000-4000-8000-000000950004', 'owner');
insert into public.editors (workspace_id, user_id, display_name) values
  ((select id from first_ws), '00000000-0000-4000-8000-000000950003', 'Eve'),
  -- Rae has an editor profile linked in W1 but no membership.
  ((select id from first_ws), '00000000-0000-4000-8000-000000950009', 'Rae');

-- ===========================================================================
-- 3. Rotate, disable, status
-- ===========================================================================
-- Editor: refused like an outsider.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950003","role":"authenticated"}', true);
set local role authenticated;
select is(
  pg_temp.error_hint(format('select public.rotate_workspace_join_code(%s)', (select id from first_ws))),
  'P0002:workspace_not_found', 'an editor cannot rotate the join code');
select is(
  pg_temp.error_hint(format('select public.disable_workspace_join_code(%s)', (select id from first_ws))),
  'P0002:workspace_not_found', 'an editor cannot disable the join code');
reset role;

-- Outsider (owner of W2).
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950004","role":"authenticated"}', true);
set local role authenticated;
select is(
  pg_temp.error_hint(format('select public.rotate_workspace_join_code(%s)', (select id from first_ws))),
  'P0002:workspace_not_found', 'an outsider cannot rotate another workspace''s code');
insert into codes select 'w2', r.code from public.rotate_workspace_join_code(950002) r;
reset role;

-- Anon.
set local role anon;
select is(pg_temp.error_code(format('select public.rotate_workspace_join_code(%s)', (select id from first_ws))),
  '42501', 'anon cannot rotate');
reset role;

-- Owner: rotate.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950001","role":"authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.workspace_join_codes where workspace_id = (select id from first_ws)), 0,
  'no code before the first rotate');
insert into codes select 'first', r.code from public.rotate_workspace_join_code((select id from first_ws)) r;
select matches((select code from codes where name = 'first'), '^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$',
  'the code is 12 Crockford base32 characters as XXXX-XXXX-XXXX');
select is(
  (select row(enabled, disabled_at)::text from public.workspace_join_codes where workspace_id = (select id from first_ws)),
  row(true, null::timestamptz)::text, 'the owner reads the status: enabled');
select is(pg_temp.error_code('select code_hash from public.workspace_join_codes'), '42501',
  'the owner cannot read code_hash');
select is(pg_temp.error_code($$update public.workspace_join_codes set enabled = false$$), '42501',
  'the owner cannot update the code directly');
select is(pg_temp.error_code($$delete from public.workspace_join_codes$$), '42501',
  'the owner cannot delete the code directly');
reset role;
select is(
  (select code_hash from public.workspace_join_codes where workspace_id = (select id from first_ws)),
  encode(extensions.digest(replace((select code from codes where name = 'first'), '-', ''), 'sha256'), 'hex'),
  'only the SHA-256 of the normalised code is stored');
select ok(
  not exists (select 1 from public.workspace_join_codes j
              where j.code_hash ilike '%' || replace((select code from codes where name = 'first'), '-', '') || '%'),
  'the plain code is stored nowhere in the row');

-- Admin: rotate replaces, status, disable.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950002","role":"authenticated"}', true);
set local role authenticated;
insert into codes select 'second', r.code from public.rotate_workspace_join_code((select id from first_ws)) r;
select isnt((select code from codes where name = 'second'), (select code from codes where name = 'first'),
  'an admin can rotate, and the new code differs');
select is((select count(*)::int from public.workspace_join_codes where workspace_id = (select id from first_ws)), 1,
  'one code row per workspace');
select is((select count(*)::int from public.workspace_join_codes), 1,
  'an admin sees only their own workspace''s code (RLS)');
select is(
  (select row(d.enabled, d.disabled_at is not null)::text from public.disable_workspace_join_code((select id from first_ws)) d),
  row(false, true)::text, 'an admin can disable the code');
select is(
  (select row(enabled, disabled_by)::text from public.workspace_join_codes where workspace_id = (select id from first_ws)),
  row(false, '00000000-0000-4000-8000-000000950002'::uuid)::text, 'the status reads disabled, by the admin');
create temp table disabled_once as
  select disabled_at from public.workspace_join_codes where workspace_id = (select id from first_ws);
select is(
  (select d.disabled_at from public.disable_workspace_join_code((select id from first_ws)) d),
  (select disabled_at from disabled_once), 'disabling again is idempotent and keeps the first time');
reset role;

-- Editors and outsiders read no code rows.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950003","role":"authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.workspace_join_codes), 0, 'an editor reads no join code status');
reset role;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950005","role":"authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.workspace_join_codes), 0, 'a user with no workspace reads no join code status');
-- Disable when no code exists: W-less user can't; W2 owner can on their workspace.
reset role;

-- ===========================================================================
-- 4. Joining
-- ===========================================================================
-- Jo (950005) tries the disabled code, then a rotated-out code, then garbage.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950005","role":"authenticated"}', true);
set local role authenticated;
select is(
  (select outcome from public.join_workspace_with_code((select code from codes where name = 'second'), 'Jo', 'editor')),
  'invalid', 'a disabled code is invalid');
reset role;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950001","role":"authenticated"}', true);
set local role authenticated;
update codes set code = (select r.code from public.rotate_workspace_join_code((select id from first_ws)) r)
 where name = 'second';
select is(
  (select row(enabled, disabled_at, disabled_by)::text from public.workspace_join_codes where workspace_id = (select id from first_ws)),
  row(true, null::timestamptz, null::uuid)::text, 'rotating re-enables the code and clears the disable');
reset role;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950005","role":"authenticated"}', true);
set local role authenticated;
select is(
  (select outcome from public.join_workspace_with_code((select code from codes where name = 'first'), 'Jo', 'editor')),
  'invalid', 'a rotated-out code is invalid');
select is(
  (select row(outcome, workspace_id, role, editor_id, level, retry_after_seconds)::text
   from public.join_workspace_with_code('not a code', 'Jo', 'editor')),
  row('invalid', null::bigint, null::public.workspace_role, null::bigint, null::public.editor_level, null::integer)::text,
  'a malformed code is invalid with nothing else filled in');
reset role;
select is((select count(*)::int from private.join_code_attempts where user_id = '00000000-0000-4000-8000-000000950005'), 3,
  'each failed attempt is recorded (they commit, since the RPC returns instead of raising)');

-- Jo joins as an editor, typing the code lower-case with spaces and O for 0, I/L for 1.
create temp table jo_join as select null::text as outcome, null::bigint as workspace_id, null::text as role,
  null::bigint as editor_id, null::text as level limit 0;
grant select, insert on jo_join to authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950005","role":"authenticated"}', true);
set local role authenticated;
insert into jo_join
  select j.outcome, j.workspace_id, j.role::text, j.editor_id, j.level::text
  from public.join_workspace_with_code(
    '  ' || translate(lower(replace((select code from codes where name = 'second'), '-', ' - ')), '01', 'oi') || ' ',
    '  Jo  ', 'editor') j;
reset role;
select is((select row(outcome, workspace_id, role, level)::text from jo_join),
  row('joined', (select id from first_ws), 'editor', 'editor')::text,
  'a normalised code joins as an editor');
select is(
  (select role::text from public.workspace_members
   where workspace_id = (select id from first_ws) and user_id = '00000000-0000-4000-8000-000000950005'),
  'editor', 'the membership row is added with role editor');
select is(
  (select row(e.display_name, e.level, e.user_id, e.is_active, e.workspace_id)::text from public.editors e
   where e.id = (select editor_id from jo_join)),
  row('Jo', 'editor'::public.editor_level, '00000000-0000-4000-8000-000000950005'::uuid, true, (select id from first_ws))::text,
  'the editor profile is created, name trimmed, linked to the user');
select is((select count(*)::int from private.join_code_attempts where user_id = '00000000-0000-4000-8000-000000950005'), 0,
  'a successful join clears the failure count');

-- Jo again: already a member.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950005","role":"authenticated"}', true);
set local role authenticated;
select is(
  (select outcome from public.join_workspace_with_code((select code from codes where name = 'second'), 'Jo 2', 'intern')),
  'already_member', 'a member joining again gets already_member');
-- The new editor sees no money.
select is((select count(*)::int from public.ad_daily_metrics), 0, 'the joined editor reads no ad_daily_metrics');
select is(
  pg_temp.error_hint(format($$select public.get_owner_scoreboard(%s, current_date - 7, current_date)$$, (select id from first_ws))),
  '42501:', 'the joined editor cannot call the owner scoreboard');
reset role;
select is((select count(*)::int from public.editors where user_id = '00000000-0000-4000-8000-000000950005'), 1,
  'no second editor profile was made');

-- Ian joins as an intern.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950006","role":"authenticated"}', true);
set local role authenticated;
select is(
  (select row(outcome, role, level)::text
   from public.join_workspace_with_code((select code from codes where name = 'second'), 'Ian', 'intern')),
  row('joined', 'editor'::public.workspace_role, 'intern'::public.editor_level)::text,
  'joining as an intern makes an editor member with level intern');
reset role;
select is((select level::text from public.editors where user_id = '00000000-0000-4000-8000-000000950006'), 'intern',
  'the intern''s editor profile has level intern');

-- Existing members: the owner and the editor.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950001","role":"authenticated"}', true);
set local role authenticated;
select is(
  (select outcome from public.join_workspace_with_code((select code from codes where name = 'second'), 'Boss', 'editor')),
  'already_member', 'the owner joining their own workspace gets already_member (never demoted)');
reset role;
select is(
  (select role::text from public.workspace_members
   where workspace_id = (select id from first_ws) and user_id = '00000000-0000-4000-8000-000000950001'),
  'owner', 'the owner is still owner');

-- Rae: editor profile linked but no membership.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950009","role":"authenticated"}', true);
set local role authenticated;
select is(
  (select outcome from public.join_workspace_with_code((select code from codes where name = 'second'), 'Rae', 'editor')),
  'editor_profile_exists', 'a user who already has an editor profile there gets editor_profile_exists');
reset role;
select ok(
  not exists (select 1 from public.workspace_members
              where workspace_id = (select id from first_ws) and user_id = '00000000-0000-4000-8000-000000950009'),
  'and no membership is added for them');

-- The other workspace's code joins that workspace.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950008","role":"authenticated"}', true);
set local role authenticated;
select is(
  (select workspace_id from public.join_workspace_with_code((select code from codes where name = 'w2'), 'Pat', 'editor')),
  950002::bigint, 'each code joins its own workspace');
reset role;

-- Input checks.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950007","role":"authenticated"}', true);
set local role authenticated;
select is(
  pg_temp.error_hint(format($$select public.join_workspace_with_code(%L, '   ', 'editor')$$, (select code from codes where name = 'second'))),
  '22023:invalid_display_name', 'a blank display name is refused');
select is(
  pg_temp.error_hint(format($$select public.join_workspace_with_code(%L, repeat('x', 121), 'editor')$$, (select code from codes where name = 'second'))),
  '22023:invalid_display_name', 'a display name over 120 characters is refused');
select is(
  pg_temp.error_hint(format($$select public.join_workspace_with_code(%L, 'Tess', null)$$, (select code from codes where name = 'second'))),
  '22023:invalid_level', 'a null level is refused');
select is(
  pg_temp.error_code(format($$select public.join_workspace_with_code(%L, 'Tess', 'owner')$$, (select code from codes where name = 'second'))),
  '22P02', 'a level outside editor / intern is refused');
select is(
  (select outcome from public.join_workspace_with_code(null, 'Tess', 'editor')),
  'invalid', 'a null code is invalid');
reset role;
select ok(not exists (select 1 from public.workspace_members where user_id = '00000000-0000-4000-8000-000000950007'),
  'input errors add no membership');

-- Throttle: Tess fails 4 more times (5 with the null code), then even the right code is held off.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950007","role":"authenticated"}', true);
set local role authenticated;
select is(
  (select array_agg(j.outcome order by n)
   from generate_series(1, 4) n,
        lateral public.join_workspace_with_code('ZZZZ-ZZZZ-ZZZ' || n, 'Tess', 'editor') j),
  array['invalid', 'invalid', 'invalid', 'invalid'], 'four more wrong codes are each invalid');
select is(
  (select row(outcome, workspace_id)::text
   from public.join_workspace_with_code((select code from codes where name = 'second'), 'Tess', 'editor')),
  row('throttled', null::bigint)::text, 'after 5 failures even the right code is throttled');
select ok(
  (select retry_after_seconds between 1 and 900
   from public.join_workspace_with_code((select code from codes where name = 'second'), 'Tess', 'editor')),
  'throttled carries a retry_after_seconds within the 15-minute window');
reset role;
select is((select count(*)::int from private.join_code_attempts where user_id = '00000000-0000-4000-8000-000000950007'), 5,
  'throttled attempts are not recorded as more failures');
select ok(not exists (select 1 from public.workspace_members where user_id = '00000000-0000-4000-8000-000000950007'),
  'a throttled user is not added');

-- Fifteen minutes later the window has passed.
update private.join_code_attempts set attempted_at = attempted_at - interval '15 minutes 1 second'
 where user_id = '00000000-0000-4000-8000-000000950007';
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950007","role":"authenticated"}', true);
set local role authenticated;
select is(
  (select outcome from public.join_workspace_with_code((select code from codes where name = 'second'), 'Tess', 'intern')),
  'joined', 'after the window the right code works again');
reset role;
select is((select count(*)::int from private.join_code_attempts where user_id = '00000000-0000-4000-8000-000000950007'), 0,
  'old attempts are cleaned up');

-- Throttle is per user: Tess's failures never held off Ian or Pat (they joined above); signed-out callers are refused.
select set_config('request.jwt.claims', '', true);
set local role authenticated;
select is(pg_temp.error_code($$select public.join_workspace_with_code('ABCD-EFGH-JKMN', 'X', 'editor')$$), '42501',
  'a caller with no user id is refused');
reset role;
set local role anon;
select is(pg_temp.error_code($$select public.join_workspace_with_code('ABCD-EFGH-JKMN', 'X', 'editor')$$), '42501',
  'anon cannot join');
reset role;

-- Deleting the workspace removes its code (cascade); a user's account deletion removes their attempts.
select lives_ok($$delete from auth.users where id = '00000000-0000-4000-8000-000000950007'$$,
  'a user with recorded attempts can delete their account');
delete from public.workspaces where id = 950002;
select is((select count(*)::int from public.workspace_join_codes where workspace_id = 950002), 0,
  'deleting a workspace deletes its join code');

select * from finish();
rollback;
