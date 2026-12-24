-- pgTAP: workspace_feedback (author, role, limit, RLS) and workspace_walkthrough_state.
-- Run with `npx supabase test db` (Docker).
begin;
create extension if not exists pgtap with schema extensions;
select no_plan();

insert into public.workspaces (id, name) overriding system value values (990001, 'W1'), (990002, 'W2');
insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-000000990001', 'fb-owner@example.test'),
  ('00000000-0000-4000-8000-000000990002', 'fb-admin@example.test'),
  ('00000000-0000-4000-8000-000000990003', 'fb-eve@example.test'),
  ('00000000-0000-4000-8000-000000990004', 'fb-ben@example.test'),
  ('00000000-0000-4000-8000-000000990005', 'fb-outsider@example.test');
insert into public.workspace_members (workspace_id, user_id, role) values
  (990001, '00000000-0000-4000-8000-000000990001', 'owner'),
  (990001, '00000000-0000-4000-8000-000000990002', 'admin'),
  (990001, '00000000-0000-4000-8000-000000990003', 'editor'),
  (990001, '00000000-0000-4000-8000-000000990004', 'editor'),
  (990002, '00000000-0000-4000-8000-000000990003', 'owner'),
  (990002, '00000000-0000-4000-8000-000000990005', 'owner');

create function pg_temp.err(stmt text)
returns text language plpgsql as $$
declare
  v_state text;
  v_hint  text;
begin
  execute stmt;
  return 'ok';
exception when others then
  get stacked diagnostics v_state = returned_sqlstate, v_hint = pg_exception_hint;
  return v_state || ':' || coalesce(v_hint, '');
end;
$$;
create function pg_temp.detail(stmt text)
returns text language plpgsql as $$
declare
  v_detail text;
begin
  execute stmt;
  return 'ok';
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  return v_detail;
end;
$$;
create function pg_temp.act_as(p_n integer)
returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', '00000000-0000-4000-8000-000000' || p_n, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
end;
$$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
select is((select count(*)::int from pg_class where oid in ('public.workspace_feedback'::regclass, 'public.workspace_walkthrough_state'::regclass)
  and relrowsecurity and relforcerowsecurity), 2, 'RLS is enabled and forced on both');
select ok(not has_any_column_privilege('anon', t, 'select, insert, update') and not has_table_privilege('anon', t, 'delete, truncate'),
  'anon has nothing on ' || t) from unnest(array['public.workspace_feedback', 'public.workspace_walkthrough_state']) t;
select ok(not has_any_column_privilege('authenticated', 'public.workspace_feedback', 'update'), 'feedback is never updated');
select ok(not has_table_privilege('authenticated', t, 'delete, truncate'), 'no client deletes on ' || t)
  from unnest(array['public.workspace_feedback', 'public.workspace_walkthrough_state']) t;
select ok(not has_column_privilege('authenticated', 'public.workspace_feedback', c, 'insert'), 'clients cannot set feedback.' || c)
  from unnest(array['id', 'user_id', 'user_role', 'created_at']) c;
select ok(not has_column_privilege('authenticated', 'public.workspace_walkthrough_state', c, 'update'), 'clients cannot move walkthrough.' || c)
  from unnest(array['workspace_id', 'user_id', 'updated_at']) c;
select ok(not has_function_privilege('authenticated', 'private.workspace_feedback_before_insert()', 'execute'), 'the trigger function is not callable');

-- ---------------------------------------------------------------------------
-- Feedback
-- ---------------------------------------------------------------------------
select pg_temp.act_as(990003);
insert into public.workspace_feedback (workspace_id, kind, message, route)
  values (990001, 'bug', E'  The page is blank \n', '/briefs/[id]');
select results_eq(
  $$ select user_id, user_role, kind, message, route from public.workspace_feedback $$,
  $$ values ('00000000-0000-4000-8000-000000990003'::uuid, 'editor', 'bug', 'The page is blank', '/briefs/[id]') $$,
  'the database fills in the author and their role, and trims the message');
