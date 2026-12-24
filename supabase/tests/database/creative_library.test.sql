-- pgTAP: migration 20261223125938_creative_library.
--   - columns, cells, tag groups/options and ad tags: privileges, CHECKs, cell
--     values that fit their column, pruning, positions;
--   - same-workspace integrity for every writer (composite FKs);
--   - RLS: Owner, Admin and Editor CRUD in their own workspace; outsiders and
--     anon nothing;
--   - get_creative_library_items: math, filters, paging, and no financial key,
--     name or search side channel for an editor.
-- Run with `npx supabase test db` (Docker).
begin;
create extension if not exists pgtap with schema extensions;
select no_plan();

-- ---------------------------------------------------------------------------
-- Fixtures
--   W1 970001: owner O, admin M, editors Eve (E1) and Ann (E2). W2 970002: X.
--   A1 Eve + Ann, A2 Ann, A3 unlinked and never delivered; A4 is W2's.
-- ---------------------------------------------------------------------------
insert into public.workspaces (id, name) overriding system value values (970001, 'W1'), (970002, 'W2');
insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-000000970001', 'cl-owner@example.test'),
  ('00000000-0000-4000-8000-000000970002', 'cl-admin@example.test'),
  ('00000000-0000-4000-8000-000000970003', 'cl-eve@example.test'),
  ('00000000-0000-4000-8000-000000970004', 'cl-ann@example.test'),
  ('00000000-0000-4000-8000-000000970005', 'cl-outsider@example.test');
insert into public.workspace_members (workspace_id, user_id, role) values
  (970001, '00000000-0000-4000-8000-000000970001', 'owner'),
  (970001, '00000000-0000-4000-8000-000000970002', 'admin'),
  (970001, '00000000-0000-4000-8000-000000970003', 'editor'),
  (970001, '00000000-0000-4000-8000-000000970004', 'editor'),
  (970002, '00000000-0000-4000-8000-000000970005', 'owner');
insert into public.meta_connections (id, workspace_id, ad_account_id, currency) overriding system value values
  (970001, 970001, 'act_970001', 'USD'), (970002, 970002, 'act_970002', 'EUR');
insert into public.campaigns (id, workspace_id, connection_id, meta_campaign_id, name) overriding system value values
  (970001, 970001, 970001, '970001', 'Secret Campaign'), (970002, 970002, 970002, '970002', 'C2');
insert into public.ad_sets (id, workspace_id, campaign_id, meta_adset_id, name) overriding system value values
  (970011, 970001, 970001, '970011', 'Secret Set'), (970021, 970002, 970002, '970021', 'S2');
insert into public.ads (id, workspace_id, campaign_id, ad_set_id, meta_ad_id, name, status, video_id)
  overriding system value values
  (970101, 970001, 970001, 970011, '970101', 'Alpha', 'ACTIVE', 'v1'),
  (970102, 970001, 970001, 970011, '970102', 'Beta', 'PAUSED', null),
  (970103, 970001, 970001, 970011, '970103', 'Gamma', 'PAUSED', 'v3'),
  (970104, 970002, 970002, 970021, '970104', 'Delta', 'ACTIVE', 'v1');
insert into public.products (id, workspace_id, name) overriding system value values (970301, 970001, 'Secret Product');
insert into public.editors (id, workspace_id, user_id, display_name) overriding system value values
  (970201, 970001, '00000000-0000-4000-8000-000000970003', 'Eve'),
  (970202, 970001, '00000000-0000-4000-8000-000000970004', 'Ann'),
  (970203, 970002, null, 'Other');
insert into public.editor_ad_links (workspace_id, editor_id, product_id, role, scope, ad_id) values
  (970001, 970201, 970301, 'hook', 'ad', 970101),
  (970001, 970202, 970301, 'body', 'ad', 970101),
  (970001, 970202, null, 'full', 'ad', 970102);
