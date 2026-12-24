-- pgTAP: migration 20261221102850_optional_product_ai_adset_links.
--   - editor_ad_links.product_id is optional (owner insert, ad_editor_assignments);
--   - analytics: a NULL-product ad uses the workspace ROAS target; a mix of
--     one product and "no product" on one ad also uses the workspace target
--     and lists only the real product; owner scoreboard, editor detail,
--     leaderboard and get_my_editor_performance all include NULL-product ads
--     and the editor payloads stay free of financial keys;
--   - editor_ad_links.source: defaults to manual, only the server writes
--     auto_ai (ad_set scope, no product), never changes, recorded in events;
--   - ad_set_classifications: Owner/Admin read their workspace only, editors
--     and outsiders read nothing, no client writes, anon refused, workspace-
--     scoped suggested editor, ON DELETE SET NULL, value checks.
-- Run with `npx supabase test db` (Docker).
begin;
create extension if not exists pgtap with schema extensions;
select plan(51);

-- ---------------------------------------------------------------------------
-- Fixtures (period 2026-11-01 .. 2026-11-07)
--   W1 950001: owner O, admin M, editor user Eve. W2 950002: owner X.
--   Products: P1 target_roas 4.0 (workspace target 2.5).
--   S1 holds A1 (vid n1): ad-set link Eve full, NO product.
--   S2 holds A2 (vid n2): ad links Eve hook -> P1 and Eve body -> NO product.
--   S3 holds A3: no link (for auto_ai inserts).
--   Each ad: spend 100, purchase value 300 -> 300 / (100 x 2.5) = 120 %;
--   with P1's 4.0 it would be 75 %.
-- ---------------------------------------------------------------------------
insert into public.workspaces (id, name) overriding system value values (950001, 'W1'), (950002, 'W2');
insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-000000950001', 'np-owner@example.test'),
  ('00000000-0000-4000-8000-000000950002', 'np-admin@example.test'),
  ('00000000-0000-4000-8000-000000950003', 'np-eve@example.test'),
  ('00000000-0000-4000-8000-000000950004', 'np-outsider@example.test');
insert into public.workspace_members (workspace_id, user_id, role) values
  (950001, '00000000-0000-4000-8000-000000950001', 'owner'),
  (950001, '00000000-0000-4000-8000-000000950002', 'admin'),
  (950001, '00000000-0000-4000-8000-000000950003', 'editor'),
  (950002, '00000000-0000-4000-8000-000000950004', 'owner');

insert into public.meta_connections (id, workspace_id, ad_account_id, currency) overriding system value values
  (950001, 950001, 'act_950001', 'USD'), (950002, 950002, 'act_950002', 'USD');
insert into public.campaigns (id, workspace_id, connection_id, meta_campaign_id, name) overriding system value values
  (950001, 950001, 950001, '950001', 'C1'), (950002, 950002, 950002, '950002', 'C2');
insert into public.ad_sets (id, workspace_id, campaign_id, meta_adset_id, name) overriding system value values
  (950011, 950001, 950001, '950011', 'S1 Eve'),
  (950012, 950001, 950001, '950012', 'S2'),
  (950013, 950001, 950001, '950013', 'S3'),
  (950021, 950002, 950002, '950021', 'W2 set');
insert into public.ads (id, workspace_id, campaign_id, ad_set_id, meta_ad_id, name, video_id, video_length_sec)
  overriding system value values
  (950101, 950001, 950001, 950011, '950101', 'A1', 'n1', 30),
  (950102, 950001, 950001, 950012, '950102', 'A2', 'n2', 30),
  (950103, 950001, 950001, 950013, '950103', 'A3', 'n3', 30);
insert into public.editors (id, workspace_id, user_id, display_name) overriding system value values
  (950201, 950001, '00000000-0000-4000-8000-000000950003', 'Eve'),
  (950202, 950001, null, 'Zed'),
  (950203, 950002, null, 'Other');
insert into public.products (id, workspace_id, name, target_roas) overriding system value values
  (950301, 950001, 'P1', 4.0);
insert into public.editor_ad_links (workspace_id, editor_id, product_id, role, scope, ad_set_id, ad_id) values
  (950001, 950201, 950301, 'hook', 'ad', null, 950102),
  (950001, 950201, null,   'body', 'ad', null, 950102);
insert into public.ad_daily_metrics
  (workspace_id, ad_id, date, spend, impressions, video_3s_views, thruplays, purchases, purchase_value,
   outbound_clicks, inline_link_clicks, landing_page_views, add_to_cart)
