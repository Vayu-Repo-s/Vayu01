-- pgTAP: migration 20261220065315_editor_avatar_storage.
--   - the private editor-avatars bucket (2 MiB, png / jpeg / webp only) with
--     no storage.objects policy naming it;
--   - editors.avatar_url accepts an external https link (never an absolute
--     link to the app's avatar route) or the editor's OWN workspace
--     avatar path, and refuses another workspace's path, traversal, SVG,
--     upper case, query strings and http;
--   - the CHECK holds for authenticated writes (owner) too;
--   - the analytics RPCs return a stored avatar path as-is.
-- Run with `npx supabase test db` (Docker).
begin;
create extension if not exists pgtap with schema extensions;
select plan(74);

insert into public.workspaces (id, name) overriding system value values (950001, 'W1'), (950002, 'W2');
insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-000000950001', 'owner7@example.test'),
  ('00000000-0000-4000-8000-000000950002', 'eve7@example.test');
insert into public.workspace_members (workspace_id, user_id, role) values
  (950001, '00000000-0000-4000-8000-000000950001', 'owner'),
  (950001, '00000000-0000-4000-8000-000000950002', 'editor');
insert into public.editors (id, workspace_id, user_id, display_name) overriding system value values
  (950201, 950001, '00000000-0000-4000-8000-000000950002', 'Eve'),
  (950202, 950001, null, 'Fin'),
  (950203, 950002, null, 'Other');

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
-- Set editor 950202's avatar (workspace 950001); NULL when accepted, else the SQLSTATE.
create function pg_temp.try_avatar(p_value text)
returns text language sql as $$
  select pg_temp.error_state(format('update public.editors set avatar_url = %L where id = 950202', p_value))
$$;

-- Bucket ---------------------------------------------------------------------
select is(
  (select row(public, file_size_limit, allowed_mime_types)::text from storage.buckets where id = 'editor-avatars'),
  row(false, 2097152::bigint, array['image/png', 'image/jpeg', 'image/webp'])::text,
  'editor-avatars is private, 2 MiB, png / jpeg / webp');
select is(
  (select count(*)::int from pg_policies where schemaname = 'storage' and (qual ilike '%editor-avatars%' or with_check ilike '%editor-avatars%')),
  0, 'no storage.objects policy opens the bucket to clients');
select has_function('private', 'is_editor_avatar_path', array['text', 'bigint'], 'private.is_editor_avatar_path exists');
select ok(not has_function_privilege('anon', 'private.is_editor_avatar_path(text, bigint)', 'execute'), 'anon cannot run the path check');
select is(
  (select count(*)::int from pg_constraint where conrelid = 'public.editors'::regclass and conname = 'editors_avatar_url_valid' and contype = 'c'),
  1, 'editors_avatar_url_valid exists');
select is(
  (select count(*)::int from pg_constraint where conrelid = 'public.editors'::regclass and conname = 'editors_avatar_url_https'),
  0, 'the https-only constraint is replaced');

-- Accepted ---------------------------------------------------------------------
select is(pg_temp.try_avatar('https://cdn.example.test/fin.png'), null, 'an https link is accepted');
select is(pg_temp.try_avatar('/api/workspaces/950001/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), null, 'an own-workspace png path is accepted');
select is(pg_temp.try_avatar('/api/workspaces/950001/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.jpg'), null, 'an own-workspace jpg path is accepted');
select is(pg_temp.try_avatar('/api/workspaces/950001/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.webp'), null, 'an own-workspace webp path is accepted');
select is(pg_temp.try_avatar(null), null, 'NULL is accepted');

-- Refused ----------------------------------------------------------------------
select is(pg_temp.try_avatar('/api/workspaces/950002/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), '23514', 'another workspace''s path is refused');
select is(pg_temp.try_avatar('/api/workspaces/9500010/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), '23514', 'a workspace id with the own id as prefix is refused');
select is(pg_temp.try_avatar('/api/workspaces/950001/avatars/../950002/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), '23514', 'traversal is refused');
select is(pg_temp.try_avatar('/api/workspaces/950001/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.svg'), '23514', 'an svg path is refused');
select is(pg_temp.try_avatar('/api/workspaces/950001/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.PNG'), '23514', 'an upper-case extension is refused');
select is(pg_temp.try_avatar('/api/workspaces/950001/avatars/0B6F0A4E-1C2D-4E5F-8A9B-0C1D2E3F4A5B.png'), '23514', 'an upper-case uuid is refused');
select is(pg_temp.try_avatar('/api/workspaces/950001/avatars/------------------------------------.png'), '23514', 'a dash-only name is refused');
select is(pg_temp.try_avatar('/api/workspaces/950001/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png?x=1'), '23514', 'a query string is refused');
select is(pg_temp.try_avatar('//evil.example.test/api/workspaces/950001/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), '23514', 'a protocol-relative link is refused');
select is(pg_temp.try_avatar('http://cdn.example.test/fin.png'), '23514', 'an http link is still refused');
select is(pg_temp.try_avatar('https://vayu.example.test/api/workspaces/950002/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), '23514', 'an absolute link to another workspace''s avatar is refused');
select is(pg_temp.try_avatar('https://vayu.example.test/api/workspaces/950001/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), '23514', 'an absolute link to the own workspace''s avatar is refused (relative path only)');
select is(pg_temp.try_avatar('https://vayu.example.test/API/Workspaces/950002/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), '23514', 'the app route in upper case is refused');
select is(pg_temp.try_avatar('https://vayu.example.test\api\workspaces\950002\avatars\0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), '23514', 'the app route with backslashes is refused');
select is(pg_temp.try_avatar('https://vayu.example.test/api%2Fworkspaces%2F950002/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), '23514', 'the app route with %2F is refused');
select is(pg_temp.try_avatar('https://vayu.example.test/api%5cworkspaces%5c950002/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), '23514', 'the app route with %5c is refused');
select is(pg_temp.try_avatar('https://vayu.example.test/x/../api/workspaces/950002/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), '23514', 'the app route behind a dot-dot segment is refused');
select is(pg_temp.try_avatar('https://cdn.example.com/assets/api/workspaces/current/avatars/logo.png'), null, 'a nested CDN path that mimics the route saves');
select is(pg_temp.try_avatar('https://cdn.example.test/api/users/a%20b.png?x=%2F'), null, 'an external link with other paths and encodings is accepted');
-- The same cases as EXTERNAL_OK / APP_ROUTE_IN_DISGUISE in src/lib/validation/avatar.test.ts.
select ok(private.is_external_avatar_url('https://cdn.example.com/a%31.png'), 'external link accepted: an encoded digit in the path');
select ok(private.is_external_avatar_url('https://cdn.example.com/a/%2E%2E/b.png'), 'external link accepted: encoded dots in the path');
select ok(private.is_external_avatar_url('https://cdn.example.com/a.png?v=%31&k=%61pi'), 'external link accepted: encoded digits and letters in the query');
select ok(private.is_external_avatar_url('https://cdn.example.com/a.png?next=/api/workspaces/11/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), 'external link accepted: the app route in the query only');
select ok(private.is_external_avatar_url('https://cdn.example.com/a.png#/api/workspaces/11'), 'external link accepted: the app route in the fragment only');
select ok(private.is_external_avatar_url('https://cdn.example.com/img%2Fapi.png'), 'external link accepted: an encoded slash that does not form the route');
select ok(private.is_external_avatar_url('https://cdn.example.com/myapi/workspaces/a.png'), 'external link accepted: a segment that only ends in api');
select ok(private.is_external_avatar_url('https://cdn.example.com/a%00.png'), 'external link accepted: an encoded NUL kept as is');
select ok(private.is_external_avatar_url('https://cdn.example.com/api/images/workspaces/logo.png'), 'external link accepted: a legacy CDN path with api and workspaces apart');
select ok(private.is_external_avatar_url('https://example.com/api/workspaces'), 'external link accepted: the workspaces route with no avatar');
select ok(private.is_external_avatar_url('https://example.com/api/workspaces/12/avatars/../../x.png'), 'external link accepted: a dot-dot that climbs out of the avatar route');
select ok(private.is_external_avatar_url('https://cdn.example.com/assets/api/workspaces/current/avatars/logo.png'), 'external link accepted: a nested path that mimics the route');
select ok(private.is_external_avatar_url('https://example.com/api/workspaces/12/avatars/foo.png'), 'external link accepted: the route with a non-uuid file');
select ok(private.is_external_avatar_url('https://example.com/api/workspaces/12/avatars'), 'external link accepted: the avatars folder itself');
select ok(private.is_external_avatar_url('https://example.com/api/workspaces/0x0c/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), 'external link accepted: a non-numeric workspace');
select ok(private.is_external_avatar_url('https://example.com/x/api/workspaces/1/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), 'external link accepted: a prefix before the route');
select ok(private.is_external_avatar_url('https://example.com/api/workspaces/1/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.gif'), 'external link accepted: another extension');
select ok(not private.is_external_avatar_url('https://example.com/%61pi/workspaces/1/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), 'app route refused: an encoded letter forming api');
select ok(not private.is_external_avatar_url('https://example.com/%41PI/workspaces/1/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), 'app route refused: encoded upper-case letters forming API');
select ok(not private.is_external_avatar_url('https://example.com/api%2fworkspaces/1/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), 'app route refused: an encoded slash between api and workspaces');
select ok(not private.is_external_avatar_url('https://example.com/api%2Fworkspaces%2F1/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), 'app route refused: an upper-case encoded slash');
select ok(not private.is_external_avatar_url('https://example.com/api%5cworkspaces%5c1/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), 'app route refused: an encoded backslash');
select ok(not private.is_external_avatar_url('https://example.com\api\workspaces\1\avatars\0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), 'app route refused: literal backslashes');
select ok(not private.is_external_avatar_url('https://example.com//api//workspaces/1/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), 'app route refused: doubled slashes');
select ok(not private.is_external_avatar_url('https://example.com/api/./workspaces/1/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), 'app route refused: a dot segment');
select ok(not private.is_external_avatar_url('https://example.com/api/x/../workspaces/1/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), 'app route refused: a dot-dot segment');
select ok(not private.is_external_avatar_url('https://example.com/API/Workspaces/1/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), 'app route refused: upper case');
select ok(not private.is_external_avatar_url('https://example.com/api/workspaces/12/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), 'app route refused: the root avatar route');
select ok(not private.is_external_avatar_url('https://example.com/%61pi/./workspaces/12/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), 'app route refused: an encoded letter and a dot segment');
select ok(not private.is_external_avatar_url('https://example.com/api/x/../workspaces/12/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), 'app route refused: a dot-dot segment into the route');
select ok(not private.is_external_avatar_url('https://example.com/x/%2E%2E/api/workspaces/12/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.webp'), 'app route refused: an encoded dot-dot segment');
select ok(not private.is_external_avatar_url('https://example.com/api/workspaces/12/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.jpg/'), 'app route refused: a trailing slash');
select ok(not private.is_external_avatar_url('https://example.com/api/workspaces/012/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), 'app route refused: a leading-zero workspace');
select is(pg_temp.try_avatar('https://cdn.example.test/a%31.png?v=%61'), null, 'an existing-style CDN link with escapes saves');
select is(pg_temp.try_avatar('https://vayu.example.test/%61pi/workspaces/950002/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png'), '23514', 'the CHECK refuses an encoded app route');
select has_function('private', 'is_external_avatar_url', array['text'], 'private.is_external_avatar_url exists');
select ok(not has_function_privilege('anon', 'private.is_external_avatar_url(text)', 'execute'), 'anon cannot run the external link check');
select is(
  pg_temp.error_state($$insert into public.editors (workspace_id, display_name, avatar_url)
    values (950002, 'Cross', '/api/workspaces/950001/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png')$$),
  '23514', 'a new editor cannot point at another workspace''s avatar');

-- An object in the bucket (as the service role would store it).
insert into storage.objects (bucket_id, name) values ('editor-avatars', '950001/1b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.webp');

-- Owner writes and RPC output ------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950001","role":"authenticated"}', true);
set local role authenticated;
select is(
  pg_temp.error_state($$update public.editors set avatar_url = '/api/workspaces/950001/avatars/1b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.webp' where id = 950201$$),
  null, 'the owner can save an own-workspace avatar path');
select is(
  pg_temp.error_state($$update public.editors set avatar_url = '/api/workspaces/950002/avatars/1b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.webp' where id = 950201$$),
  '23514', 'the owner cannot save another workspace''s avatar path');
select is(
  (select e ->> 'avatar_url'
   from jsonb_array_elements(public.get_owner_scoreboard(950001, '2026-11-01', '2026-11-30') -> 'editors') e
   where (e ->> 'editor_id')::bigint = 950201),
  '/api/workspaces/950001/avatars/1b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.webp', 'the scoreboard returns the avatar path as stored');
reset role;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950002","role":"authenticated"}', true);
set local role authenticated;
select is(
  public.get_my_editor_performance(950001, '2026-11-01', '2026-11-30') ->> 'avatar_url',
  '/api/workspaces/950001/avatars/1b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.webp', 'my performance returns the avatar path as stored');
select is(
  (select count(*)::int from storage.objects where bucket_id = 'editor-avatars'),
  0, 'an editor sees no objects in the bucket directly');
reset role;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950001","role":"authenticated"}', true);
set local role authenticated;
select is(
  (select count(*)::int from storage.objects where bucket_id = 'editor-avatars'),
  0, 'the owner sees no objects in the bucket directly either (service role only)');
reset role;
select set_config('request.jwt.claims', '', true);

select * from finish();
rollback;