insert into public.ad_daily_metrics
  (workspace_id, ad_id, date, spend, impressions, purchases, purchase_value, video_3s_views, thruplays, outbound_clicks)
values
  (970001, 970101, '2026-12-01', 100, 1000, 2, 300, 500, 100, 10),
  (970001, 970101, '2026-12-02', 100, 3000, 2, 100, 300, 100, 30),
  (970001, 970101, '2026-11-01', 999, 9999, 9, 999, 999, 999, 99),
  (970001, 970102, '2026-12-01', 900, 100, 0, 0, 0, 0, 0),
  (970002, 970104, '2026-12-01', 50, 9000, 1, 50, 10, 10, 1);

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
returns void language sql as $$
  select set_config('request.jwt.claims',
    format('{"sub":"00000000-0000-4000-8000-00000097000%s","role":"authenticated"}', p_n), true);
$$;
create function pg_temp.lib(p_search text default null, p_tags bigint[] default null, p_editor bigint default null,
                            p_limit integer default 500, p_offset integer default 0)
returns jsonb language sql as $$
  select public.get_creative_library_items(970001, '2026-12-01', '2026-12-07', p_search, p_tags, p_editor, p_limit, p_offset);
$$;
create function pg_temp.names(p jsonb) returns text language sql as $$
  select coalesce(string_agg(i.value ->> 'name', ',' order by i.ord), '')
  from jsonb_array_elements(p -> 'items') with ordinality i(value, ord);
$$;
grant execute on all functions in schema pg_temp to authenticated, anon, service_role;

-- ---------------------------------------------------------------------------
-- 1. Privileges
-- ---------------------------------------------------------------------------
select ok((select relrowsecurity from pg_class where oid = ('public.' || t)::regclass), t || ' has RLS')
from unnest(array['creative_library_columns', 'creative_library_cell_values', 'creative_tag_groups',
                  'creative_tag_options', 'creative_ad_tags']) t;
select ok(not has_table_privilege('anon', 'public.' || t, 'select,insert,update,delete')
          and not has_any_column_privilege('anon', 'public.' || t, 'select,insert,update'), 'anon has nothing on ' || t)
from unnest(array['creative_library_columns', 'creative_library_cell_values', 'creative_tag_groups',
                  'creative_tag_options', 'creative_ad_tags']) t;
select ok(not has_any_column_privilege('authenticated', 'public.creative_ad_tags', 'update'), 'ad tags are never updated');
select ok(not has_column_privilege('authenticated', 'public.' || t, c, 'update'), format('no update of %s.%s', t, c))
from (values ('creative_library_columns', 'workspace_id'), ('creative_library_columns', 'column_type'),
             ('creative_library_columns', 'created_by'), ('creative_library_cell_values', 'ad_id'),
             ('creative_library_cell_values', 'updated_by'), ('creative_tag_groups', 'workspace_id'),
             ('creative_tag_options', 'group_id'), ('creative_tag_options', 'workspace_id')) x(t, c);
select ok(not has_function_privilege('anon', f, 'execute'), 'anon cannot run ' || f)
from unnest(array[
  'public.get_creative_library_items(bigint,date,date,text,bigint[],bigint,integer,integer)',
  'public.set_creative_library_cell(bigint,bigint,bigint,jsonb)',
  'public.set_creative_ad_tags(bigint,bigint,bigint[])',
  'public.set_creative_ad_tag(bigint,bigint,bigint,boolean)',
  'public.create_creative_tag_starter(bigint)']) f;

-- ---------------------------------------------------------------------------
-- 2. An editor manages everything in their workspace
-- ---------------------------------------------------------------------------
set local role authenticated;
select pg_temp.act_as(3);
select is(pg_temp.err($$insert into public.creative_library_columns (workspace_id, name, column_type) values
  (970001, 'Note', 'text')$$), 'ok', 'an editor adds a column');
