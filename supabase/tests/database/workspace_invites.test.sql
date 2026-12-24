-- pgTAP: migration 20261219093021_workspace_invites.
--   - structure and privileges: RLS on, token_hash unreadable, no direct
--     user writes, RPC grants, no FK from actor columns to auth.users;
--   - create_workspace_invite: email normalisation, one-time token and its
--     SHA-256 hash, 7-day expiry, who may invite whom, one pending invite
--     per email and per editor, archived / linked / foreign editor refusals;
--   - RLS: Owner/Admin read; editors, outsiders and anon see nothing;
--   - accept_workspace_invite: one uniform error for an unknown, malformed,
--     expired, revoked or used token and for a wrong or unconfirmed email;
--     joins atomically, links the editor profile, never demotes a member;
--   - revoke_workspace_invite, the closed / immutable invite guards, and
--     who may close an expired invite when re-inviting;
--   - an accepted editor gets their own scores but no money and no owner RPC;
--   - deleting any actor's account leaves invite history unchanged.
-- Run with `npx supabase test db` (Docker).
begin;
create extension if not exists pgtap with schema extensions;
select plan(98);

-- ---------------------------------------------------------------------------
-- Fixtures
--   W1 940001: owner O, admin M, editor member E (editor Eve 940201).
--   W2 940002: owner X (outsider to W1).
--   Editors in W1: Ivy 940202, Arch 940203 (archived), Free 940204, Gil 940206,
--   Hal 940207, Spare 940208 (all without a login); W2: Other 940205.
--   Invitees: Ivy, Adam, Wren (never invited), Una (unconfirmed email),
--   Lat, Fred, Gil, Hal.
-- ---------------------------------------------------------------------------
insert into public.workspaces (id, name) overriding system value values (940001, 'W1'), (940002, 'W2');
insert into auth.users (id, email, email_confirmed_at) values
  ('00000000-0000-4000-8000-000000940001', 'owner@example.test', now()),
  ('00000000-0000-4000-8000-000000940002', 'admin@example.test', now()),
  ('00000000-0000-4000-8000-000000940003', 'eve@example.test', now()),
  ('00000000-0000-4000-8000-000000940004', 'outsider@example.test', now()),
  ('00000000-0000-4000-8000-000000940005', 'Ivy@Example.test', now()),
  ('00000000-0000-4000-8000-000000940006', 'adam@example.test', now()),
  ('00000000-0000-4000-8000-000000940007', 'wren@example.test', now()),
  ('00000000-0000-4000-8000-000000940008', 'una@example.test', null),
  ('00000000-0000-4000-8000-000000940009', 'lat@example.test', now()),
  ('00000000-0000-4000-8000-000000940010', 'fred@example.test', now()),
  ('00000000-0000-4000-8000-000000940011', 'gil@example.test', now()),
  ('00000000-0000-4000-8000-000000940012', 'hal@example.test', now());
insert into public.workspace_members (workspace_id, user_id, role) values
  (940001, '00000000-0000-4000-8000-000000940001', 'owner'),
  (940001, '00000000-0000-4000-8000-000000940002', 'admin'),
  (940001, '00000000-0000-4000-8000-000000940003', 'editor'),
  (940002, '00000000-0000-4000-8000-000000940004', 'owner');
insert into public.editors (id, workspace_id, user_id, display_name, is_active) overriding system value values
  (940201, 940001, '00000000-0000-4000-8000-000000940003', 'Eve', true),
  (940202, 940001, null, 'Ivy', true),
  (940203, 940001, null, 'Arch', false),
  (940204, 940001, null, 'Free', true),
  (940205, 940002, null, 'Other', true),
  (940206, 940001, null, 'Gil', true),
  (940207, 940001, null, 'Hal', true),
  (940208, 940001, null, 'Spare', true);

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
-- SQLSTATE only, for plain privilege refusals (Postgres adds its own hint).
create function pg_temp.error_code(stmt text)
returns text language plpgsql as $$
begin
  execute stmt;
  return null;
exception when others then
  return sqlstate;
end;
$$;
-- Every object key anywhere in a JSON document.
create function pg_temp.json_keys(doc jsonb)
returns setof text language plpgsql as $$
declare
  item record;
begin
  if jsonb_typeof(doc) = 'object' then
    for item in select * from jsonb_each(doc) loop
      return next item.key;
      return query select * from pg_temp.json_keys(item.value);
    end loop;
  elsif jsonb_typeof(doc) = 'array' then
    for item in select value from jsonb_array_elements(doc) loop
      return query select * from pg_temp.json_keys(item.value);
    end loop;
  end if;