values
  (950001, 950101, '2026-11-03', 100, 5000, 1500, 500, 3, 300, 50, 50, 0, 0),
  (950001, 950102, '2026-11-04', 100, 5000, 1500, 500, 3, 300, 50, 50, 0, 0);

create function pg_temp.editor_row(doc jsonb, editor bigint)
returns jsonb language sql as $$
  select e from jsonb_array_elements(doc -> 'editors') e where (e ->> 'editor_id')::bigint = editor
$$;
create function pg_temp.unit_row(doc jsonb, unit_key text)
returns jsonb language sql as $$
  select u from jsonb_array_elements(doc -> 'units') u where u ->> 'creative_unit_key' = unit_key
$$;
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
  return v_state || ':' || v_hint;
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
grant execute on function pg_temp.error_hint(text) to authenticated, anon;

-- ---------------------------------------------------------------------------
-- 1. Schema
-- ---------------------------------------------------------------------------
select col_is_null('public', 'editor_ad_links', 'product_id', 'editor_ad_links.product_id is nullable');
select col_not_null('public', 'editor_ad_links', 'source', 'editor_ad_links.source is NOT NULL');
select col_default_is('public', 'editor_ad_links', 'source', 'manual', 'source defaults to manual');
select enum_has_labels('public', 'ad_link_source', array['manual', 'auto_ai'], 'ad_link_source has manual and auto_ai');
select ok((select relrowsecurity from pg_class where oid = 'public.ad_set_classifications'::regclass),
  'ad_set_classifications has RLS enabled');

-- ---------------------------------------------------------------------------
-- 2. A NULL-product link from the owner (authenticated)
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950001","role":"authenticated"}', true);
set local role authenticated;
select lives_ok(
  $$insert into public.editor_ad_links (workspace_id, editor_id, role, scope, ad_set_id)
    values (950001, 950201, 'full', 'ad_set', 950011)$$,
  'an owner links an ad set to an editor without a product');
select is((select source::text from public.editor_ad_links where ad_set_id = 950011), 'manual',
  'an owner''s link is manual');
select is(
  (select product_id from public.ad_editor_assignments where ad_id = 950101 and role = 'full'), null::bigint,
  'ad_editor_assignments resolves the NULL-product link to A1 with product_id NULL');
select is((select editor_id from public.ad_editor_assignments where ad_id = 950101 and role = 'full'), 950201::bigint,
  'and to Eve');
select is(
  pg_temp.error_hint($$insert into public.editor_ad_links (workspace_id, editor_id, role, scope, ad_set_id, source)
    values (950001, 950201, 'hook', 'ad_set', 950013, 'auto_ai')$$),
  '42501:auto_link_server_only', 'an owner cannot create an auto_ai link');
select is(
  pg_temp.error_hint($$update public.editor_ad_links set source = 'auto_ai' where ad_set_id = 950011$$),
  '23514:', 'an owner cannot change a link''s source');

-- Analytics as the owner.
create temp table sb on commit drop as
  select public.get_owner_scoreboard(950001, '2026-11-01', '2026-11-07') as doc;
create temp table detail on commit drop as
  select public.get_owner_editor_detail(950001, 950201, '2026-11-01', '2026-11-07') as doc;
create temp table detail_p1 on commit drop as
  select public.get_owner_editor_detail(950001, 950201, '2026-11-01', '2026-11-07', 950301) as doc;
reset role;

select is((pg_temp.editor_row(doc, 950201) ->> 'editor_roas')::numeric, 3.0000,
  'the scoreboard counts the NULL-product ad: Eve ROAS = 600 / 200') from sb;
select is((pg_temp.editor_row(doc, 950201) ->> 'total_units')::int, 2, 'Eve has both units') from sb;
select is(jsonb_array_length(doc -> 'units'), 2, 'the detail lists the NULL-product unit') from detail;
select is((pg_temp.unit_row(doc, 'v:n1') ->> 'target_achievement_pct')::numeric, 120.00,
  'no product: the workspace target 2.5 applies (300 / 250)') from detail;
select is(pg_temp.unit_row(doc, 'v:n1') -> 'products', 'null'::jsonb,
  'no product: the unit lists no products') from detail;
select is((pg_temp.unit_row(doc, 'v:n2') ->> 'target_achievement_pct')::numeric, 120.00,
  'P1 + no product on one ad: the workspace target applies, not P1''s 4.0') from detail;
