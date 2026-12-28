-- pgTAP: migration 20261223092316_security_audit_hardening.
--   - editors.notes: no client role can select it (own row, * and RETURNING
--     included); Owners/Admins read it with get_editor_notes() and still write it;
--   - set_meta_token: a caller without rights gets the same error for a missing
--     connection and another tenant's, and never locks the row;
--   - claim_avatar_upload: 20 per user and 10 minutes.
-- Run with `npx supabase test db` (Docker).
begin;
create extension if not exists pgtap with schema extensions;
select plan(44);

insert into public.workspaces (id, name) overriding system value values (970001, 'S1'), (970002, 'S2');
insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-000000970001', 'owner-s1@example.test'),
  ('00000000-0000-4000-8000-000000970002', 'admin-s1@example.test'),
  ('00000000-0000-4000-8000-000000970003', 'editor-s1@example.test'),
  ('00000000-0000-4000-8000-000000970004', 'owner-s2@example.test');
insert into public.workspace_members (workspace_id, user_id, role) values
  (970001, '00000000-0000-4000-8000-000000970001', 'owner'),
  (970001, '00000000-0000-4000-8000-000000970002', 'admin'),
  (970001, '00000000-0000-4000-8000-000000970003', 'editor'),
  (970002, '00000000-0000-4000-8000-000000970004', 'owner');
insert into public.editors (id, workspace_id, user_id, display_name, notes) overriding system value values
  (970201, 970001, '00000000-0000-4000-8000-000000970003', 'Edi', 'private one'),
  (970202, 970001, null, 'Noa', null),
  (970203, 970001, null, 'Pat', 'private two'),
  (970204, 970002, null, 'Other', 'other tenant');
insert into public.meta_connections (id, workspace_id, ad_account_id, currency) overriding system value values
  (970010, 970001, 'act_970010', 'USD'),
  (970020, 970002, 'act_970020', 'USD');

-- 'SQLSTATE|message' of the error a statement raises, or NULL when it succeeds.
create function pg_temp.error_of(stmt text)
returns text language plpgsql as $$
declare
  v_state text;
  v_message text;
begin
  execute stmt;
  return null;
exception when others then
  get stacked diagnostics v_state = returned_sqlstate, v_message = message_text;
  return v_state || '|' || v_message;
end;
$$;
create function pg_temp.error_state(stmt text)
returns text language sql as $$ select split_part(pg_temp.error_of(stmt), '|', 1) $$;
create function pg_temp.sign_in(suffix text)
returns void language sql as $$
  select set_config('request.jwt.claims',
    format('{"sub":"00000000-0000-4000-8000-000000%s","role":"authenticated"}', suffix), true);
$$;

-- 1. editors.notes: privileges ------------------------------------------------
select ok(not has_table_privilege('authenticated', 'public.editors', 'select'), 'no table-level SELECT for authenticated');
select ok(not has_column_privilege('authenticated', 'public.editors', 'notes', 'select'), 'authenticated cannot select notes');
select ok(not has_column_privilege('anon', 'public.editors', 'notes', 'select'), 'anon cannot select notes');
-- A new column fails here until someone decides whether clients may read it.
select is(
  (select array_agg(a.attname::text order by a.attname::text) from pg_attribute a
   where a.attrelid = 'public.editors'::regclass and a.attnum > 0 and not a.attisdropped
     and not has_column_privilege('authenticated', a.attrelid, a.attnum, 'select')),
  array['notes'], 'notes is the only column authenticated cannot select');
select ok(has_column_privilege('service_role', 'public.editors', 'notes', 'select'), 'service_role still reads notes');
select ok(not has_function_privilege('anon', 'public.get_editor_notes(bigint, bigint[])', 'execute'), 'anon cannot call get_editor_notes');
select ok(has_function_privilege('authenticated', 'public.get_editor_notes(bigint, bigint[])', 'execute'), 'authenticated can call get_editor_notes');

-- 1. As the editor -------------------------------------------------------------
select pg_temp.sign_in('970003');
set local role authenticated;
select is((select display_name from public.editors where id = 970201), 'Edi', 'the editor still reads their own row');
select is(pg_temp.error_state($$select notes from public.editors where id = 970201$$), '42501', 'notes on the own row is denied');
select is(pg_temp.error_state($$select * from public.editors where id = 970201$$), '42501', 'select * is denied');
select is(pg_temp.error_state($$select id from public.editors where notes like 'p%'$$), '42501', 'filtering on notes is denied (no guessing)');
select is(pg_temp.error_state($$select id from public.editors order by notes$$), '42501', 'ordering by notes is denied');
select is(pg_temp.error_state($$select public.get_editor_notes(970001)$$), '42501', 'an editor cannot call get_editor_notes');
select is(pg_temp.error_state($$select public.get_editor_notes(970001, array[970201]::bigint[])$$), '42501', 'not even for themselves');
reset role;