end;
$$;

-- Tokens handed out by create_workspace_invite, kept for the accept steps.
create temp table tokens (name text primary key, invite_id bigint, token text);
grant select, insert on tokens to authenticated;

-- ===========================================================================
-- 1. Structure and privileges
-- ===========================================================================
select has_table('public', 'workspace_invites', 'workspace_invites exists');
select ok((select relrowsecurity from pg_class where oid = 'public.workspace_invites'::regclass),
  'RLS is enabled on workspace_invites');
select ok(not has_column_privilege('authenticated', 'public.workspace_invites', 'token_hash', 'select'),
  'authenticated cannot read token_hash');
select ok(has_column_privilege('authenticated', 'public.workspace_invites', 'email', 'select'),
  'authenticated may read the other invite columns (RLS decides the rows)');
select ok(
  not has_table_privilege('authenticated', 'public.workspace_invites', 'insert')
  and not has_table_privilege('authenticated', 'public.workspace_invites', 'update')
  and not has_table_privilege('authenticated', 'public.workspace_invites', 'delete')
  and not has_any_column_privilege('authenticated', 'public.workspace_invites', 'insert')
  and not has_any_column_privilege('authenticated', 'public.workspace_invites', 'update'),
  'authenticated has no direct write on any invite column');
select ok(not has_table_privilege('anon', 'public.workspace_invites', 'select'), 'anon cannot read invites');
select ok(
  not has_function_privilege('anon', 'public.create_workspace_invite(bigint, text, public.workspace_role, bigint)', 'execute')
  and not has_function_privilege('anon', 'public.revoke_workspace_invite(bigint, bigint)', 'execute')
  and not has_function_privilege('anon', 'public.accept_workspace_invite(text)', 'execute'),
  'anon cannot call any invite RPC');
select ok(
  has_function_privilege('authenticated', 'public.create_workspace_invite(bigint, text, public.workspace_role, bigint)', 'execute')
  and has_function_privilege('authenticated', 'public.revoke_workspace_invite(bigint, bigint)', 'execute')
  and has_function_privilege('authenticated', 'public.accept_workspace_invite(text)', 'execute'),
  'authenticated may call the invite RPCs');
select is(
  (select count(*)::int
   from pg_constraint c
   where c.conrelid = 'public.workspace_invites'::regclass
     and c.contype = 'f'
     and c.confrelid = 'auth.users'::regclass),
  0, 'no FK from workspace_invites to auth.users');
select ok(
  (select prosecdef and proconfig @> array['search_path=""']
   from pg_proc where oid = 'public.accept_workspace_invite(text)'::regprocedure),
  'accept_workspace_invite is SECURITY DEFINER with an empty search_path');

-- ===========================================================================
-- 2. Creating invites
-- ===========================================================================
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000940001","role":"authenticated"}', true);
set local role authenticated;
insert into tokens
  select 'ivy', i.id, i.token
  from public.create_workspace_invite(940001, '  Ivy@Example.TEST ', 'editor', 940202) i;
insert into tokens
  select 'adam', i.id, i.token
  from public.create_workspace_invite(940001, 'adam@example.test', 'admin') i;
insert into tokens
  select 'una', i.id, i.token
  from public.create_workspace_invite(940001, 'una@example.test', 'editor') i;
select is(
  pg_temp.error_hint($$select public.create_workspace_invite(940001, 'IVY@example.test', 'admin')$$),
  '23505:', 'a second pending invite for the same email (any case) is refused');
select is(
  pg_temp.error_code($$select public.create_workspace_invite(940001, 'someone@example.test', 'editor', 940202)$$),
  '23505', 'a second pending invite for the same editor profile is refused');
select is(
  pg_temp.error_hint($$select public.create_workspace_invite(940001, 'o2@example.test', 'owner')$$),
  '22023:invalid_invite_role', 'nobody can be invited as owner');
select is(
  pg_temp.error_hint($$select public.create_workspace_invite(940001, 'not-an-email', 'editor')$$),
  '22023:invalid_email', 'an invalid email is refused');
select is(
  pg_temp.error_hint($$select public.create_workspace_invite(940001, 'a b@example.test', 'editor')$$),
  '22023:invalid_email', 'an email with a space is refused');