insert into public.creative_library_columns (workspace_id, name, column_type) values (970001, 'Score', 'number');
insert into public.creative_library_columns (workspace_id, name, column_type) values (970001, 'Link', 'url');
insert into public.creative_library_columns (workspace_id, name, column_type) values (970001, 'Due', 'date');
insert into public.creative_library_columns (workspace_id, name, column_type, options) values
  (970001, 'State', 'single_select', '[{"id":"a","label":"A","color":null},{"id":"b","label":"B","color":"#ff0000"}]');
insert into public.creative_library_columns (workspace_id, name, column_type, options) values
  (970001, 'Multi', 'multi_select', '[{"id":"a","label":"A","color":null},{"id":"b","label":"B","color":null}]');
select is((select string_agg(name, ',' order by position, id) from public.creative_library_columns),
  'Note,Score,Link,Due,State,Multi', 'new columns go last');
select is((select created_by from public.creative_library_columns where name = 'Note'),
  '00000000-0000-4000-8000-000000970003'::uuid, 'created_by is the caller');
select is(pg_temp.err($$update public.creative_library_columns set name = 'Memo', is_visible = false, position = 2.5 where name = 'Note'$$),
  'ok', 'an editor renames, hides and moves a column');
select is((select string_agg(name, ',' order by position, id) from public.creative_library_columns),
  'Score,Link,Memo,Due,State,Multi', 'the column moved between its neighbours');
select is(pg_temp.err($$update public.creative_library_columns set name = 'x' || chr(10) where name = 'Memo'$$), '23514:', 'control characters are refused');
select is(pg_temp.err($$update public.creative_library_columns set position = 'NaN' where name = 'Memo'$$), '23514:', 'a NaN position is refused');
select is(pg_temp.err(format('insert into public.creative_library_columns (workspace_id, name, column_type, options) values (970001, ''x'', %L, %L)', t, o)),
  '23514:', d)
from (values
  ('text', '[{"id":"a","label":"A","color":null}]', 'options on a text column are refused'),
  ('money', '[]', 'an unknown type is refused'),
  ('single_select', '{}', 'non-array options are refused'),
  ('single_select', '[{"id":"a","label":"A"}]', 'a missing key is refused'),
  ('single_select', '[{"id":"a","label":"A","color":null,"x":1}]', 'an extra key is refused'),
  ('single_select', '[{"id":"a","label":"A","color":"red"}]', 'a bad colour is refused'),
  ('single_select', '[{"id":"a","label":"A","color":null},{"id":"a","label":"B","color":null}]', 'a repeated id is refused'),
  ('single_select', '[{"id":"a","label":"A","color":null},{"id":"b","label":"a","color":null}]', 'a repeated label is refused')) x(t, o, d);

-- Cells: (column, value, expected)
select is(pg_temp.err(format(
    'select public.set_creative_library_cell(970001, 970101, (select id from public.creative_library_columns where name = %L), %L::jsonb)', c, v)),
  e, format('%s <- %s', c, left(v, 40)))
from (values
  ('Memo', '"hello"', 'ok'), ('Memo', '"  "', '23514:invalid_cell_value'), ('Memo', '5', '23514:invalid_cell_value'),
  ('Memo', to_jsonb(repeat('x', 2001))::text, '23514:invalid_cell_value'),
  ('Score', '4.5', 'ok'), ('Score', '"4"', '23514:invalid_cell_value'), ('Score', '1e400', '23514:invalid_cell_value'),
  ('Link', '"https://example.com/a"', 'ok'), ('Link', '"javascript:alert(1)"', '23514:invalid_cell_value'),
  ('Link', '"http://example.com"', '23514:invalid_cell_value'),
  ('Due', '"2026-02-28"', 'ok'), ('Due', '"2026-02-30"', '23514:invalid_cell_value'), ('Due', '"0000-01-01"', '23514:invalid_cell_value'),
  ('State', '"a"', 'ok'), ('State', '"zz"', '23514:invalid_cell_value'),
  ('Multi', '["b","a"]', 'ok'), ('Multi', '["a","a"]', '23514:invalid_cell_value'), ('Multi', '[]', '23514:invalid_cell_value'),
  ('Multi', '["zz"]', '23514:invalid_cell_value'), ('Multi', '[1]', '23514:invalid_cell_value')) x(c, v, e);