select is(jsonb_path_query_array(pg_temp.unit_row(doc, 'v:n2') -> 'products', '$[*].product_id'),
  '[950301]'::jsonb, 'P1 + no product: only P1 is listed, never a null product') from detail;
select is(pg_temp.unit_row(doc, 'v:n2') -> 'roles', '["hook", "body"]'::jsonb, 'both roles are listed') from detail;
select is(jsonb_array_length(doc -> 'units'), 1, 'filtered to P1, only the P1 unit') from detail_p1;
select is((pg_temp.unit_row(doc, 'v:n2') ->> 'target_achievement_pct')::numeric, 75.00,
  'filtered to P1, the P1 role uses P1''s 4.0 (300 / 400)') from detail_p1;

-- Leaderboard and the editor's own performance (as Eve).
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950003","role":"authenticated"}', true);
set local role authenticated;
create temp table lb on commit drop as
  select public.get_workspace_leaderboard(950001, '2026-11-01', '2026-11-07') as doc;
create temp table mine on commit drop as
  select public.get_my_editor_performance(950001, '2026-11-01', '2026-11-07') as doc;
select is((select count(*)::int from public.editor_ad_links where editor_id = 950201), 3,
  'Eve reads her own active links, the NULL-product one included');
select is(
  pg_temp.error_hint($$insert into public.editor_ad_links (workspace_id, editor_id, role, scope, ad_set_id, source)
    values (950001, 950201, 'cta', 'ad_set', 950013, 'auto_ai')$$),
  '42501:auto_link_server_only', 'an editor cannot create an auto_ai link');
reset role;
select set_config('request.jwt.claims', '', true);

select is((select pg_temp.editor_row(doc, 950201) -> 'creative_score' from lb),
  (select pg_temp.editor_row(doc, 950201) -> 'creative_score' from sb),
  'the leaderboard scores the NULL-product ads like the owner scoreboard');
select ok((select pg_temp.editor_row(doc, 950201) -> 'creative_score' <> 'null'::jsonb from lb),
  'Eve has a Creative score on the leaderboard');
select is((select doc -> 'creative_score' from mine),
  (select pg_temp.editor_row(doc, 950201) -> 'creative_score' from sb),
  'get_my_editor_performance scores the NULL-product ads too');
select is((select jsonb_array_length(doc -> 'videos') from mine), 2, 'Eve sees both of her videos');
select is(
  (select count(*)::int from mine, pg_temp.json_keys(mine.doc) k
   where k ~ '(spend|purchase|roas|cpa|cpc|cpm|target_achievement|actions|action_values|revenue|product)'),
  0, 'get_my_editor_performance has no financial or product key');
select is(
  (select count(*)::int from lb, pg_temp.json_keys(lb.doc) k
   where k ~ '(spend|purchase|roas|cpa|cpc|cpm|target_achievement|actions|action_values|revenue)'),
  0, 'the leaderboard has no financial key');

-- ---------------------------------------------------------------------------
-- 3. source: only the server writes auto_ai, and it never changes
-- ---------------------------------------------------------------------------
select lives_ok(
  $$insert into public.editor_ad_links (workspace_id, editor_id, role, scope, ad_set_id, source)
    values (950001, 950202, 'full', 'ad_set', 950013, 'auto_ai')$$,
  'the server (no user role) creates an auto_ai ad-set link without a product');
select is(
  (select e.snapshot ->> 'source' from public.editor_ad_link_events e
   join public.editor_ad_links l on l.id = e.link_id
   where l.ad_set_id = 950013 and e.action = 'linked'),
  'auto_ai', 'the linked event records the source');
select is(
  (select e.actor from public.editor_ad_link_events e
   join public.editor_ad_links l on l.id = e.link_id
   where l.ad_set_id = 950013 and e.action = 'linked'),
  null::uuid, 'the server link has no actor');
select throws_ok(
  $$insert into public.editor_ad_links (workspace_id, editor_id, role, scope, ad_id, source)
    values (950001, 950202, 'full', 'ad', 950103, 'auto_ai')$$,
  '23514', null, 'auto_ai only on the ad_set scope');
select throws_ok(
  $$insert into public.editor_ad_links (workspace_id, editor_id, product_id, role, scope, ad_set_id, source)
    values (950001, 950202, 950301, 'hook', 'ad_set', 950013, 'auto_ai')$$,
  '23514', null, 'auto_ai links carry no product');
