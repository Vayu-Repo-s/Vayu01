-- pgTAP: migration 20261219151322_editor_profile_fields.
--   - editors.level defaults to 'editor' and only takes the editor_level enum;
--   - avatar_url must pass private.is_https_url (http, javascript:, user info rejected);
--   - notes is at most 500 characters (code points), NULL allowed;
--   - the Owner RPCs carry level and avatar_url on every editor row and never notes;
--   - get_my_editor_performance carries level and avatar_url and never notes;
--   - an editor can read their own row through RLS, but never its notes,
--     and cannot change it; the owner can.
-- Run with `npx supabase test db` (Docker).
begin;
create extension if not exists pgtap with schema extensions;
select plan(32);

insert into public.workspaces (id, name) overriding system value values (940001, 'W1');
insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-000000940001', 'owner6@example.test'),
  ('00000000-0000-4000-8000-000000940002', 'kai6@example.test');
insert into public.workspace_members (workspace_id, user_id, role) values
  (940001, '00000000-0000-4000-8000-000000940001', 'owner'),
  (940001, '00000000-0000-4000-8000-000000940002', 'editor');

-- 'SQLSTATE' of the error a statement raises, or NULL when it succeeds.
create function pg_temp.error_state(stmt text)
returns text language plpgsql as $$
declare
  v_state text;
begin
  execute stmt;
  return null;
exception when others then
  get stacked diagnostics v_state = returned_sqlstate;
  return v_state;
end;
$$;
-- Rows a statement changes (RLS-filtered rows count 0).
create function pg_temp.rows_changed(stmt text)
returns int language plpgsql as $$
declare
  v_count int;
begin
  execute stmt;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;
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

-- Schema --------------------------------------------------------------------
select has_type('public', 'editor_level', 'editor_level enum exists');
select enum_has_labels('public', 'editor_level', array['editor', 'intern'], 'editor_level is (editor, intern)');
select col_not_null('public', 'editors', 'level', 'level is NOT NULL');
select col_default_is('public', 'editors', 'level', 'editor'::public.editor_level, 'level defaults to editor');
select col_is_null('public', 'editors', 'avatar_url', 'avatar_url is nullable');
select col_is_null('public', 'editors', 'notes', 'notes is nullable');

-- Defaults and checks -------------------------------------------------------
insert into public.editors (id, workspace_id, user_id, display_name) overriding system value values
  (940201, 940001, '00000000-0000-4000-8000-000000940002', 'Kai'),
  (940202, 940001, null, 'Lia');
select is((select level::text from public.editors where id = 940201), 'editor', 'an editor without a level is an editor');
select matches((select avatar_url from public.editors where id = 940201), '^/peeps/v1/[0-9]+[.]svg$', 'avatar_url defaults to a generated portrait');
select is((select notes from public.editors where id = 940201), null, 'notes defaults to NULL');

select is(pg_temp.error_state($$update public.editors set level = 'senior' where id = 940202$$), '22P02', 'an unknown level is rejected');
select is(pg_temp.error_state($$update public.editors set level = null where id = 940202$$), '23502', 'a NULL level is rejected');
select is(pg_temp.error_state($$update public.editors set level = 'intern' where id = 940202$$), null, 'intern is accepted');

select is(pg_temp.error_state($$update public.editors set avatar_url = 'http://cdn.example.test/a.png' where id = 940202$$), '23514', 'an http avatar is rejected');
select is(pg_temp.error_state($$update public.editors set avatar_url = 'javascript:alert(1)' where id = 940202$$), '23514', 'a javascript: avatar is rejected');
select is(pg_temp.error_state($$update public.editors set avatar_url = 'https://u:p@cdn.example.test/a.png' where id = 940202$$), '23514', 'an avatar with user info is rejected');
select is(pg_temp.error_state($$update public.editors set avatar_url = 'https://cdn.example.test/lia.png' where id = 940202$$), null, 'an https avatar is accepted');

select is(pg_temp.error_state($$update public.editors set notes = repeat('n', 501) where id = 940202$$), '23514', 'a 501-character note is rejected');
select is(pg_temp.error_state($$update public.editors set notes = repeat('😀', 501) where id = 940202$$), '23514', '501 emoji are rejected (code points)');
select is(pg_temp.error_state($$update public.editors set notes = repeat('😀', 500) where id = 940202$$), null, '500 emoji are accepted');
select is(pg_temp.error_state($$update public.editors set notes = repeat('n', 500) where id = 940202$$), null, 'a 500-character note is accepted');

update public.editors set avatar_url = 'https://cdn.example.test/kai.png', notes = 'Kai private note' where id = 940201;

-- Owner RPCs ----------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000940001","role":"authenticated"}', true);
set local role authenticated;
create temp table sb6 on commit drop as
  select public.get_owner_scoreboard(940001, '2026-11-01', '2026-11-30') as doc;
create temp table det6 on commit drop as
  select public.get_owner_editor_detail(940001, 940202, '2026-11-01', '2026-11-30') as doc;

select is(
  (select e ->> 'level' from sb6, jsonb_array_elements(doc -> 'editors') e where (e ->> 'editor_id')::bigint = 940202),
  'intern', 'the scoreboard carries level');
select is(
  (select e ->> 'avatar_url' from sb6, jsonb_array_elements(doc -> 'editors') e where (e ->> 'editor_id')::bigint = 940201),
  'https://cdn.example.test/kai.png', 'the scoreboard carries avatar_url');
select is(
  (select count(*)::int from sb6, jsonb_array_elements(doc -> 'editors') e where e ? 'level' and e ? 'avatar_url'),
  (select jsonb_array_length(doc -> 'editors') from sb6), 'every scoreboard editor row has level and avatar_url');
select is((select count(*)::int from sb6, pg_temp.json_keys(doc) k where k = 'notes'), 0, 'the scoreboard never returns notes');
select is((select doc -> 'editor' ->> 'level' from det6), 'intern', 'the detail carries level');
select is((select doc -> 'editor' ->> 'avatar_url' from det6), 'https://cdn.example.test/lia.png', 'the detail carries avatar_url');
select is((select count(*)::int from det6, pg_temp.json_keys(doc) k where k = 'notes'), 0, 'the detail never returns notes');

select is(
  pg_temp.rows_changed($$update public.editors set level = 'intern' where id = 940201$$),
  1, 'the owner can change an editor level');
reset role;

-- Editor --------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000940002","role":"authenticated"}', true);
set local role authenticated;
create temp table my6 on commit drop as
  select public.get_my_editor_performance(940001, '2026-11-01', '2026-11-30') as doc;
select is(
  (select jsonb_build_object('level', doc -> 'level', 'avatar_url', doc -> 'avatar_url') from my6),
  '{"level":"intern","avatar_url":"https://cdn.example.test/kai.png"}'::jsonb,
  'my performance carries level and avatar_url');
select is((select count(*)::int from my6, pg_temp.json_keys(doc) k where k = 'notes'), 0, 'my performance never returns notes');
-- RLS shows the editor their own row, but `authenticated` has no SELECT on notes.
select is(pg_temp.error_state($$select notes from public.editors where id = 940201$$), '42501', 'an editor cannot read their own notes');
select is(
  pg_temp.rows_changed($$update public.editors set notes = 'self-edit', level = 'editor' where id = 940201$$),
  0, 'an editor cannot change their own profile');
reset role;
select set_config('request.jwt.claims', '', true);

select * from finish();
rollback;
