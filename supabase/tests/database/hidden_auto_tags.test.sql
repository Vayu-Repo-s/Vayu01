-- pgTAP: migration 20261221152728_hidden_auto_tags.
--   - editor_hidden_auto_tags shape: unit_key NULL or 'v:'/'a:' + printable
--     ASCII; code allow-listed by scope (profile codes only with a NULL
--     unit_key, unit codes only with a unit); one row per
--     (workspace, editor, unit, code); ON DELETE CASCADE from editors;
--   - privileges: anon nothing; authenticated SELECT/DELETE and INSERT of
--     (workspace_id, editor_id, unit_key, code) only, no UPDATE, no created_by;
--   - insert guard (shared with editor_tags): a unit code needs a unit resolved
--     to that editor (hint unit_not_attributed), also in win_unit_mode
--     'ad_id' and for service_role; restoring (delete) works after an unlink;
--   - RLS: Owner/Admin hide, read and restore; an editor reads only the
--     editor-safe craft codes on their own units (never winner_iterate,
--     testing_low_spend or a profile code, never another editor's row) and
--     writes nothing; archived editors, outsiders and other workspaces read
--     nothing;
--   - no analytics function reads the table.
-- Run with `npx supabase test db` (Docker).
begin;
create extension if not exists pgtap with schema extensions;
select plan(61);

-- ---------------------------------------------------------------------------
-- Fixtures
--   W1 961001: owner O, admin M, editors Eve (E1) and Ann (E2), Zed (E4, no login).
--   W2 961002: owner X, editor row Other (E3).
--   A1 (video v1) -> Eve; A2 (no video, key a:961102) -> Ann; A3 (video v3)
--   unlinked; W2's A4 also has video v1 and is linked to Other.
-- ---------------------------------------------------------------------------
insert into public.workspaces (id, name) overriding system value values (961001, 'W1'), (961002, 'W2');
insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-000000961001', 'ht-owner@example.test'),
  ('00000000-0000-4000-8000-000000961002', 'ht-admin@example.test'),
  ('00000000-0000-4000-8000-000000961003', 'ht-eve@example.test'),
  ('00000000-0000-4000-8000-000000961004', 'ht-ann@example.test'),
  ('00000000-0000-4000-8000-000000961005', 'ht-outsider@example.test');
insert into public.workspace_members (workspace_id, user_id, role) values
  (961001, '00000000-0000-4000-8000-000000961001', 'owner'),
  (961001, '00000000-0000-4000-8000-000000961002', 'admin'),
  (961001, '00000000-0000-4000-8000-000000961003', 'editor'),
  (961001, '00000000-0000-4000-8000-000000961004', 'editor'),
  (961002, '00000000-0000-4000-8000-000000961005', 'owner');

insert into public.meta_connections (id, workspace_id, ad_account_id, currency) overriding system value values
  (961001, 961001, 'act_961001', 'USD'), (961002, 961002, 'act_961002', 'USD');
insert into public.campaigns (id, workspace_id, connection_id, meta_campaign_id, name) overriding system value values
  (961001, 961001, 961001, '961001', 'C1'), (961002, 961002, 961002, '961002', 'C2');
insert into public.ad_sets (id, workspace_id, campaign_id, meta_adset_id, name) overriding system value values
  (961011, 961001, 961001, '961011', 'S1'), (961021, 961002, 961002, '961021', 'S2');
insert into public.ads (id, workspace_id, campaign_id, ad_set_id, meta_ad_id, name, video_id)
  overriding system value values
  (961101, 961001, 961001, 961011, '961101', 'A1', 'v1'),
  (961102, 961001, 961001, 961011, '961102', 'A2', null),
  (961103, 961001, 961001, 961011, '961103', 'A3', 'v3'),
  (961104, 961002, 961002, 961021, '961104', 'A4', 'v1');
insert into public.editors (id, workspace_id, user_id, display_name) overriding system value values
  (961201, 961001, '00000000-0000-4000-8000-000000961003', 'Eve'),
  (961202, 961001, '00000000-0000-4000-8000-000000961004', 'Ann'),
  (961203, 961002, null, 'Other'),
  (961204, 961001, null, 'Zed');
insert into public.editor_ad_links (workspace_id, editor_id, role, scope, ad_id) values
  (961001, 961201, 'full', 'ad', 961101),
  (961001, 961202, 'full', 'ad', 961102),
  (961002, 961203, 'full', 'ad', 961104);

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

-- hide(ws, editor, unit_key or null, code)
create function pg_temp.hide(ws bigint, ed bigint, uk text, cd text)
returns text language sql as $$
  select pg_temp.err(format(
    'insert into public.editor_hidden_auto_tags (workspace_id, editor_id, unit_key, code) values (%s, %s, %L, %L)',
    ws, ed, uk, cd));
$$;
grant execute on function pg_temp.hide(bigint, bigint, text, text) to authenticated, anon, service_role;

-- ---------------------------------------------------------------------------
-- 1. Schema and privileges
-- ---------------------------------------------------------------------------
select has_table('public', 'editor_hidden_auto_tags', 'editor_hidden_auto_tags exists');
select ok((select relrowsecurity from pg_class where oid = 'public.editor_hidden_auto_tags'::regclass), 'RLS is enabled');
select col_is_null('public', 'editor_hidden_auto_tags', 'unit_key', 'unit_key is nullable (profile codes)');
select col_not_null('public', 'editor_hidden_auto_tags', 'code', 'code is NOT NULL');
select has_index('public', 'editor_hidden_auto_tags', 'editor_hidden_auto_tags_unique', 'the unique index exists');
select ok(not has_any_column_privilege('anon', 'public.editor_hidden_auto_tags', 'select,insert,update'), 'anon has no column privilege');
select ok(not has_table_privilege('anon', 'public.editor_hidden_auto_tags', 'delete'), 'anon cannot delete');
select ok(not has_any_column_privilege('authenticated', 'public.editor_hidden_auto_tags', 'update'), 'authenticated has no UPDATE');
select ok(not has_column_privilege('authenticated', 'public.editor_hidden_auto_tags', 'created_by', 'insert'),
  'authenticated cannot set created_by');
select ok(has_column_privilege('authenticated', 'public.editor_hidden_auto_tags', 'code', 'insert'), 'authenticated may insert code');
select is(
  (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname in ('public', 'private') and p.prosrc ilike '%editor_hidden_auto_tags%'),
  0, 'no function (analytics included) reads editor_hidden_auto_tags');

-- ---------------------------------------------------------------------------
-- 2. Constraints (postgres; the guard checks every unit code)
-- ---------------------------------------------------------------------------
select is(pg_temp.hide(961001, 961201, null, 'fix_hook'), '23514:', 'a unit code on the profile is refused');
select is(pg_temp.hide(961001, 961201, null, 'winner_iterate'), '23514:', 'winner_iterate on the profile is refused');
select is(pg_temp.hide(961001, 961201, 'v:v1', 'a_player'), '23514:', 'a profile code on a unit is refused');
select is(pg_temp.hide(961001, 961201, 'v:v1', 'excellent'), '23514:', 'excellent on a unit is refused');
select is(pg_temp.hide(961001, 961201, null, 'made_up'), '23514:', 'an unknown profile code is refused');
select is(pg_temp.hide(961001, 961201, 'v:v1', 'made_up'), '23514:', 'an unknown unit code is refused');
select is(pg_temp.hide(961001, 961201, null, 'Excellent'), '23514:', 'codes are case-sensitive');
select is(pg_temp.hide(961001, 961201, 'x:1', 'fix_hook'), '23514:', 'a unit_key without the v:/a: prefix is refused');
select is(pg_temp.hide(961001, 961201, 'v:', 'fix_hook'), '23514:', 'an empty unit id is refused');
select is(pg_temp.hide(961001, 961203, null, 'strong'), '23503:', 'an editor of another workspace is refused (composite FK)');
select is(pg_temp.hide(961001, 961204, null, 'at_risk'), 'ok', 'a profile code on Zed is accepted');
delete from public.editors where id = 961204;
select is((select count(*)::int from public.editor_hidden_auto_tags where editor_id = 961204), 0,
  'deleting an editor deletes their hidden codes');

-- ---------------------------------------------------------------------------
-- 3. Owner
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000961001","role":"authenticated"}', true);
set local role authenticated;
select is(pg_temp.hide(961001, 961201, null, 'a_player'), 'ok', 'the owner hides a profile code');
select is(pg_temp.hide(961001, 961201, null, 'low_data'), 'ok', 'low_data is a profile code too');
select is(pg_temp.hide(961001, 961201, 'v:v1', 'low_data'), 'ok', 'and a unit code');
select is(pg_temp.hide(961001, 961201, 'v:v1', 'fix_hook'), 'ok', 'the owner hides a craft code on Eve''s video');
select is(pg_temp.hide(961001, 961201, 'v:v1', 'winner_iterate'), 'ok', 'the owner hides winner_iterate on Eve''s video');
select is(pg_temp.hide(961001, 961201, 'v:v1', 'testing_low_spend'), 'ok', 'the owner hides testing_low_spend on Eve''s video');
select is(pg_temp.hide(961001, 961202, 'a:961102', 'strong_craft'), 'ok', 'the owner hides a code on Ann''s no-video ad');
select is((select created_by from public.editor_hidden_auto_tags where code = 'fix_hook'),
  '00000000-0000-4000-8000-000000961001'::uuid, 'created_by is the caller');
select is(pg_temp.hide(961001, 961201, 'v:v1', 'fix_hook'), '23505:', 'hiding the same unit code twice is one row');
select is(pg_temp.hide(961001, 961201, null, 'a_player'), '23505:', 'hiding the same profile code twice is one row');
select is(pg_temp.hide(961001, 961201, 'a:961102', 'fix_body'), '23514:unit_not_attributed', 'a unit of another editor is refused');
select is(pg_temp.hide(961001, 961201, 'v:v3', 'fix_body'), '23514:unit_not_attributed', 'an unlinked unit is refused');
select is(pg_temp.hide(961001, 961201, 'a:961101', 'fix_body'), '23514:unit_not_attributed',
  'in unique_video_id mode a video ad''s a: key is not its unit key');
select is(split_part(pg_temp.err($$insert into public.editor_hidden_auto_tags (workspace_id, editor_id, code, created_by) values (961001, 961201, 'strong', '00000000-0000-4000-8000-000000961002')$$), ':', 1),
  '42501', 'the owner cannot set created_by');
select is(split_part(pg_temp.err($$update public.editor_hidden_auto_tags set code = 'strong'$$), ':', 1),
  '42501', 'the owner cannot update a row');
select is(split_part(pg_temp.hide(961002, 961203, null, 'strong'), ':', 1), '42501', 'the owner cannot hide in another workspace');
select is((select count(*)::int from public.editor_hidden_auto_tags), 7, 'the owner reads every W1 row');
reset role;

-- A W2 row (postgres; Other's own unit v1 in W2).
select set_config('request.jwt.claims', '', true);
insert into public.editor_hidden_auto_tags (workspace_id, editor_id, unit_key, code) values (961002, 961203, 'v:v1', 'fix_hook');

select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;
select is(pg_temp.hide(961001, 961202, 'v:v1', 'fix_hook'), '23514:unit_not_attributed',
  'service_role cannot hide a code on a unit the editor does not hold');
reset role;

-- ---------------------------------------------------------------------------
-- 4. Admin: hide and restore
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000961002","role":"authenticated"}', true);
set local role authenticated;
select is(pg_temp.hide(961001, 961201, 'v:v1', 'short_video'), 'ok', 'an admin hides a unit code');
select is((select count(*)::int from public.editor_hidden_auto_tags), 8, 'an admin reads every W1 row and no W2 row');
with d as (delete from public.editor_hidden_auto_tags
           where workspace_id = 961001 and editor_id = 961201 and unit_key = 'v:v1' and code = 'short_video' returning id)
select is((select count(*)::int from d), 1, 'an admin restores it');
with d as (delete from public.editor_hidden_auto_tags
           where workspace_id = 961001 and editor_id = 961201 and unit_key = 'v:v1' and code = 'short_video' returning id)
select is((select count(*)::int from d), 0, 'restoring again deletes nothing (and does not fail)');
reset role;

-- ---------------------------------------------------------------------------
-- 5. Editors
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000961003","role":"authenticated"}', true);
set local role authenticated;
select is((select array_agg(code order by code) from public.editor_hidden_auto_tags), array['fix_hook', 'low_data'],
  'Eve reads only the craft codes on her own unit');
select is((select count(*)::int from public.editor_hidden_auto_tags where code in ('winner_iterate', 'testing_low_spend')), 0,
  'Eve never reads a spend-derived code');
select is((select count(*)::int from public.editor_hidden_auto_tags where unit_key is null), 0, 'Eve reads no profile code');
select is(split_part(pg_temp.hide(961001, 961201, 'v:v1', 'fix_body'), ':', 1), '42501', 'Eve cannot hide a code');
select is(split_part(pg_temp.err($$update public.editor_hidden_auto_tags set code = 'fix_body'$$), ':', 1),
  '42501', 'Eve cannot update a row');
with d as (delete from public.editor_hidden_auto_tags returning id)
select is((select count(*)::int from d), 0, 'Eve restores nothing');
reset role;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000961004","role":"authenticated"}', true);
set local role authenticated;
select is((select array_agg(code) from public.editor_hidden_auto_tags), array['strong_craft'], 'Ann reads only her own row');
reset role;

select set_config('request.jwt.claims', '', true);
select is((select count(*)::int from public.editor_hidden_auto_tags where workspace_id = 961001), 7, 'Eve''s delete removed nothing');
update public.editors set is_active = false where id = 961201;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000961003","role":"authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.editor_hidden_auto_tags), 0, 'an archived editor reads nothing');
reset role;
select set_config('request.jwt.claims', '', true);
update public.editors set is_active = true where id = 961201;

