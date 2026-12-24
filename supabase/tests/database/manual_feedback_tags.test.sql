-- pgTAP: migration 20261221151701_manual_feedback_tags.
--   - editor_tags shape: label trimmed 1..80 chars without control characters,
--     unit_key NULL or 'v:'/'a:' + printable ASCII, case-insensitive unique
--     per (workspace, editor, unit), ON DELETE CASCADE from editors;
--   - privileges: anon nothing; authenticated SELECT/DELETE and INSERT of
--     (workspace_id, editor_id, unit_key, label) only, no UPDATE, no created_by;
--   - insert guard: a unit tag needs a unit resolved to that editor in that
--     workspace (hint unit_not_attributed), also for service_role;
--   - RLS: Owner/Admin add, read and delete their workspace's tags; an editor
--     reads only their own unit tags (never profile tags, never another
--     editor's), writes nothing; archived editors, outsiders and other
--     workspaces read nothing.
-- Run with `npx supabase test db` (Docker).
begin;
create extension if not exists pgtap with schema extensions;
select plan(54);

-- ---------------------------------------------------------------------------
-- Fixtures
--   W1 960001: owner O, admin M, editors Eve (E1) and Ann (E2), Zed (E4, no login).
--   W2 960002: owner X, editor row Other (E3).
--   A1 (video v1) -> Eve (ad link); A2 (no video, key a:960102) -> Ann;
--   A3 (video v3) unlinked; W2's A4 also has video v1 and is linked to Other.
-- ---------------------------------------------------------------------------
insert into public.workspaces (id, name) overriding system value values (960001, 'W1'), (960002, 'W2');
insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-000000960001', 'ft-owner@example.test'),
  ('00000000-0000-4000-8000-000000960002', 'ft-admin@example.test'),
  ('00000000-0000-4000-8000-000000960003', 'ft-eve@example.test'),
  ('00000000-0000-4000-8000-000000960004', 'ft-ann@example.test'),
  ('00000000-0000-4000-8000-000000960005', 'ft-outsider@example.test');
insert into public.workspace_members (workspace_id, user_id, role) values
  (960001, '00000000-0000-4000-8000-000000960001', 'owner'),
  (960001, '00000000-0000-4000-8000-000000960002', 'admin'),
  (960001, '00000000-0000-4000-8000-000000960003', 'editor'),
  (960001, '00000000-0000-4000-8000-000000960004', 'editor'),
  (960002, '00000000-0000-4000-8000-000000960005', 'owner');

insert into public.meta_connections (id, workspace_id, ad_account_id, currency) overriding system value values
  (960001, 960001, 'act_960001', 'USD'), (960002, 960002, 'act_960002', 'USD');
insert into public.campaigns (id, workspace_id, connection_id, meta_campaign_id, name) overriding system value values
  (960001, 960001, 960001, '960001', 'C1'), (960002, 960002, 960002, '960002', 'C2');
insert into public.ad_sets (id, workspace_id, campaign_id, meta_adset_id, name) overriding system value values
  (960011, 960001, 960001, '960011', 'S1'), (960021, 960002, 960002, '960021', 'S2');
insert into public.ads (id, workspace_id, campaign_id, ad_set_id, meta_ad_id, name, video_id)
  overriding system value values
  (960101, 960001, 960001, 960011, '960101', 'A1', 'v1'),
  (960102, 960001, 960001, 960011, '960102', 'A2', null),
  (960103, 960001, 960001, 960011, '960103', 'A3', 'v3'),
  (960104, 960002, 960002, 960021, '960104', 'A4', 'v1');
insert into public.editors (id, workspace_id, user_id, display_name) overriding system value values
  (960201, 960001, '00000000-0000-4000-8000-000000960003', 'Eve'),
  (960202, 960001, '00000000-0000-4000-8000-000000960004', 'Ann'),
  (960203, 960002, null, 'Other'),
  (960204, 960001, null, 'Zed');
insert into public.editor_ad_links (workspace_id, editor_id, role, scope, ad_id) values
  (960001, 960201, 'full', 'ad', 960101),
  (960001, 960202, 'full', 'ad', 960102),
  (960002, 960203, 'full', 'ad', 960104);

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
grant execute on function pg_temp.err(text) to authenticated, anon, service_role;

-- ---------------------------------------------------------------------------
-- 1. Schema and privileges
-- ---------------------------------------------------------------------------
select has_table('public', 'editor_tags', 'editor_tags exists');
select ok((select relrowsecurity from pg_class where oid = 'public.editor_tags'::regclass), 'editor_tags has RLS enabled');
select col_is_null('public', 'editor_tags', 'unit_key', 'unit_key is nullable (profile tags)');
select col_not_null('public', 'editor_tags', 'label', 'label is NOT NULL');
select has_index('public', 'editor_tags', 'editor_tags_unique_label', 'the case-insensitive unique index exists');
select ok(not has_any_column_privilege('anon', 'public.editor_tags', 'select,insert,update'), 'anon has no column privilege');
select ok(not has_table_privilege('anon', 'public.editor_tags', 'delete'), 'anon cannot delete');
select ok(not has_any_column_privilege('authenticated', 'public.editor_tags', 'update'), 'authenticated has no UPDATE');
select ok(not has_column_privilege('authenticated', 'public.editor_tags', 'created_by', 'insert'),
  'authenticated cannot set created_by');
select ok(has_column_privilege('authenticated', 'public.editor_tags', 'label', 'insert'), 'authenticated may insert label');

-- ---------------------------------------------------------------------------
-- 2. Constraints (postgres; the guard checks every unit tag)
-- ---------------------------------------------------------------------------
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, label) values (960001, 960201, ' pad')$$),
  '23514:', 'an untrimmed label is refused');
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, label) values (960001, 960201, '')$$),
  '23514:', 'an empty label is refused');
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, label) values (960001, 960201, repeat('x', 81))$$),
  '23514:', 'an 81-character label is refused');
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, label) values (960001, 960201, E'a\tb')$$),
  '23514:', 'a label with a control character is refused');
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, unit_key, label) values (960001, 960201, 'x:1', 'k')$$),
  '23514:', 'a unit_key without the v:/a: prefix is refused');
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, unit_key, label) values (960001, 960201, 'v:', 'k')$$),
  '23514:', 'an empty unit id is refused');
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, unit_key, label) values (960001, 960201, 'v:a b', 'k')$$),
  '23514:', 'a unit_key with a space is refused');
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, label) values (960001, 960203, 'k')$$),
  '23503:', 'an editor of another workspace is refused (composite FK)');
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, label) values (960001, 960204, repeat('z', 80))$$),
  'ok', 'an 80-character profile tag is accepted');