insert into public.workspace_feedback (workspace_id, kind, message) values (990002, 'general', 'Hello there');
select is((select user_role from public.workspace_feedback where workspace_id = 990002), 'owner', 'the role is the one in that workspace');

select matches(pg_temp.err($$ insert into public.workspace_feedback (workspace_id, kind, message, user_id)
  values (990001, 'bug', 'spoofed', '00000000-0000-4000-8000-000000990001') $$), '^42501:', 'an author cannot be named');
select is(pg_temp.err($$ insert into public.workspace_feedback (workspace_id, kind, message) values (990001, 'praise', 'Nice work') $$),
  '23514:', 'unknown kind');
select is(pg_temp.err($$ insert into public.workspace_feedback (workspace_id, kind, message) values (990001, 'bug', E'abcd \n\n ') $$),
  '23514:', 'too short once trimmed');
select is(pg_temp.err($$ insert into public.workspace_feedback (workspace_id, kind, message) values (990001, 'bug', repeat('x', 2001)) $$),
  '23514:', 'too long');
select is(pg_temp.err(format($$ insert into public.workspace_feedback (workspace_id, kind, message, route) values (990001, 'bug', 'A message', %L) $$, r)),
  '23514:', 'route refused: ' || r)
  from unnest(array['/briefs?token=abc', '/invite#token=abc', '/editors/42', '/x/00000000-0000-4000-8000-000000990003',
    '/x/abcdefab-0000-4000-8000-000000990003', 'https://example.test/', '/a//b', repeat('/abcdefghi', 21)]) r;
select is(pg_temp.err(format($$ insert into public.workspace_feedback (workspace_id, kind, message, route) values (990001, 'bug', 'A message', %L) $$, r)),
  'ok', 'route accepted: ' || r) from unnest(array['/', '/creative-library']) r;

select pg_temp.act_as(990005);
select is(pg_temp.err($$ insert into public.workspace_feedback (workspace_id, kind, message) values (990001, 'bug', 'From outside') $$),
  '42501:', 'an outsider cannot send feedback');
select is((select count(*)::int from public.workspace_feedback where workspace_id = 990001), 0, 'or read it');
select pg_temp.act_as(990004);
select is((select count(*)::int from public.workspace_feedback), 0, 'an editor cannot read a colleague''s feedback');
select pg_temp.act_as(990001);
select is((select count(*)::int from public.workspace_feedback), 0, 'the owner cannot read an editor''s feedback');
select pg_temp.act_as(990002);
select is((select count(*)::int from public.workspace_feedback), 0, 'nor can an admin');
insert into public.workspace_feedback (workspace_id, kind, message) values (990001, 'general', 'From the admin');
select results_eq($$ select message from public.workspace_feedback $$, $$ values ('From the admin') $$, 'an admin reads only their own');
select pg_temp.act_as(990003);
select is((select count(*)::int from public.workspace_feedback where workspace_id = 990001), 3, 'the author reads their own');
reset role;
set local role service_role;
select is((select count(*)::int from public.workspace_feedback where workspace_id in (990001, 990002)), 5, 'service_role reads all of it');
reset role;
select pg_temp.act_as(990002);
select matches(pg_temp.err($$ update public.workspace_feedback set message = 'changed' $$), '^42501:', 'no update');
select matches(pg_temp.err($$ delete from public.workspace_feedback $$), '^42501:', 'no delete');

-- The limit: 990003 has sent 4 (3 here, 1 in the other workspace).
select pg_temp.act_as(990003);
insert into public.workspace_feedback (workspace_id, kind, message)
  select 990001, 'general', 'Message ' || n from generate_series(5, 10) n;
select is(pg_temp.err($$ insert into public.workspace_feedback (workspace_id, kind, message) values (990001, 'bug', 'One too many') $$),
  'PT429:feedback_throttled', 'the 11th in 10 minutes is refused');
select is(pg_temp.err($$ insert into public.workspace_feedback (workspace_id, kind, message) values (990002, 'bug', 'One too many') $$),
  'PT429:feedback_throttled', 'in every workspace');