select is(
  pg_temp.error_hint($$select public.create_workspace_invite(940001, 'x@example.test', 'admin', 940204)$$),
  '22023:invite_editor_role', 'only an editor invite can name an editor profile');
select is(
  pg_temp.error_hint($$select public.create_workspace_invite(940001, 'x@example.test', 'editor', 940203)$$),
  '23514:editor_archived', 'an archived editor profile cannot be invited');
select is(
  pg_temp.error_hint($$select public.create_workspace_invite(940001, 'x@example.test', 'editor', 940201)$$),
  '23514:editor_already_linked', 'an editor profile that already has a login cannot be invited');
select is(
  pg_temp.error_code($$select public.create_workspace_invite(940001, 'x@example.test', 'editor', 940205)$$),
  '23503', 'an editor profile from another workspace cannot be invited');
select is(
  pg_temp.error_hint($$select public.create_workspace_invite(940002, 'x@example.test', 'editor')$$),
  'P0002:workspace_not_found', 'an owner cannot invite into a workspace they are not in');
select is((select count(*)::int from public.workspace_invites), 3, 'the owner reads every invite of the workspace');
select is(pg_temp.error_code($$select token_hash from public.workspace_invites$$), '42501',
  'the owner cannot read token_hash');
select is(
  pg_temp.error_code($$insert into public.workspace_invites (workspace_id, email, role, token_hash)
    values (940001, 'd@example.test', 'editor', repeat('a', 64))$$),
  '42501', 'the owner cannot insert an invite directly');
select is(
  pg_temp.error_code($$update public.workspace_invites set revoked_at = now()$$),
  '42501', 'the owner cannot update an invite directly');
select is(
  pg_temp.error_code($$delete from public.workspace_invites$$),
  '42501', 'the owner cannot delete an invite directly');
reset role;

select is((select email from public.workspace_invites where id = (select invite_id from tokens where name = 'ivy')),
  'ivy@example.test', 'the email is stored trimmed and lowercase');
select ok((select token ~ '^[A-Za-z0-9_-]{43}$' from tokens where name = 'ivy'),
  'the token is 43 base64url characters (32 random bytes)');
select is(
  (select i.token_hash from public.workspace_invites i where i.id = t.invite_id),
  encode(extensions.digest(t.token, 'sha256'), 'hex'),
  'token_hash is the SHA-256 hex digest of the token')
from tokens t where t.name = 'ivy';
select is(
  (select count(*)::int from public.workspace_invites i, tokens t
   where to_jsonb(i)::text like '%' || t.token || '%'),
  0, 'no raw token is stored in any invite row');
select is(
  (select expires_at - created_at from public.workspace_invites where id = (select invite_id from tokens where name = 'ivy')),
  interval '7 days', 'an invite expires 7 days after it is created');
select is(
  (select invited_by from public.workspace_invites where id = (select invite_id from tokens where name = 'ivy')),
  '00000000-0000-4000-8000-000000940001'::uuid, 'invited_by records the inviter');
select is((select count(distinct token)::int from tokens), (select count(*)::int from tokens), 'each invite gets its own token');

-- Admin: editors only.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000940002","role":"authenticated"}', true);
set local role authenticated;
insert into tokens
  select 'fred', i.id, i.token
  from public.create_workspace_invite(940001, 'fred@example.test', 'editor', 940204) i;
select is(
  pg_temp.error_hint($$select public.create_workspace_invite(940001, 'boss@example.test', 'admin')$$),
  '42501:invite_owner_only', 'an admin cannot invite an admin');
select is((select count(*)::int from public.workspace_invites), 4, 'an admin reads every invite of the workspace');
reset role;
select is((select invited_by from public.workspace_invites where id = (select invite_id from tokens where name = 'fred')),
  '00000000-0000-4000-8000-000000940002'::uuid, 'an admin can invite an editor');

-- Editor and outsider: nothing.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000940003","role":"authenticated"}', true);
set local role authenticated;
select is(
  pg_temp.error_hint($$select public.create_workspace_invite(940001, 'y@example.test', 'editor')$$),
  'P0002:workspace_not_found', 'an editor cannot invite');
select is((select count(*)::int from public.workspace_invites), 0, 'an editor sees no invites');
select is(
  pg_temp.error_hint(format('select public.revoke_workspace_invite(940001, %s)', (select invite_id from tokens where name = 'una'))),
  'P0002:invite_not_found', 'an editor cannot revoke an invite');