select is((select count(*)::int from public.creative_library_cell_values), 6, 'six cells saved');
select lives_ok($$select public.set_creative_library_cell(970001, 970101, (select id from public.creative_library_columns where name = 'Score'), '7')$$, 'a cell is overwritten');
select is((select value from public.creative_library_cell_values v join public.creative_library_columns c on c.id = v.column_id where c.name = 'Score'),
  '7'::jsonb, 'the new value is stored');
select lives_ok($$select public.set_creative_library_cell(970001, 970101, (select id from public.creative_library_columns where name = 'Memo'), null)$$, 'a cell is cleared');
select lives_ok($$select public.set_creative_library_cell(970001, 970101, (select id from public.creative_library_columns where name = 'Memo'), 'null')$$, 'clearing twice is fine');
select is((select count(*)::int from public.creative_library_cell_values), 5, 'the cleared cell is gone');
select is(pg_temp.err($$select public.set_creative_library_cell(970001, 970104, (select id from public.creative_library_columns where name = 'Memo'), '"x"')$$),
  'P0002:ad_not_found', 'another workspace''s ad is not found');
select is(pg_temp.err($$select public.set_creative_library_cell(970001, 970101, 999999999999, '"x"')$$), 'P0002:column_not_found', 'an unknown column is not found');

-- Removing options prunes cells; renaming one keeps them.
update public.creative_library_columns set options = '[{"id":"a","label":"Renamed","color":null}]' where name = 'State';
select is((select count(*)::int from public.creative_library_cell_values v join public.creative_library_columns c on c.id = v.column_id where c.name = 'State'),
  1, 'a renamed option keeps its cells');
update public.creative_library_columns set options = '[{"id":"b","label":"B","color":null}]' where name in ('State', 'Multi');
select is((select count(*)::int from public.creative_library_cell_values v join public.creative_library_columns c on c.id = v.column_id where c.name = 'State'),
  0, 'a removed option clears a single select');
select is((select v.value from public.creative_library_cell_values v join public.creative_library_columns c on c.id = v.column_id where c.name = 'Multi'),
  '["b"]'::jsonb, 'a removed option leaves a multi select');

-- Tags
select lives_ok($$select public.create_creative_tag_starter(970001)$$, 'an editor adds the starter tags');
select lives_ok($$select public.create_creative_tag_starter(970001)$$, 'the starter can be repeated');
select is((select string_agg(g.name || ':' || o.name, ',' order by g.position, g.id, o.position, o.id)
           from public.creative_tag_groups g join public.creative_tag_options o on o.group_id = g.id),
  'Style:Offer,Style:UGC,Hook Type:Podcast,Hook Type:Testimonial', 'the starter tags exist once, in order');
select is((select string_agg(name || ':' || color, ',' order by id) from public.creative_tag_options where workspace_id = 970001),
  'Offer:#d97706,UGC:#15803d,Podcast:#1d4ed8,Testimonial:#be185d', 'the starter colors are app swatches');
select is(pg_temp.err($$insert into public.creative_tag_groups (workspace_id, name) values (970001, 'STYLE')$$), '23505:', 'group names are unique in any case');
select is(pg_temp.err($$insert into public.creative_tag_options (workspace_id, group_id, name) select 970001, id, 'offer' from public.creative_tag_groups where name = 'Style'$$),
  '23505:', 'option names are unique in a group');