-- 1. As the owner and admin ------------------------------------------------------
select pg_temp.sign_in('970001');
set local role authenticated;
select is(public.get_editor_notes(970001), '{"970201":"private one","970203":"private two"}'::jsonb, 'the owner reads every note of the workspace');
select is(public.get_editor_notes(970001, array[970201, 970204]::bigint[]), '{"970201":"private one"}'::jsonb, 'an id filter never reaches another workspace');
select is(public.get_editor_notes(970001, array[970202]::bigint[]), '{}'::jsonb, 'no note gives an empty object');
select is(public.get_editor_notes(970001, array[]::bigint[]), '{}'::jsonb, 'an empty id list gives an empty object');
select is(pg_temp.error_state($$select public.get_editor_notes(970002)$$), '42501', 'another workspace is denied');
select is(pg_temp.error_state($$select public.get_editor_notes(null)$$), '42501', 'a null workspace is denied');
select is(pg_temp.error_state($$select notes from public.editors where id = 970201$$), '42501', 'owners go through the function too');
select is(pg_temp.error_state($$update public.editors set notes = 'edited' where id = 970202$$), null, 'the owner can still write notes');
select is(pg_temp.error_state($$insert into public.editors (workspace_id, display_name, notes) values (970001, 'New', 'on create') returning id, display_name$$), null, 'and create an editor with one');
select is(pg_temp.error_state($$update public.editors set notes = 'x' where id = 970202 returning notes$$), '42501', 'RETURNING notes is denied');
select is(public.get_editor_notes(970001, array[970202]::bigint[]), '{"970202":"edited"}'::jsonb, 'the write is visible through the function');
reset role;
select pg_temp.sign_in('970002');
set local role authenticated;
select is(public.get_editor_notes(970001, array[970201]::bigint[]), '{"970201":"private one"}'::jsonb, 'an admin reads notes');
reset role;
select set_config('request.jwt.claims', '', true);
select is(pg_temp.error_state($$select public.get_editor_notes(970001)$$), '42501', 'no user, no notes');

-- 2. set_meta_token -------------------------------------------------------------
select pg_temp.sign_in('970001');
set local role authenticated;
select is(pg_temp.error_of($$select public.set_meta_token(970020, repeat('x', 30))$$), '42501|permission denied for function set_meta_token', 'another tenant''s connection is denied');
select is(
  pg_temp.error_of($$select public.set_meta_token(979999, repeat('x', 30))$$),
  pg_temp.error_of($$select public.set_meta_token(970020, repeat('x', 30))$$),
  'a missing connection answers exactly like another tenant''s');
select is(pg_temp.error_state($$select public.set_meta_token(null, repeat('x', 30))$$), '42501', 'a null id too');
reset role;
-- SELECT ... FOR UPDATE stamps xmax on the row, even when it is rolled back.
select is((select xmax::text from public.meta_connections where id = 970020), '0', 'the denied calls never locked the row');
select pg_temp.sign_in('970003');
set local role authenticated;
select is(pg_temp.error_of($$select public.set_meta_token(970010, repeat('x', 30))$$), '42501|permission denied for function set_meta_token', 'an editor of the workspace is denied');
reset role;
select is((select xmax::text from public.meta_connections where id = 970010), '0', 'and never locked the row');
select pg_temp.sign_in('970001');
set local role authenticated;
select is(pg_temp.error_state($$select public.set_meta_token(970010, 'short')$$), '42501', 'a short token is refused');
select is(pg_temp.error_state($$select public.set_meta_token(970010, repeat('x', 30))$$), '42501', 'even owners cannot paste a token');
reset role;
select is((select access_token_secret_id from public.meta_connections where id = 970010), null, 'no token was stored');
select set_config('request.jwt.claims', '', true);
set local role service_role;
select is(pg_temp.error_state($$select public.set_meta_token(979999, repeat('x', 30))$$), 'P0002', 'the server is told that a connection is missing');
reset role;

-- 3. claim_avatar_upload ----------------------------------------------------------
select ok(not has_function_privilege('anon', 'public.claim_avatar_upload()', 'execute'), 'anon cannot claim an upload');
select ok(not has_table_privilege('authenticated', 'private.avatar_upload_attempts', 'select, insert, delete'), 'clients cannot touch the attempts');
select is(pg_temp.error_state($$select public.claim_avatar_upload()$$), '42501', 'no user, no claim');
select pg_temp.sign_in('970003');
set local role authenticated;
select is((select sum(public.claim_avatar_upload())::int from generate_series(1, 20)), 0, '20 uploads are allowed');
select ok(public.claim_avatar_upload() between 1 and 600, 'the 21st gets the seconds to wait');
reset role;
select pg_temp.sign_in('970001');
set local role authenticated;
select is(public.claim_avatar_upload(), 0, 'the limit is per user');
reset role;
update private.avatar_upload_attempts set attempted_at = attempted_at - interval '10 minutes'
where user_id = '00000000-0000-4000-8000-000000970003';
select pg_temp.sign_in('970003');
set local role authenticated;
select is(public.claim_avatar_upload(), 0, 'a new window starts after 10 minutes');
reset role;

select * from finish();
rollback;