reset role;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000940004","role":"authenticated"}', true);
set local role authenticated;
select is(
  pg_temp.error_hint($$select public.create_workspace_invite(940001, 'y@example.test', 'editor')$$),
  'P0002:workspace_not_found', 'an outsider cannot invite into another workspace');
select is((select count(*)::int from public.workspace_invites), 0, 'an outsider sees no invites');
select is(
  pg_temp.error_hint(format('select public.revoke_workspace_invite(940001, %s)', (select invite_id from tokens where name = 'una'))),
  'P0002:invite_not_found', 'an outsider cannot revoke an invite');
reset role;

select set_config('request.jwt.claims', '{"role":"anon"}', true);
set local role anon;
select is(pg_temp.error_code($$select id from public.workspace_invites$$), '42501', 'anon cannot read invites');
select is(pg_temp.error_code($$select public.accept_workspace_invite('x')$$), '42501', 'anon cannot accept');
reset role;

-- ===========================================================================
-- 3. Accept: one uniform error for every failure
-- ===========================================================================
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
set local role authenticated;
select is(
  pg_temp.error_code(format('select public.accept_workspace_invite(%L)', (select token from tokens where name = 'ivy'))),
  '42501', 'accepting needs a signed-in user');
reset role;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000940007","role":"authenticated"}', true);
set local role authenticated;
select is(
  pg_temp.error_hint(format('select public.accept_workspace_invite(%L)', (select token from tokens where name = 'ivy'))),
  'P0002:invite_invalid', 'a valid token for another email is refused');
select is(pg_temp.error_hint($$select public.accept_workspace_invite('abc')$$),
  'P0002:invite_invalid', 'a malformed token gets the same error');
select is(pg_temp.error_hint($$select public.accept_workspace_invite(repeat('A', 43))$$),
  'P0002:invite_invalid', 'an unknown well-formed token gets the same error');
select is(pg_temp.error_hint($$select public.accept_workspace_invite(null)$$),
  'P0002:invite_invalid', 'a null token gets the same error');
reset role;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000940008","role":"authenticated"}', true);
set local role authenticated;
select is(
  pg_temp.error_hint(format('select public.accept_workspace_invite(%L)', (select token from tokens where name = 'una'))),
  'P0002:invite_invalid', 'an unconfirmed email cannot accept, even with its own token');
reset role;

select is(
  (select count(*)::int from public.workspace_members
   where user_id in ('00000000-0000-4000-8000-000000940007', '00000000-0000-4000-8000-000000940008')),
  0, 'failed accepts add no member');
select is(
  (select count(*)::int from public.workspace_invites where workspace_id in (940001, 940002) and accepted_at is not null),
  0, 'failed accepts leave every invite pending');

-- ===========================================================================
-- 4. Accept: success
-- ===========================================================================
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000940005","role":"authenticated"}', true);
set local role authenticated;
create temp table ivy_accept on commit drop as
  select * from public.accept_workspace_invite((select token from tokens where name = 'ivy'));
select is(
  pg_temp.error_hint(format('select public.accept_workspace_invite(%L)', (select token from tokens where name = 'ivy'))),
  'P0002:invite_invalid', 'a used token cannot be accepted again');
reset role;

select results_eq(
  $$select workspace_id, role::text, editor_id from ivy_accept$$,
  $$values (940001::bigint, 'editor'::text, 940202::bigint)$$,
  'accept returns the workspace, role and editor profile (email matched case-insensitively)');
select is(
  (select role::text from public.workspace_members
   where workspace_id = 940001 and user_id = '00000000-0000-4000-8000-000000940005'),
  'editor', 'the invitee joined the workspace as editor');
select is((select user_id from public.editors where id = 940202),
  '00000000-0000-4000-8000-000000940005'::uuid, 'the editor profile is linked to the invitee');
select ok(
  (select accepted_at >= created_at and accepted_by = '00000000-0000-4000-8000-000000940005'
   from public.workspace_invites where id = (select invite_id from tokens where name = 'ivy')),
  'accepted_at and accepted_by are stamped');

-- The accepted editor: own scores, no money, no owner RPCs, no invites.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000940005","role":"authenticated"}', true);
set local role authenticated;
create temp table ivy_perf on commit drop as
  select public.get_my_editor_performance(940001, '2026-11-01', '2026-11-30') as doc;