select is(pg_temp.err($$update public.creative_tag_options set name = 'Offer!', color = '#000000', position = 9 where name = 'Offer'$$), 'ok', 'an editor edits an option');
update public.creative_tag_options set name = 'Offer' where name = 'Offer!';
select is(pg_temp.err($$update public.creative_tag_groups set name = 'Look' where name = 'Style'$$), 'ok', 'an editor renames a group');
select lives_ok($$select public.set_creative_ad_tags(970001, 970101, array(select id from public.creative_tag_options where name in ('Offer', 'Podcast')))$$, 'an editor tags an ad they do not own alone');
select lives_ok($$select public.set_creative_ad_tags(970001, 970102, array(select id from public.creative_tag_options where name in ('UGC', 'UGC')))$$, 'an editor tags an ad of someone else');
select is((select string_agg(o.name, ',' order by o.name) from public.creative_ad_tags t join public.creative_tag_options o on o.id = t.tag_option_id where t.ad_id = 970101),
  'Offer,Podcast', 'the tags are set');
select is(pg_temp.err($$select public.set_creative_ad_tags(970001, 970101, array[999999999999])$$), 'P0002:tag_option_not_found', 'an unknown option is refused');
select is((select count(*)::int from public.creative_ad_tags where ad_id = 970101), 2, 'a refused replace changes nothing');

select is(public.set_creative_ad_tag(970001, 970103, (select id from public.creative_tag_options where name = 'UGC'), true),
  array(select id from public.creative_tag_options where name = 'UGC'), 'a tag is added and the result returned');
select is(cardinality(public.set_creative_ad_tag(970001, 970103, (select id from public.creative_tag_options where name = 'UGC'), true)), 1, 'adding twice is fine');
select is(public.set_creative_ad_tag(970001, 970103, (select id from public.creative_tag_options where name = 'UGC'), false), '{}'::bigint[], 'a tag is removed');
select is(public.set_creative_ad_tag(970001, 970103, (select id from public.creative_tag_options where name = 'UGC'), false), '{}'::bigint[], 'removing twice is fine');
select is(pg_temp.err($$select public.set_creative_ad_tag(970001, 970104, 1, false)$$), 'P0002:ad_not_found', 'another workspace''s ad cannot be toggled');
select is(pg_temp.err($$select public.set_creative_ad_tag(970001, 970103, 999999999999, false)$$), 'P0002:tag_option_not_found', 'an unknown option cannot be toggled');

-- ---------------------------------------------------------------------------
-- 3. The library, read by an editor
-- ---------------------------------------------------------------------------
select is(pg_temp.lib() ->> 'role', 'editor', 'the role is returned');
select is(pg_temp.names(pg_temp.lib()), 'Alpha,Beta,Gamma', 'every ad, by impressions, not by spend');
select is(
  (select array_agg(distinct k order by k) from jsonb_array_elements(pg_temp.lib() -> 'items') i, jsonb_object_keys(i.value) k),
  array['ad_id', 'cells', 'creative_unit_key', 'ctr', 'editors', 'hold_rate', 'impressions', 'name', 'status',
        'tag_option_ids', 'thumbnail_url', 'thumbstop_rate', 'video_id'],
  'an editor row has exactly the safe keys');
