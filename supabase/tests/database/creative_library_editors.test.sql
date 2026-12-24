-- pgTAP: the editor filter list (get_creative_library_editors) and the
-- versioned replacement of a column's options, as PATCH /columns/:id does it,
-- and unique column names.
-- Run with `npx supabase test db` (Docker).
begin;
create extension if not exists pgtap with schema extensions;
select no_plan();

insert into public.workspaces (id, name) overriding system value values (980001, 'W1'), (980002, 'W2');
insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-000000980001', 'ce-owner@example.test'),
  ('00000000-0000-4000-8000-000000980002', 'ce-admin@example.test'),
  ('00000000-0000-4000-8000-000000980003', 'ce-eve@example.test'),
  ('00000000-0000-4000-8000-000000980005', 'ce-outsider@example.test');
insert into public.workspace_members (workspace_id, user_id, role) values
  (980001, '00000000-0000-4000-8000-000000980001', 'owner'),
  (980001, '00000000-0000-4000-8000-000000980002', 'admin'),
  (980001, '00000000-0000-4000-8000-000000980003', 'editor'),
  (980002, '00000000-0000-4000-8000-000000980005', 'owner');
insert into public.editors (id, workspace_id, user_id, display_name, avatar_url, notes, is_active) overriding system value values
  (980201, 980001, '00000000-0000-4000-8000-000000980003', 'Eve', 'https://cdn.example.com/eve.png', 'secret note', true),
  (980202, 980001, null, 'ann', 'https://cdn.example.com/ann.png', 'secret note', true),
  (980203, 980001, null, 'Gone', null, null, false),
  (980204, 980002, null, 'Other', null, null, true);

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
create function pg_temp.act_as(p_n integer)
returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', '00000000-0000-4000-8000-000000' || p_n, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
end;
$$;

-- ---------------------------------------------------------------------------
-- Editor list
-- ---------------------------------------------------------------------------
select ok(not has_function_privilege('anon', 'public.get_creative_library_editors(bigint)', 'execute'), 'anon cannot call it');
select ok(has_function_privilege('authenticated', 'public.get_creative_library_editors(bigint)', 'execute'), 'authenticated can');

select pg_temp.act_as(980003);
select is((select count(*)::int from public.editors), 1, 'RLS still shows an editor only their own row');
select is(
  (select jsonb_agg(to_jsonb(e)) from public.get_creative_library_editors(980001) e),
  '[{"editor_id": 980202, "display_name": "ann", "avatar_url": "https://cdn.example.com/ann.png"},
    {"editor_id": 980201, "display_name": "Eve", "avatar_url": "https://cdn.example.com/eve.png"}]'::jsonb,
  'an editor gets every active editor by name, exactly three keys, no notes');
select is(pg_temp.err('select * from public.get_creative_library_editors(980002)'), 'P0002:workspace_not_found', 'not another workspace''s');
reset role;

select pg_temp.act_as(980001);
select is((select array_agg(editor_id) from public.get_creative_library_editors(980001)), array[980202, 980201]::bigint[], 'the owner gets the same list');
reset role;
select pg_temp.act_as(980002);
select is((select array_agg(editor_id) from public.get_creative_library_editors(980001)), array[980202, 980201]::bigint[], 'the admin gets the same list');
reset role;
select pg_temp.act_as(980005);
select is(pg_temp.err('select * from public.get_creative_library_editors(980001)'), 'P0002:workspace_not_found', 'an outsider gets nothing');
select is(pg_temp.err('select * from public.get_creative_library_editors(null)'), 'P0002:workspace_not_found', 'no workspace, nothing');
reset role;
select set_config('request.jwt.claims', '', true);
set local role authenticated;
select is(pg_temp.err('select * from public.get_creative_library_editors(980001)'), '42501:', 'signed out: refused');
reset role;

-- ---------------------------------------------------------------------------
-- Stale options: Eve loaded the column at V1, then the admin added "new" and
-- used it. Eve's save of her old list must match no row.
-- ---------------------------------------------------------------------------
insert into public.meta_connections (id, workspace_id, ad_account_id, currency) overriding system value values (980001, 980001, 'act_980001', 'USD');
insert into public.campaigns (id, workspace_id, connection_id, meta_campaign_id, name) overriding system value values (980001, 980001, 980001, '980001', 'C');
insert into public.ad_sets (id, workspace_id, campaign_id, meta_adset_id, name) overriding system value values (980011, 980001, 980001, '980011', 'S');
insert into public.ads (id, workspace_id, campaign_id, ad_set_id, meta_ad_id, name) overriding system value values (980101, 980001, 980001, 980011, '980101', 'A');
insert into public.creative_library_columns (id, workspace_id, name, column_type, options, updated_at) overriding system value values
  (980301, 980001, 'Angle', 'multi_select', '[{"id":"old","label":"Old","color":null}]', '2026-12-01T10:00:00.123456Z');

select pg_temp.act_as(980002);
update public.creative_library_columns
set options = '[{"id":"old","label":"Old","color":null},{"id":"new","label":"New","color":null}]'
where id = 980301 and workspace_id = 980001 and updated_at = '2026-12-01T10:00:00.123456+00:00';
select is((select jsonb_array_length(options) from public.creative_library_columns where id = 980301), 2, 'the current version saves');
select isnt((select updated_at from public.creative_library_columns where id = 980301), '2026-12-01T10:00:00.123456Z'::timestamptz, 'and moves the version on');
select lives_ok($$select public.set_creative_library_cell(980001, 980101, 980301, '["old","new"]')$$, 'the new option is used');
reset role;

select pg_temp.act_as(980003);
with stale as (
  update public.creative_library_columns set options = '[{"id":"old","label":"Mine","color":null}]'
  where id = 980301 and workspace_id = 980001 and updated_at = '2026-12-01T10:00:00.123456+00:00'
  returning 1
)
select is((select count(*)::int from stale), 0, 'the stale version matches no row');
select is((select options -> 1 ->> 'id' from public.creative_library_columns where id = 980301), 'new', 'the teammate''s option survives');
select is((select value from public.creative_library_cell_values where column_id = 980301), '["old","new"]'::jsonb, 'and so does the cell');
update public.creative_library_columns set name = 'Renamed' where id = 980301 and workspace_id = 980001;
select is((select name || ':' || jsonb_array_length(options) from public.creative_library_columns where id = 980301), 'Renamed:2', 'a rename needs no version and keeps the options');

-- ---------------------------------------------------------------------------
-- Column names are unique in a workspace, in any case
-- ---------------------------------------------------------------------------
select is(pg_temp.err($$insert into public.creative_library_columns (workspace_id, name, column_type) values (980001, 'QA text', 'text')$$), 'ok', 'an editor adds a column');
select is(pg_temp.err($$insert into public.creative_library_columns (workspace_id, name, column_type) values (980001, 'qa TEXT', 'number')$$), '23505:', 'the same name in another case is refused');
select is(pg_temp.err($$update public.creative_library_columns set name = 'QA TEXT' where id = 980301$$), '23505:', 'and so is a rename to it');
select is((select name from public.creative_library_columns where id = 980301), 'Renamed', 'the refused rename changed nothing');
select is(pg_temp.err($$update public.creative_library_columns set name = 'qa text' where workspace_id = 980001 and name = 'QA text'$$), 'ok', 'a column can change its own case');
reset role;
select pg_temp.act_as(980005);
select is(pg_temp.err($$insert into public.creative_library_columns (workspace_id, name, column_type) values (980002, 'QA text', 'text')$$), 'ok', 'another workspace can use the name');
reset role;

select * from finish();
rollback;