select is(
  pg_temp.error_code($$select public.get_owner_scoreboard(940001, '2026-11-01', '2026-11-30')$$),
  '42501', 'the accepted editor cannot call the owner scoreboard');
select is((select count(*)::int from public.workspace_invites), 0, 'the accepted editor sees no invites');
select is((select count(*)::int from public.ad_daily_metrics), 0, 'the accepted editor reads no metric rows');
reset role;
select is((select (doc ->> 'editor_id')::bigint from ivy_perf), 940202::bigint,
  'the accepted editor gets their own performance row');
select is(
  (select count(*)::int from ivy_perf, pg_temp.json_keys(ivy_perf.doc) k
   where k ~ '(spend|purchase|roas|cpa|cpc|cpm|target_achievement|actions|action_values|revenue|currency)'),
  0, 'the accepted editor''s payload has no financial key');

-- Admin invite.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000940006","role":"authenticated"}', true);
set local role authenticated;
select results_eq(
  format('select workspace_id, role::text, editor_id from public.accept_workspace_invite(%L)',
         (select token from tokens where name = 'adam')),
  $$values (940001::bigint, 'admin'::text, null::bigint)$$,
  'an admin invite makes the invitee an admin');
select is((select count(*)::int from public.workspace_invites), 4, 'the new admin reads the workspace invites');
reset role;

-- Already a member: the stronger role wins; an owner is never demoted.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000940001","role":"authenticated"}', true);
set local role authenticated;
insert into tokens
  select 'eve_admin', i.id, i.token from public.create_workspace_invite(940001, 'eve@example.test', 'admin') i;
insert into tokens
  select 'owner_self', i.id, i.token from public.create_workspace_invite(940001, 'owner@example.test', 'editor') i;
select results_eq(
  format('select role::text from public.accept_workspace_invite(%L)', (select token from tokens where name = 'owner_self')),
  $$values ('owner'::text)$$,
  'an owner accepting an editor invite stays owner');
reset role;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000940003","role":"authenticated"}', true);
set local role authenticated;
select results_eq(
  format('select role::text from public.accept_workspace_invite(%L)', (select token from tokens where name = 'eve_admin')),
  $$values ('admin'::text)$$,
  'an editor accepting an admin invite becomes admin');
reset role;
select is(
  (select count(*)::int from public.workspace_members where workspace_id = 940001
     and user_id in ('00000000-0000-4000-8000-000000940001', '00000000-0000-4000-8000-000000940003')),
  2, 'accepting as an existing member adds no second membership row');

-- ===========================================================================
-- 5. Expired and revoked invites
-- ===========================================================================
insert into public.workspace_invites (workspace_id, email, role, token_hash, created_at, expires_at, invited_by)
values (940001, 'lat@example.test', 'editor',
        encode(extensions.digest(repeat('L', 43), 'sha256'), 'hex'),
        now() - interval '8 days', now() - interval '1 day',
        '00000000-0000-4000-8000-000000940001');
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000940009","role":"authenticated"}', true);
set local role authenticated;
select is(pg_temp.error_hint(format('select public.accept_workspace_invite(%L)', repeat('L', 43))),
  'P0002:invite_invalid', 'an expired invite cannot be accepted');
reset role;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000940001","role":"authenticated"}', true);
set local role authenticated;
insert into tokens
  select 'lat', i.id, i.token from public.create_workspace_invite(940001, 'lat@example.test', 'editor') i;
create temp table fred_revoked on commit drop as
  select * from public.revoke_workspace_invite(940001, (select invite_id from tokens where name = 'fred'));
select is(
  pg_temp.error_hint(format('select public.revoke_workspace_invite(940001, %s)', (select invite_id from tokens where name = 'fred'))),
  '55000:invite_closed', 'a revoked invite cannot be revoked again');
select is(
  pg_temp.error_hint(format('select public.revoke_workspace_invite(940001, %s)', (select invite_id from tokens where name = 'ivy'))),
  '55000:invite_closed', 'an accepted invite cannot be revoked');
select is(pg_temp.error_hint($$select public.revoke_workspace_invite(940001, 999999999)$$),
  'P0002:invite_not_found', 'an unknown invite is not found');
select is(
  pg_temp.error_hint(format('select public.revoke_workspace_invite(940002, %s)', (select invite_id from tokens where name = 'una'))),
  'P0002:invite_not_found', 'an invite is not found under another workspace id');
insert into tokens
  select 'boss', i.id, i.token from public.create_workspace_invite(940001, 'boss@example.test', 'admin') i;