delete from public.editors where id = 960204;
select is((select count(*)::int from public.editor_tags where editor_id = 960204), 0, 'deleting an editor deletes their tags');

-- ---------------------------------------------------------------------------
-- 3. Owner
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000960001","role":"authenticated"}', true);
set local role authenticated;
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, label) values (960001, 960201, 'Strong pacing')$$),
  'ok', 'the owner adds a profile tag');
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, unit_key, label) values (960001, 960201, 'v:v1', 'Great hook')$$),
  'ok', 'the owner adds a unit tag on Eve''s video');
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, unit_key, label) values (960001, 960202, 'a:960102', 'Weak CTA')$$),
  'ok', 'the owner adds a unit tag on Ann''s no-video ad');
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, label) values (960001, 960202, 'Ann profile')$$),
  'ok', 'the owner adds a profile tag for Ann');
select is((select created_by from public.editor_tags where label = 'Great hook'),
  '00000000-0000-4000-8000-000000960001'::uuid, 'created_by is the caller');
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, unit_key, label) values (960001, 960201, 'v:v1', 'GREAT HOOK')$$),
  '23505:', 'a case-insensitive duplicate on the same unit is refused');
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, label) values (960001, 960201, 'strong PACING')$$),
  '23505:', 'a case-insensitive duplicate profile tag is refused');
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, label) values (960001, 960201, 'Great hook')$$),
  'ok', 'the same label as a profile tag is a different tag');
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, unit_key, label) values (960001, 960201, 'a:960102', 'x')$$),
  '23514:unit_not_attributed', 'a unit attributed to another editor is refused');
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, unit_key, label) values (960001, 960201, 'v:v3', 'x')$$),
  '23514:unit_not_attributed', 'an unlinked unit is refused');
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, unit_key, label) values (960001, 960201, 'v:nope', 'x')$$),
  '23514:unit_not_attributed', 'an unknown unit is refused');
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, unit_key, label) values (960001, 960201, 'a:960101', 'x')$$),
  '23514:unit_not_attributed', 'in unique_video_id mode a video ad''s a: key is not its unit key');
select is(split_part(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, label, created_by) values (960001, 960201, 'y', '00000000-0000-4000-8000-000000960002')$$), ':', 1),
  '42501', 'the owner cannot set created_by');