select ok(pg_temp.detail($$ insert into public.workspace_feedback (workspace_id, kind, message) values (990001, 'bug', 'One too many') $$)::int
  between 590 and 600, 'and says how long to wait');
select pg_temp.act_as(990004);
select is(pg_temp.err($$ insert into public.workspace_feedback (workspace_id, kind, message) values (990001, 'bug', 'Another user') $$),
  'ok', 'the limit is per user');
reset role;
update public.workspace_feedback set created_at = created_at - interval '11 minutes' where user_id = '00000000-0000-4000-8000-000000990003';
select pg_temp.act_as(990003);
select is(pg_temp.err($$ insert into public.workspace_feedback (workspace_id, kind, message) values (990001, 'bug', 'Later again') $$),
  'ok', 'old messages stop counting');

-- ---------------------------------------------------------------------------
-- Walkthrough
-- ---------------------------------------------------------------------------
insert into public.workspace_walkthrough_state (workspace_id, completed_steps) values (990001, '{explore_library}');
select results_eq(
  $$ select user_id, status, completed_steps from public.workspace_walkthrough_state $$,
  $$ values ('00000000-0000-4000-8000-000000990003'::uuid, 'active', array['explore_library']) $$,
  'a member starts their own walkthrough');
select is(pg_temp.err($$ insert into public.workspace_walkthrough_state (workspace_id) values (990001) $$), '23505:', 'one row per member and workspace');
select is(pg_temp.err($$ insert into public.workspace_walkthrough_state (workspace_id) values (990002) $$), 'ok', 'a separate one per workspace');
select matches(pg_temp.err($$ insert into public.workspace_walkthrough_state (workspace_id, user_id)
  values (990001, '00000000-0000-4000-8000-000000990004') $$), '^42501:', 'never for someone else');
select is(pg_temp.err($$ update public.workspace_walkthrough_state set status = 'paused' $$), '23514:', 'unknown status');
select is(pg_temp.err($$ update public.workspace_walkthrough_state set completed_steps = '{free text}' $$), '23514:', 'unknown step');
select is(pg_temp.err($$ update public.workspace_walkthrough_state set completed_steps = array[null]::text[] $$), '23514:', 'null step');

reset role;
alter table public.workspace_walkthrough_state disable trigger workspace_walkthrough_state_set_updated_at;
update public.workspace_walkthrough_state set updated_at = now() - interval '1 day';
alter table public.workspace_walkthrough_state enable trigger workspace_walkthrough_state_set_updated_at;
select pg_temp.act_as(990003);
update public.workspace_walkthrough_state set status = 'completed' where workspace_id = 990001;
select is((select updated_at from public.workspace_walkthrough_state where workspace_id = 990001), now(), 'a change moves updated_at');

select pg_temp.act_as(990001);
select is((select count(*)::int from public.workspace_walkthrough_state), 0, 'not even the owner sees a member''s progress');
update public.workspace_walkthrough_state set status = 'dismissed';
select pg_temp.act_as(990005);
select is(pg_temp.err($$ insert into public.workspace_walkthrough_state (workspace_id) values (990001) $$), '42501:', 'an outsider cannot start one');

reset role;
select is((select status from public.workspace_walkthrough_state where workspace_id = 990001), 'completed', 'the owner''s update changed nothing');
delete from public.workspace_members where workspace_id = 990001 and user_id = '00000000-0000-4000-8000-000000990003';
select pg_temp.act_as(990003);
select is((select count(*)::int from public.workspace_feedback where workspace_id = 990001), 0, 'a removed member no longer reads their feedback');
select is((select count(*)::int from public.workspace_walkthrough_state where workspace_id = 990001), 0, 'or their walkthrough');

reset role;
delete from public.workspaces where id = 990001;
select is((select count(*)::int from public.workspace_feedback where workspace_id = 990001)
  + (select count(*)::int from public.workspace_walkthrough_state where workspace_id = 990001), 0, 'both go with the workspace');

select * from finish();
rollback;