reset role;

select is(
  (select count(*)::int from public.workspace_invites
   where email = 'lat@example.test' and revoked_at is not null
     and revoked_by = '00000000-0000-4000-8000-000000940001'),
  1, 'a new invite closes the expired pending invite for the same email');
select is(
  (select count(*)::int from public.workspace_invites where email = 'lat@example.test' and revoked_at is null),
  1, 'the fresh invite for that email is pending');
select ok(
  (select revoked_at is not null and revoked_by = '00000000-0000-4000-8000-000000940001'
          and accepted_at is null and revoked_at >= created_at
   from fred_revoked),
  'revoke stamps revoked_at and revoked_by and returns the invite');

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000940010","role":"authenticated"}', true);
set local role authenticated;
select is(
  pg_temp.error_hint(format('select public.accept_workspace_invite(%L)', (select token from tokens where name = 'fred'))),
  'P0002:invite_invalid', 'a revoked invite cannot be accepted');
reset role;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000940002","role":"authenticated"}', true);
set local role authenticated;
select is(
  pg_temp.error_hint(format('select public.revoke_workspace_invite(940001, %s)', (select invite_id from tokens where name = 'boss'))),
  '42501:invite_owner_only', 'an admin cannot revoke an admin invite');
select ok(
  (select revoked_by = '00000000-0000-4000-8000-000000940002'
   from public.revoke_workspace_invite(940001, (select invite_id from tokens where name = 'una'))),
  'an admin can revoke an editor invite');
reset role;

-- Closing an expired invite follows the same hierarchy as revoking one.
insert into public.workspace_invites (workspace_id, email, role, token_hash, created_at, expires_at, invited_by)
values
  (940001, 'exp@example.test', 'admin',
   encode(extensions.digest(repeat('X', 43), 'sha256'), 'hex'),
   now() - interval '8 days', now() - interval '1 day', '00000000-0000-4000-8000-000000940001'),
  (940001, 'old@example.test', 'editor',
   encode(extensions.digest(repeat('Y', 43), 'sha256'), 'hex'),
   now() - interval '8 days', now() - interval '1 day', '00000000-0000-4000-8000-000000940001');

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000940002","role":"authenticated"}', true);
set local role authenticated;
select is(
  pg_temp.error_hint($$select public.create_workspace_invite(940001, 'exp@example.test', 'editor')$$),
  '42501:invite_owner_only', 'an admin cannot close an expired admin invite by inviting the same email');
insert into tokens
  select 'old', i.id, i.token from public.create_workspace_invite(940001, 'old@example.test', 'editor') i;
reset role;

select is(
  (select row(revoked_at, revoked_by)::text from public.workspace_invites where email = 'exp@example.test'),
  row(null::timestamptz, null::uuid)::text,
  'the refused admin call leaves the expired admin invite untouched');
select is(
  (select count(*)::int from public.workspace_invites where email = 'exp@example.test'),
  1, 'the refused admin call creates no invite');
select is(
  (select revoked_by from public.workspace_invites
   where email = 'old@example.test' and id <> (select invite_id from tokens where name = 'old')),
  '00000000-0000-4000-8000-000000940002'::uuid,
  'an admin closes an expired editor invite for the same email');

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000940001","role":"authenticated"}', true);
set local role authenticated;
insert into tokens
  select 'exp', i.id, i.token from public.create_workspace_invite(940001, 'exp@example.test', 'editor') i;
reset role;
select is(
  (select revoked_by from public.workspace_invites
   where email = 'exp@example.test' and id <> (select invite_id from tokens where name = 'exp')),
  '00000000-0000-4000-8000-000000940001'::uuid,
  'the owner inviting the same email closes the expired admin invite');
select is(
  (select count(*)::int from public.workspace_invites where email = 'exp@example.test' and revoked_at is null),
  1, 'and the owner''s new invite for that email is pending');

-- Guards for every writer.
select is(
  pg_temp.error_hint(format('update public.workspace_invites set revoked_at = null, revoked_by = null where id = %s',
    (select invite_id from tokens where name = 'fred'))),
  '55000:invite_closed', 'a revoked invite never reopens, even for the table owner');
select is(
  pg_temp.error_hint(format('update public.workspace_invites set role = %L where id = %s', 'admin',
    (select invite_id from tokens where name = 'lat'))),
  '23514:invite_immutable', 'what a pending invite grants never changes');