-- ---------------------------------------------------------------------------
-- 6. Outsiders, other workspaces, anon
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000961005","role":"authenticated"}', true);
set local role authenticated;
select is((select array_agg(workspace_id) from public.editor_hidden_auto_tags), array[961002::bigint], 'W2''s owner reads only W2 rows');
with d as (delete from public.editor_hidden_auto_tags where workspace_id = 961001 returning id)
select is((select count(*)::int from d), 0, 'W2''s owner cannot restore W1 codes');
reset role;

select set_config('request.jwt.claims', '{"role":"anon"}', true);
set local role anon;
select is(split_part(pg_temp.err($$select count(*) from public.editor_hidden_auto_tags$$), ':', 1), '42501', 'anon cannot read');
select is(split_part(pg_temp.hide(961001, 961202, null, 'strong'), ':', 1), '42501', 'anon cannot hide');
reset role;
select set_config('request.jwt.claims', '', true);

-- ---------------------------------------------------------------------------
-- 7. Restore after an unlink; win_unit_mode = 'ad_id'
-- ---------------------------------------------------------------------------
update public.editor_ad_links set unlinked_at = now() where workspace_id = 961001 and editor_id = 961202;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000961001","role":"authenticated"}', true);
set local role authenticated;
with d as (delete from public.editor_hidden_auto_tags where editor_id = 961202 and unit_key = 'a:961102' and code = 'strong_craft' returning id)
select is((select count(*)::int from d), 1, 'a code on a unit that was later unlinked can still be restored');
reset role;
select set_config('request.jwt.claims', '', true);

update public.workspace_settings set win_unit_mode = 'ad_id' where workspace_id = 961001;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000961001","role":"authenticated"}', true);
set local role authenticated;
select is(pg_temp.hide(961001, 961201, 'a:961101', 'fix_cta_or_lp'), 'ok', 'in ad_id mode a video-backed ad is hidden by its a: key');
select is(pg_temp.hide(961001, 961201, 'v:v1', 'fix_cta_or_lp'), '23514:unit_not_attributed', 'in ad_id mode the v: key is refused');
reset role;
select set_config('request.jwt.claims', '', true);

select * from finish();
rollback;