select is(split_part(pg_temp.err($$update public.editor_tags set label = 'z'$$), ':', 1),
  '42501', 'the owner cannot update a tag');
select is(split_part(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, label) values (960002, 960203, 'x')$$), ':', 1),
  '42501', 'the owner cannot tag in another workspace');
select is((select count(*)::int from public.editor_tags), 5, 'the owner reads every W1 tag');
reset role;

-- A W2 tag (postgres; Other's own unit v1 in W2).
select set_config('request.jwt.claims', '', true);
insert into public.editor_tags (workspace_id, editor_id, unit_key, label) values (960002, 960203, 'v:v1', 'W2 tag');

-- service_role is checked too.
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, unit_key, label) values (960001, 960202, 'v:v1', 'x')$$),
  '23514:unit_not_attributed', 'service_role cannot tag a unit the editor does not hold');
reset role;

-- ---------------------------------------------------------------------------
-- 4. Admin
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000960002","role":"authenticated"}', true);
set local role authenticated;
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, unit_key, label) values (960001, 960201, 'v:v1', 'Admin note')$$),
  'ok', 'an admin adds a unit tag');
select is((select count(*)::int from public.editor_tags), 6, 'an admin reads every W1 tag and no W2 tag');
with d as (delete from public.editor_tags where label = 'Admin note' returning id)
select is((select count(*)::int from d), 1, 'an admin deletes a tag');
reset role;

-- ---------------------------------------------------------------------------
-- 5. Editors
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000960003","role":"authenticated"}', true);
set local role authenticated;
select is((select array_agg(label order by label) from public.editor_tags), array['Great hook'],
  'Eve reads only her own unit tag (no profile tag, nothing of Ann''s)');
select is((select count(*)::int from public.editor_tags where unit_key is null), 0, 'Eve reads no profile tag');
select is(split_part(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, unit_key, label) values (960001, 960201, 'v:v1', 'self')$$), ':', 1),
  '42501', 'Eve cannot add a tag');
select is(split_part(pg_temp.err($$update public.editor_tags set label = 'z'$$), ':', 1),
  '42501', 'Eve cannot update a tag');
with d as (delete from public.editor_tags returning id)
select is((select count(*)::int from d), 0, 'Eve deletes nothing');
reset role;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000960004","role":"authenticated"}', true);
set local role authenticated;
select is((select array_agg(label order by label) from public.editor_tags), array['Weak CTA'],
  'Ann reads only her own unit tag');
reset role;

select set_config('request.jwt.claims', '', true);
select is((select count(*)::int from public.editor_tags where workspace_id = 960001), 5, 'Eve''s delete removed nothing');
update public.editors set is_active = false where id = 960201;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000960003","role":"authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.editor_tags), 0, 'an archived editor reads no tag');
reset role;

-- ---------------------------------------------------------------------------
-- 6. Outsiders, other workspaces, anon
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000960005","role":"authenticated"}', true);
set local role authenticated;
select is((select array_agg(label) from public.editor_tags), array['W2 tag'], 'W2''s owner reads only W2 tags');
with d as (delete from public.editor_tags where workspace_id = 960001 returning id)
select is((select count(*)::int from d), 0, 'W2''s owner cannot delete W1 tags');
reset role;

select set_config('request.jwt.claims', '{"role":"anon"}', true);
set local role anon;
select is(split_part(pg_temp.err($$select count(*) from public.editor_tags$$), ':', 1), '42501', 'anon cannot read tags');
select is(split_part(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, label) values (960001, 960202, 'x')$$), ':', 1),
  '42501', 'anon cannot add tags');
reset role;
select set_config('request.jwt.claims', '', true);

-- ---------------------------------------------------------------------------
-- 7. win_unit_mode = 'ad_id': the unit key of a video ad is 'a:<meta_ad_id>'
--    (the key private.analytics_units shows), and the video key is not.
-- ---------------------------------------------------------------------------
update public.workspace_settings set win_unit_mode = 'ad_id' where workspace_id = 960001;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000960001","role":"authenticated"}', true);
set local role authenticated;
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, unit_key, label) values (960001, 960201, 'a:960101', 'Ad-mode tag')$$),
  'ok', 'in ad_id mode the owner tags a video-backed ad by its a: key');
select is(pg_temp.err($$insert into public.editor_tags (workspace_id, editor_id, unit_key, label) values (960001, 960201, 'v:v1', 'Video key')$$),
  '23514:unit_not_attributed', 'in ad_id mode the v: key is refused');
reset role;
select set_config('request.jwt.claims', '', true);

select * from finish();
rollback;