select is(
  pg_temp.error_hint($$insert into public.workspace_invites (workspace_id, email, role, token_hash, accepted_at, accepted_by)
    values (940001, 'pre@example.test', 'editor', repeat('b', 64), now(), '00000000-0000-4000-8000-000000940001')$$),
  '23514:invite_immutable', 'a new invite cannot start accepted');
select is(
  pg_temp.error_code($$insert into public.workspace_invites (workspace_id, email, role, token_hash)
    values (940001, 'Caps@Example.test', 'editor', repeat('c', 64))$$),
  '23514', 'the table refuses an email that is not normalised');
select is(
  pg_temp.error_code($$insert into public.workspace_invites (workspace_id, email, role, token_hash)
    values (940001, 'own@example.test', 'owner', repeat('d', 64))$$),
  '23514', 'the table refuses an owner invite');

-- ===========================================================================
-- 6. The editor profile changed before the invite was accepted
-- ===========================================================================
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000940001","role":"authenticated"}', true);
set local role authenticated;
insert into tokens
  select 'gil', i.id, i.token from public.create_workspace_invite(940001, 'gil@example.test', 'editor', 940206) i;
insert into tokens
  select 'hal', i.id, i.token from public.create_workspace_invite(940001, 'hal@example.test', 'editor', 940207) i;
insert into tokens
  select 'ivy_again', i.id, i.token from public.create_workspace_invite(940001, 'ivy@example.test', 'editor', 940208) i;
reset role;
update public.editors set is_active = false where id = 940206;
update public.editors set user_id = '00000000-0000-4000-8000-000000940007' where id = 940207;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000940011","role":"authenticated"}', true);
set local role authenticated;
select is(
  pg_temp.error_hint(format('select public.accept_workspace_invite(%L)', (select token from tokens where name = 'gil'))),
  '55000:invite_editor_unavailable', 'an invite for an editor archived since cannot be accepted');
reset role;
select is(
  (select count(*)::int from public.workspace_members where user_id = '00000000-0000-4000-8000-000000940011'),
  0, 'the refused accept added no membership (atomic)');
select ok(
  (select accepted_at is null from public.workspace_invites where id = (select invite_id from tokens where name = 'gil')),
  'the refused invite stays pending');

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000940012","role":"authenticated"}', true);
set local role authenticated;
select is(
  pg_temp.error_hint(format('select public.accept_workspace_invite(%L)', (select token from tokens where name = 'hal'))),
  '55000:invite_editor_unavailable', 'an invite for an editor linked to someone else since cannot be accepted');
reset role;
select is((select user_id from public.editors where id = 940207),
  '00000000-0000-4000-8000-000000940007'::uuid, 'the other person''s link is untouched');

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000940005","role":"authenticated"}', true);
set local role authenticated;
select is(
  pg_temp.error_hint(format('select public.accept_workspace_invite(%L)', (select token from tokens where name = 'ivy_again'))),
  '55000:editor_profile_exists', 'a member with an editor profile cannot take a second one');
reset role;
select is((select user_id from public.editors where id = 940208), null::uuid, 'the second profile stays unlinked');

-- ===========================================================================
-- 7. Deleting an account never rewrites invite history
-- ===========================================================================
-- An account that is a workspace's only owner can't be deleted (Migration 27).
insert into auth.users (id, email) values ('00000000-0000-4000-8000-000000940099', 'co-owner@example.test');
insert into public.workspace_members (workspace_id, user_id, role)
values (940001, '00000000-0000-4000-8000-000000940099', 'owner');
create temp table invites_before on commit drop as
  select id, email, role, editor_id, invited_by, accepted_at, accepted_by, revoked_at, revoked_by
  from public.workspace_invites;
select lives_ok(
  $$delete from auth.users where id in ('00000000-0000-4000-8000-000000940001',
                                         '00000000-0000-4000-8000-000000940002',
                                         '00000000-0000-4000-8000-000000940005')$$,
  'the inviter, an admin revoker and an accepter can delete their accounts');
select set_eq(
  $$select id, email, role, editor_id, invited_by, accepted_at, accepted_by, revoked_at, revoked_by
    from public.workspace_invites$$,
  $$select * from invites_before$$,
  'every invite row, actor snapshots included, is unchanged');
select is((select user_id from public.editors where id = 940202), null::uuid,
  'the deleted accepter''s editor profile is unlinked by the editors FK');

select * from finish();
rollback;