select unalike(pg_temp.lib()::text, '%Secret%', 'no campaign, ad set or product name reaches an editor');
select is((pg_temp.lib() #> '{items,0}') - array['cells', 'tag_option_ids', 'editors', 'creative_unit_key', 'thumbnail_url'],
  '{"ad_id":970101,"name":"Alpha","status":"ACTIVE","video_id":"v1","impressions":4000,"thumbstop_rate":20,"hold_rate":25,"ctr":1}'::jsonb,
  'rates are sum / sum inside the period');
select is(jsonb_path_query_array(pg_temp.lib(), '$.items[0].editors[*].display_name'), '["Ann","Eve"]'::jsonb, 'one row lists both editors');
select is((pg_temp.lib() #> '{items,2}') -> 'thumbstop_rate', 'null'::jsonb, 'no delivery gives a null rate');
select is(pg_temp.names(pg_temp.lib('secret')), '', 'an editor''s search cannot probe hidden names');
select is(pg_temp.names(pg_temp.lib('ALPH')), 'Alpha', 'search matches the ad name');
select is(pg_temp.names(pg_temp.lib('eve')), 'Alpha', 'search matches an editor');
select is(pg_temp.names(pg_temp.lib('%')), '', 'search is literal');
select is(pg_temp.names(pg_temp.lib(null, null, 970202)), 'Alpha,Beta', 'editor filter');
select is(pg_temp.names(pg_temp.lib(null, array(select id from public.creative_tag_options where name in ('Offer', 'UGC')))), 'Alpha,Beta', 'options of one group match any');
select is(pg_temp.names(pg_temp.lib(null, array(select id from public.creative_tag_options where name in ('Offer', 'UGC', 'Podcast')))), 'Alpha', 'groups match all');
select is(pg_temp.names(pg_temp.lib(null, array[999999999999])), '', 'an unknown option matches nothing');
select is(pg_temp.names(pg_temp.lib(null, null, null, 1, 1)), 'Beta', 'paging');
select is(pg_temp.lib(null, null, null, 1, 1) -> 'total', '3'::jsonb, 'total ignores paging');
select is(pg_temp.lib(null, null, null, 1, 50) -> 'total', '3'::jsonb, 'total is right past the last page');
select is(pg_temp.err($$select pg_temp.lib(null, null, null, 1001)$$), '22023:invalid_page', 'the page size is capped');
select is(pg_temp.err($$select public.get_creative_library_items(970001, '2026-12-07', '2026-12-01')$$), '22023:invalid_period', 'a reversed period is refused');
select is((select string_agg(name, ',') from public.ads), 'Alpha', 'the ads table shows an editor only their own ads, so the library needs the RPC');
select is((select count(*)::int from public.ad_daily_metrics), 0, 'the metrics table stays closed to editors');

-- ---------------------------------------------------------------------------
-- 4. Owner and Admin
-- ---------------------------------------------------------------------------
select pg_temp.act_as(1);
select is((pg_temp.lib() #> '{items,0}') - array['cells', 'tag_option_ids', 'editors', 'creative_unit_key', 'thumbnail_url', 'ad_id', 'name', 'status', 'video_id', 'impressions', 'thumbstop_rate', 'hold_rate', 'ctr'],
  '{"campaign_name":"Secret Campaign","ad_set_name":"Secret Set","product_name":"Secret Product","spend":200,"revenue":400,"roas":2,"cpa":50,"currency":"USD"}'::jsonb,
  'the owner gets the financial fields, counted once for two editors');
select is((pg_temp.lib() #> '{items,1,cpa}'), 'null'::jsonb, 'no purchases gives a null cpa');
select is(pg_temp.names(pg_temp.lib('secret product')), 'Alpha', 'a manager can search by product');
select pg_temp.act_as(2);
select is(pg_temp.lib() ->> 'role', 'admin', 'an admin reads the library');
select ok(pg_temp.lib() #> '{items,0}' ? 'spend', 'an admin gets spend');
select is(pg_temp.err($$delete from public.creative_library_columns where name = 'Multi'$$), 'ok', 'an admin deletes a column');

-- ---------------------------------------------------------------------------
-- 5. Outsiders and anon
-- ---------------------------------------------------------------------------
select pg_temp.act_as(5);
select is((select count(*)::int from public.creative_library_columns) + (select count(*)::int from public.creative_library_cell_values)
        + (select count(*)::int from public.creative_tag_groups) + (select count(*)::int from public.creative_tag_options)
        + (select count(*)::int from public.creative_ad_tags), 0, 'an outsider reads nothing');
select is(pg_temp.err($$select pg_temp.lib()$$), 'P0002:workspace_not_found', 'an outsider cannot read the library');
select is(pg_temp.err($$select public.create_creative_tag_starter(970001)$$), 'P0002:workspace_not_found', 'an outsider cannot add the starter');
select is(pg_temp.err($$select public.set_creative_ad_tags(970001, 970101, '{}')$$), 'P0002:ad_not_found', 'an outsider cannot set tags');
select is(pg_temp.err($$select public.set_creative_ad_tag(970001, 970101, 1, true)$$), 'P0002:ad_not_found', 'an outsider cannot toggle a tag');
select is(pg_temp.err($$select public.set_creative_library_cell(970001, 970101, 1, null)$$), 'P0002:ad_not_found', 'an outsider cannot clear a cell');
select is(pg_temp.err($$insert into public.creative_library_columns (workspace_id, name, column_type) values (970001, 'x', 'text')$$), '42501:', 'an outsider cannot add a column');
select is(pg_temp.err($$insert into public.creative_tag_groups (workspace_id, name) values (970001, 'x')$$), '42501:', 'an outsider cannot add a group');
select is(pg_temp.err($$insert into public.creative_ad_tags (workspace_id, ad_id, tag_option_id) values (970001, 970103, 1)$$), '42501:', 'an outsider cannot tag');
with d as (delete from public.creative_library_columns returning 1), u as (update public.creative_tag_groups set name = 'z' returning 1)
select is((select count(*)::int from d) + (select count(*)::int from u), 0, 'an outsider changes nothing');
-- Their own workspace, but another workspace's parents.
insert into public.creative_tag_groups (workspace_id, name) values (970002, 'Mine');
insert into public.creative_library_columns (workspace_id, name, column_type) values (970002, 'Mine', 'text');

set local role anon;
select alike(pg_temp.err($$select 1 from public.creative_tag_groups$$), '42501:%', 'anon cannot read');
reset role;

-- ---------------------------------------------------------------------------
-- 6. Same-workspace integrity, for every writer (postgres here)
-- ---------------------------------------------------------------------------
select is(pg_temp.err($$insert into public.creative_library_cell_values (workspace_id, ad_id, column_id, value)
  select 970002, 970101, id, '"x"' from public.creative_library_columns where workspace_id = 970002$$), '23503:', 'a cell needs an ad of its workspace');
select is(pg_temp.err($$insert into public.creative_library_cell_values (workspace_id, ad_id, column_id, value)
  select 970001, 970103, id, '"x"' from public.creative_library_columns where workspace_id = 970002$$), '23503:', 'a cell needs a column of its workspace');
select is(pg_temp.err($$insert into public.creative_tag_options (workspace_id, group_id, name)
  select 970001, id, 'x' from public.creative_tag_groups where workspace_id = 970002$$), '23503:', 'an option needs a group of its workspace');
select is(pg_temp.err($$insert into public.creative_ad_tags (workspace_id, ad_id, tag_option_id)
  select 970001, 970104, id from public.creative_tag_options where name = 'UGC'$$), '23503:', 'a tag needs an ad of its workspace');
select is(pg_temp.err($$insert into public.creative_ad_tags (workspace_id, ad_id, tag_option_id)
  select 970002, 970104, id from public.creative_tag_options where name = 'UGC'$$), '23503:', 'a tag needs an option of its workspace');
select is(pg_temp.err($$update public.creative_library_columns set column_type = 'text' where name = 'Score'$$), '23514:column_type_immutable', 'a column keeps its type');

delete from public.creative_tag_groups where name = 'Look';
select is((select string_agg(o.name, ',') from public.creative_ad_tags t join public.creative_tag_options o on o.id = t.tag_option_id where t.workspace_id = 970001),
  'Podcast', 'deleting a group removes its options and their tags');
delete from public.ads where id = 970101;
select is((select count(*)::int from public.creative_ad_tags where workspace_id = 970001)
        + (select count(*)::int from public.creative_library_cell_values where workspace_id = 970001), 0, 'deleting an ad removes its cells and tags');

select * from finish();
rollback;