select throws_ok(
  $$update public.editor_ad_links set source = 'manual' where ad_set_id = 950013$$,
  '23514', null, 'even the server cannot change a link''s source');
select lives_ok(
  $$update public.editor_ad_links set unlinked_at = now() where ad_set_id = 950013 and unlinked_at is null$$,
  'an auto_ai link can be unlinked');
select is((select source::text from public.editor_ad_links where ad_set_id = 950013), 'auto_ai',
  'the unlinked row keeps its source');

-- ---------------------------------------------------------------------------
-- 4. ad_set_classifications
-- ---------------------------------------------------------------------------
insert into public.ad_set_classifications
  (workspace_id, ad_set_id, ad_set_name, roster_hash, status, suggested_editor_id, noul_score, choice_probability, model)
values
  (950001, 950011, 'S1 Eve', repeat('a', 64), 'review', 950202, 0.6500, 0.9000, 'jev-1.16.0'),
  (950002, 950021, 'W2 set', repeat('b', 64), 'unmatched', null, 0.1000, null, 'jev-1.16.0');

select throws_ok(
  $$insert into public.ad_set_classifications (workspace_id, ad_set_id, ad_set_name, roster_hash, status, suggested_editor_id, model)
    values (950001, 950012, 'S2', repeat('c', 64), 'review', 950203, 'jev-1.16.0')$$,
  '23503', null, 'the suggested editor must belong to the same workspace');
select throws_ok(
  $$insert into public.ad_set_classifications (workspace_id, ad_set_id, ad_set_name, roster_hash, status, model)
    values (950001, 950012, 'S2', repeat('c', 64), 'maybe', 'jev-1.16.0')$$,
  '23514', null, 'status is one of matched / review / unmatched / error');
select throws_ok(
  $$insert into public.ad_set_classifications (workspace_id, ad_set_id, ad_set_name, roster_hash, status, noul_score, model)
    values (950001, 950012, 'S2', repeat('c', 64), 'unmatched', 1.5, 'jev-1.16.0')$$,
  '23514', null, 'scores are between 0 and 1');
select throws_ok(
  $$insert into public.ad_set_classifications (workspace_id, ad_set_id, ad_set_name, roster_hash, status, model)
    values (950001, 950011, 'S1 Eve', repeat('c', 64), 'unmatched', 'jev-1.16.0')$$,
  '23505', null, 'one row per (workspace, ad set)');

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950001","role":"authenticated"}', true);
set local role authenticated;
select is((select array_agg(ad_set_id) from public.ad_set_classifications), array[950011::bigint],
  'the owner reads only their workspace''s classifications');
select is(
  split_part(pg_temp.error_hint($$insert into public.ad_set_classifications (workspace_id, ad_set_id, ad_set_name, roster_hash, status, model)
    values (950001, 950012, 'S2', repeat('c', 64), 'unmatched', 'jev-1.16.0')$$), ':', 1),
  '42501', 'the owner cannot insert a classification');
select is(split_part(pg_temp.error_hint($$update public.ad_set_classifications set status = 'matched'$$), ':', 1),
  '42501', 'the owner cannot update a classification');
select is(split_part(pg_temp.error_hint($$delete from public.ad_set_classifications$$), ':', 1),
  '42501', 'the owner cannot delete a classification');
reset role;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950002","role":"authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.ad_set_classifications), 1, 'an admin reads their workspace''s row');
reset role;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950003","role":"authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.ad_set_classifications), 0, 'an editor reads no classification');
reset role;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950004","role":"authenticated"}', true);
set local role authenticated;
select is((select array_agg(ad_set_id) from public.ad_set_classifications), array[950021::bigint],
  'an outsider reads only their own workspace''s rows');
reset role;

select set_config('request.jwt.claims', '{"role":"anon"}', true);
set local role anon;
select is(split_part(pg_temp.error_hint($$select count(*) from public.ad_set_classifications$$), ':', 1), '42501',
  'anon cannot read classifications');
reset role;
select set_config('request.jwt.claims', '', true);

delete from public.editors where id = 950202;
select is((select suggested_editor_id from public.ad_set_classifications where ad_set_id = 950011), null::bigint,
  'deleting the suggested editor clears the suggestion and keeps the row');
select is((select workspace_id from public.ad_set_classifications where ad_set_id = 950011), 950001::bigint,
  'ON DELETE SET NULL leaves workspace_id intact');

select * from finish();
rollback;
