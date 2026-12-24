-- pgTAP: migration 20261218163425_scoreboard_analytics_rpcs.
--   - weighted math (sum numerators and denominators; never average rates);
--   - zero denominators give NULL;
--   - creative units deduplicated by video_id;
--   - an ad counts once per editor (two roles) and once in team totals
--     (two editors);
--   - per-product target overrides;
--   - Operations NULL (no completed brief) -> Overall falls back to Creative, quadrant NULL;
--   - an ad whose roles carry different products falls back to the workspace
--     targets, is counted once, and lists every product;
--   - diagnostic tags (owner: winner_iterate only for a qualified winner,
--     testing_low_spend under the spend gate; editor: craft-only tags),
--     <15s short video flag, tiers and ranks (detail rank = scoreboard rank);
--   - the Editor Privacy Gate: an editor JWT gets 42501 on the owner RPCs,
--     0 rows of ad_daily_metrics, and only allow-listed non-financial keys
--     from get_my_editor_performance;
--   - spend / purchase mutation regression: no non-financial field of the
--     editor payload moves when only money changes;
--   - the currency guard: Owner RPCs need one known currency, else 22023
--     mixed_currencies / unknown_currency; the editor RPC never raises and,
--     whether money is 0 or not, returns the same document with NULL Win
--     Rate / Creative / Overall when its ads don't share one known currency.
-- Run with `npx supabase test db` (Docker).
begin;
create extension if not exists pgtap with schema extensions;
select plan(121);

-- ---------------------------------------------------------------------------
-- Fixtures
--   W1 920001: owner O, editor users E1 (-> editor Ava) and E2 (-> editor Ben),
--              a member Cal-less owner; editor Cal has no login and no links.
--   W2 920002: owner X (outsider to W1).
--   Products: P1 (workspace targets), P2 (target_roas override 4.0).
--   Ads (campaign 920001):
--     A1 set 920011 video vid1 30s  -- Ava hook (ad, P2; overrides the ad set link) + body (ad, P1),
--                                      Ben cta (ad): Ava's roles mix P1 and P2 -> workspace targets
--     A2 set 920012 video vid1 30s  -- Ava hook (ad)        => unit v:vid1 with A1
--     A3 set 920011 no video        -- Ava hook (via ad set), 0 impressions
--     A4 set 920011 video vid4 10s  -- Ava hook (via ad set), short video
--     A5 set 920012 video vid5 20s  -- Ben hook (ad), product P2
-- ---------------------------------------------------------------------------
insert into public.workspaces (id, name) overriding system value values (920001, 'W1'), (920002, 'W2');
insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-000000920001', 'owner@example.test'),
  ('00000000-0000-4000-8000-000000920002', 'ava@example.test'),
  ('00000000-0000-4000-8000-000000920003', 'ben@example.test'),
  ('00000000-0000-4000-8000-000000920004', 'outsider@example.test');
insert into public.workspace_members (workspace_id, user_id, role) values
  (920001, '00000000-0000-4000-8000-000000920001', 'owner'),
  (920001, '00000000-0000-4000-8000-000000920002', 'editor'),
  (920001, '00000000-0000-4000-8000-000000920003', 'editor'),
  (920002, '00000000-0000-4000-8000-000000920004', 'owner');
-- Tiers need 2 qualified units here (default 5).
update public.workspace_settings set min_qualified_videos_for_tier = 2 where workspace_id = 920001;

insert into public.meta_connections (id, workspace_id, ad_account_id, currency) overriding system value
  values (920001, 920001, 'act_920001', 'USD');
insert into public.campaigns (id, workspace_id, connection_id, meta_campaign_id, name) overriding system value
  values (920001, 920001, 920001, '920001', 'Campaign');
insert into public.ad_sets (id, workspace_id, campaign_id, meta_adset_id, name) overriding system value
  values (920011, 920001, 920001, '920011', 'Set 1'), (920012, 920001, 920001, '920012', 'Set 2');
insert into public.ads (id, workspace_id, campaign_id, ad_set_id, meta_ad_id, name, video_id, video_length_sec, thumbnail_url)
  overriding system value values
  (920101, 920001, 920001, 920011, '920101', 'A1', 'vid1', 30, 'https://cdn.example.test/a1.jpg'),
  (920102, 920001, 920001, 920012, '920102', 'A2', 'vid1', 30, 'https://cdn.example.test/a2.jpg'),
  (920103, 920001, 920001, 920011, '920103', 'A3', null, null, null),
  (920104, 920001, 920001, 920011, '920104', 'A4', 'vid4', 10, null),
  (920105, 920001, 920001, 920012, '920105', 'A5', 'vid5', 20, null);
insert into public.editors (id, workspace_id, user_id, display_name) overriding system value values
  (920201, 920001, '00000000-0000-4000-8000-000000920002', 'Ava'),
  (920202, 920001, '00000000-0000-4000-8000-000000920003', 'Ben'),
  (920203, 920001, null, 'Cal'),
  (920204, 920002, null, 'Other workspace');
insert into public.products (id, workspace_id, name, target_roas) overriding system value values
  (920301, 920001, 'P1', null),
  (920302, 920001, 'P2', 4.0);
insert into public.editor_ad_links (workspace_id, editor_id, product_id, role, scope, ad_set_id, ad_id) values
  (920001, 920201, 920301, 'hook', 'ad_set', 920011, null),
  (920001, 920201, 920301, 'body', 'ad', null, 920101),
  (920001, 920201, 920302, 'hook', 'ad', null, 920101),
  (920001, 920201, 920301, 'hook', 'ad', null, 920102),
  (920001, 920202, 920301, 'cta', 'ad', null, 920101),
  (920001, 920202, 920302, 'hook', 'ad', null, 920105);

insert into public.ad_daily_metrics
  (workspace_id, ad_id, date, spend, impressions, video_3s_views, thruplays, purchases, purchase_value,
   outbound_clicks, inline_link_clicks, landing_page_views, add_to_cart, video_plays, watch_time_sec_total,
   video_p25_views)
values
  -- A1: two days in range + one day outside it (must be ignored)
  (920001, 920101, '2026-11-01', 100, 10000, 4000, 1000, 3, 300, 100, 120, 80, 20, 4000, 40000, 3000),
  (920001, 920101, '2026-11-02', 100, 10000, 2000,  500, 3, 300, 100, 120, 20, 10, 2000,  8000, 1000),
  (920001, 920101, '2026-10-15', 999, 99999, 9999, 9999, 9, 999,   9,   9,  9,  9,    0,     0,    0),
  (920001, 920102, '2026-11-03',  50,  2000,  200,  100, 1, 100,  10,  10,  0,  0,    0,     0,    0),
  (920001, 920103, '2026-11-03',  50,     0,    0,    0, 0,   0,   0,   0,  0,  0,    0,     0,    0),
  -- A4: no outbound clicks reported -> falls back to inline link clicks
  (920001, 920104, '2026-11-04', 200,  5000, 2000,  300, 2, 300,   0,  60,  0,  0,    0,     0,    0),
  (920001, 920105, '2026-11-05', 100,  4000, 1600,  600, 1, 300,  40,  40,  0,  0,    0,     0,    0);

-- Helpers (run as postgres).
create function pg_temp.editor_row(doc jsonb, editor bigint)
returns jsonb language sql as $$
  select e from jsonb_array_elements(doc -> 'editors') e where (e ->> 'editor_id')::bigint = editor
$$;
create function pg_temp.unit_row(doc jsonb, unit_key text)
returns jsonb language sql as $$
  select u from jsonb_array_elements(doc -> 'units') u where u ->> 'creative_unit_key' = unit_key
$$;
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
  return v_state || ':' || v_hint;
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

-- ---------------------------------------------------------------------------
-- Owner calls (results kept in temp tables)
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000920001","role":"authenticated"}', true);
set local role authenticated;
create temp table sb on commit drop as
  select public.get_owner_scoreboard(920001, '2026-11-01', '2026-11-30') as doc;
create temp table sb_cta on commit drop as
  select public.get_owner_scoreboard(920001, '2026-11-01', '2026-11-30', null, 'cta') as doc;
create temp table sb_p2 on commit drop as
  select public.get_owner_scoreboard(920001, '2026-11-01', '2026-11-30', 920302) as doc;
create temp table detail on commit drop as
  select public.get_owner_editor_detail(920001, 920201, '2026-11-01', '2026-11-30') as doc;
create temp table detail_p2 on commit drop as
  select public.get_owner_editor_detail(920001, 920201, '2026-11-01', '2026-11-30', 920302) as doc;
create temp table detail_ben on commit drop as
  select public.get_owner_editor_detail(920001, 920202, '2026-11-01', '2026-11-30') as doc;
create temp table sb_now on commit drop as
  select public.get_owner_scoreboard(920001, current_date - 3, current_date) as doc;
select throws_ok(
  $$select public.get_owner_scoreboard(920001, '2026-11-30', '2026-11-01')$$,
  '22023', null, 'date_from after date_to is refused');
select throws_ok(
  $$select public.get_owner_scoreboard(920001, '2025-01-01', '2026-11-30')$$,
  '22023', null, 'a period over 366 days is refused');
select throws_ok(
  $$select public.get_owner_editor_detail(920001, 920204, '2026-11-01', '2026-11-30')$$,
  'P0002', null, 'an editor of another workspace is not found');
select throws_ok(
  $$select public.get_my_editor_performance(920001, '2026-11-01', '2026-11-30')$$,
  '42501', null, 'an owner with no editor profile gets 42501 from the editor RPC');
reset role;

-- ---------------------------------------------------------------------------
-- 1. Ava: dedup (A1 holds hook + body), weighted rates, zero-safe ratios
--    Ava's ads: A1 (2 days), A2, A3, A4. Spend 200 + 50 + 50 + 200 = 500.
-- ---------------------------------------------------------------------------
select is((pg_temp.editor_row(doc, 920201) ->> 'spend')::numeric, 500::numeric,
  'Ava spend counts A1 once although she holds two roles on it (and ignores out-of-range days)')
from sb;
select is((pg_temp.editor_row(doc, 920201) ->> 'ads_count')::int, 4, 'Ava has 4 distinct ads') from sb;
select is((pg_temp.editor_row(doc, 920201) ->> 'purchase_value')::numeric, 1000::numeric, 'Ava purchase value') from sb;
select is((pg_temp.editor_row(doc, 920201) ->> 'editor_roas')::numeric, 2.0000, 'Ava ROAS = SUM(value) / SUM(spend)') from sb;
select is((pg_temp.editor_row(doc, 920201) ->> 'cpa')::numeric, 55.5556, 'Ava CPA = SUM(spend) / SUM(purchases)') from sb;
-- Hook: 8200 / 27000 = 30.3704 %. The naive average of per-ad rates (30, 10, 40) would be 26.67.
select is((pg_temp.editor_row(doc, 920201) ->> 'hook_rate_pct')::numeric, 30.3704,
  'Ava hook rate is weighted, not an average of ad rates') from sb;
select is((pg_temp.editor_row(doc, 920201) ->> 'hold_rate_pct')::numeric, 23.1707, 'Ava hold rate = 1900 / 8200') from sb;
select is((pg_temp.editor_row(doc, 920201) ->> 'outbound_ctr_pct')::numeric, 1.0000,
  'Ava outbound CTR = 270 / 27000, A4 falling back to inline link clicks') from sb;
select is((pg_temp.editor_row(doc, 920201) ->> 'lp_atc_rate_pct')::numeric, 30.0000, 'Ava LP ATC = 30 / 100') from sb;
select is((pg_temp.editor_row(doc, 920201) ->> 'outbound_cpc')::numeric, 1.8519, 'Ava outbound CPC = 500 / 270') from sb;
select is((pg_temp.editor_row(doc, 920201) ->> 'cpm')::numeric, 18.5185, 'Ava CPM = 500 / 27000 x 1000') from sb;
-- A1's roles carry P1 (body) and P2 (hook): workspace target 2.5, not P2's 4.0
-- (picking P2 by role order would give 1000 / (200 x 4 + 300 x 2.5) = 64.52).
select is((pg_temp.editor_row(doc, 920201) ->> 'target_achievement_pct')::numeric, 80.00,
  'Ava target achievement = 1000 / (500 x 2.5): a mixed-product ad uses the workspace target') from sb;

-- Win Rate: units v:vid1 (A1+A2, 250 spend, ROAS 2.8 -> win), a:920103 (50 spend, not qualified),
-- v:vid4 (200 spend, ROAS 1.5 -> qualified, no win).
select is((pg_temp.editor_row(doc, 920201) ->> 'total_units')::int, 3, 'A1 and A2 share vid1: 3 units, not 4') from sb;
select is((pg_temp.editor_row(doc, 920201) ->> 'qualified_units')::int, 2, 'the 50-spend unit is not qualified') from sb;
select is((pg_temp.editor_row(doc, 920201) ->> 'winning_units')::int, 1, 'the vid1 win counts once') from sb;
select is((pg_temp.editor_row(doc, 920201) ->> 'win_rate_pct')::numeric, 50.00, 'Ava win rate = 1 / 2') from sb;
select is((pg_temp.editor_row(doc, 920201) ->> 'winning_spend')::numeric, 250::numeric, 'winning spend = the vid1 unit') from sb;

-- Creative = .35 x 80 + .25 x 100 + .15 x 100 + .15 x 92.6829 + .10 x 100 = 91.90
select is((pg_temp.editor_row(doc, 920201) ->> 'creative_score')::numeric, 91.90, 'Ava creative score') from sb;
-- The keys of editorRollupSchema (src/lib/analytics/payloads.ts), which is
-- strict: one more, such as the internal craft_score, answers 500.
create temp table rollup_keys on commit drop as
  select unnest(array[
    'editor_id', 'display_name', 'level', 'avatar_url', 'is_active', 'ads_count', 'spend', 'impressions',
    'purchases', 'purchase_value', 'editor_roas', 'target_achievement_pct', 'cpa', 'hook_rate_pct', 'hold_rate_pct',
    'outbound_ctr_pct', 'lp_atc_rate_pct', 'outbound_cpc', 'cpm', 'total_units', 'qualified_units', 'winning_units',
    'win_rate_pct', 'winning_spend', 'is_low_data', 'low_data', 'operations', 'approved_videos', 'creative_score',
    'operations_score', 'volume_score', 'overall_score', 'matrix_quadrant', 'tier', 'rank']) as key;
select set_eq($$select distinct jsonb_object_keys(e) from sb, jsonb_array_elements(doc -> 'editors') e$$,
  $$select key from rollup_keys$$, 'a scoreboard editor has exactly the allow-listed keys');
select set_eq($$select jsonb_object_keys(doc -> 'editor') from detail$$,
  $$select key from rollup_keys$$, 'and so has the editor of the detail');
select is((select count(*)::int from (select doc from sb union all select doc from detail) d, pg_temp.json_keys(d.doc) k where k = 'craft_score'),
  0, 'craft_score is at no depth of either');
select ok(pg_temp.editor_row(doc, 920201) -> 'operations_score' = 'null'::jsonb, 'operations score is NULL with no completed brief') from sb;
select is((pg_temp.editor_row(doc, 920201) ->> 'overall_score')::numeric, 91.90, 'overall falls back to creative') from sb;
select ok(pg_temp.editor_row(doc, 920201) -> 'matrix_quadrant' = 'null'::jsonb, 'no quadrant without an operations score') from sb;
-- 91.90 >= 80 but ROAS 2.0 < 2.5; >= 65 and ROAS >= breakeven 1.5 -> strong.
select is(pg_temp.editor_row(doc, 920201) ->> 'tier', 'strong', 'Ava is strong, not excellent (ROAS under target)') from sb;

-- ---------------------------------------------------------------------------
-- 2. Ben: shares A1 with Ava; A5 uses P2's target_roas 4.0
-- ---------------------------------------------------------------------------
select is((pg_temp.editor_row(doc, 920202) ->> 'spend')::numeric, 300::numeric, 'Ben spend = A1 200 + A5 100') from sb;
select is((pg_temp.editor_row(doc, 920202) ->> 'winning_units')::int, 1,
  'A5 (ROAS 3.0) is not a win under its product target 4.0') from sb;
select is((pg_temp.editor_row(doc, 920202) ->> 'target_achievement_pct')::numeric, 100.00,
  'Ben target achievement = 900 / (200 x 2.5 + 100 x 4.0)') from sb;
select is((pg_temp.editor_row(doc, 920202) ->> 'creative_score')::numeric, 100.00, 'Ben creative score') from sb;
select is(pg_temp.editor_row(doc, 920202) ->> 'tier', 'excellent', 'Ben is excellent') from sb;
select is((pg_temp.editor_row(doc, 920202) ->> 'rank')::int, 1, 'Ben ranks first') from sb;
select is((pg_temp.editor_row(doc, 920201) ->> 'rank')::int, 2, 'Ava ranks second') from sb;
select is((pg_temp.editor_row(doc, 920202) ->> 'win_rate_pct')::numeric, 50.00, 'Ben win rate = 1 / 2') from sb;
select is((pg_temp.editor_row(doc, 920202) ->> 'win_rate_pct')::numeric, 0.00,
  'filtered to P2, Ben has one qualified unit and no win') from sb_p2;

-- ---------------------------------------------------------------------------
-- 3. Cal: no links -> zeros, NULL ratios, insufficient data, unranked
-- ---------------------------------------------------------------------------
select ok(pg_temp.editor_row(doc, 920203) -> 'editor_roas' = 'null'::jsonb, 'zero spend gives a NULL ROAS, never 0') from sb;
select ok(pg_temp.editor_row(doc, 920203) -> 'hook_rate_pct' = 'null'::jsonb, 'zero impressions give a NULL hook rate') from sb;
select ok(pg_temp.editor_row(doc, 920203) -> 'creative_score' = 'null'::jsonb, 'no data gives no creative score') from sb;
select is(pg_temp.editor_row(doc, 920203) ->> 'tier', 'insufficient_data', 'Cal has insufficient data') from sb;
select ok(pg_temp.editor_row(doc, 920203) -> 'rank' = 'null'::jsonb, 'low-data editors are not ranked') from sb;
select ok((pg_temp.editor_row(doc, 920203) -> 'low_data' ->> 'tier')::boolean, 'Cal is flagged low data') from sb;

-- ---------------------------------------------------------------------------
-- 4. Team totals: distinct ads (A1 is shared by Ava and Ben)
-- ---------------------------------------------------------------------------
select is((doc -> 'team_totals' ->> 'spend')::numeric, 600::numeric,
  'team spend sums distinct ads (600), not editor rows (800)') from sb;
select is((doc -> 'team_totals' ->> 'ads_count')::int, 5, 'team has 5 distinct ads') from sb;
select is((doc -> 'team_totals' ->> 'editors_count')::int, 2, 'two editors delivered') from sb;
select is((doc -> 'team_totals' ->> 'roas')::numeric, 2.1667, 'team ROAS = 1300 / 600') from sb;
select is((doc -> 'team_totals' ->> 'spend')::numeric, 200::numeric, 'role filter: only the CTA ad A1') from sb_cta;
select is((pg_temp.editor_row(doc, 920201) ->> 'spend')::numeric, 0::numeric, 'role filter: Ava holds no CTA role') from sb_cta;
select is((doc ->> 'attribution_settling')::boolean, false, 'November is past the settling window') from sb;
select is((doc ->> 'attribution_settling')::boolean, true, 'the last days are settling') from sb_now;

-- ---------------------------------------------------------------------------
-- 5. Editor detail: units, roles, tags, short video, zero denominators
-- ---------------------------------------------------------------------------
select is(jsonb_array_length(doc -> 'units'), 3, 'Ava detail lists 3 creative units') from detail;
select is(pg_temp.unit_row(doc, 'v:vid1') -> 'roles', '["hook", "body"]'::jsonb, 'vid1 lists both of Ava''s roles') from detail;
select is(pg_temp.unit_row(doc, 'v:vid1') ->> 'diagnostic_tag', 'fix_hook', 'vid1: hook 28.2% < 30%, hold ok -> fix_hook') from detail;
select is(pg_temp.unit_row(doc, 'v:vid4') ->> 'diagnostic_tag', 'fix_body', 'vid4: hook ok, hold 15% < 25% -> fix_body') from detail;
select is(pg_temp.unit_row(doc, 'a:920103') ->> 'diagnostic_tag', 'low_data', 'no impressions -> low_data') from detail;
select ok((pg_temp.unit_row(doc, 'v:vid4') ->> 'short_video_flag')::boolean, 'a 10s video is flagged short') from detail;
select ok(not (pg_temp.unit_row(doc, 'v:vid1') ->> 'short_video_flag')::boolean, 'a 30s video is not') from detail;
select ok(pg_temp.unit_row(doc, 'a:920103') -> 'cpa' = 'null'::jsonb, 'zero purchases give a NULL CPA') from detail;
select is(pg_temp.unit_row(doc, 'v:vid1') ->> 'thumbnail_url', 'https://cdn.example.test/a1.jpg', 'thumbnail from the unit''s ads') from detail;
select is((pg_temp.unit_row(doc, 'v:vid1') ->> 'avg_watch_time_sec')::numeric, 8.000, 'avg watch time = 48000 / 6000 plays') from detail;
select is((doc -> 'editor' ->> 'rank')::int, 2, 'the detail rank is the scoreboard rank, not 1 of 1') from detail;
select is(doc ->> 'currency', 'USD', 'the detail reports the resolved currency') from detail;
select is(doc ->> 'currency', 'USD', 'the scoreboard reports the resolved currency') from sb;

-- ---------------------------------------------------------------------------
-- 5b. Mixed products on one ad (Ava: hook for P2, body for P1 on A1)
-- ---------------------------------------------------------------------------
select is(jsonb_path_query_array(pg_temp.unit_row(doc, 'v:vid1') -> 'products', '$[*].product_id'),
  '[920301, 920302]'::jsonb, 'vid1 lists both products') from detail;
select is((pg_temp.unit_row(doc, 'v:vid1') ->> 'target_achievement_pct')::numeric, 112.00,
  'vid1 target achievement = 700 / (250 x 2.5), workspace target') from detail;
select ok((pg_temp.unit_row(doc, 'v:vid1') ->> 'is_winner')::boolean,
  'vid1 wins on the workspace target (P2''s 4.0 would make it lose)') from detail;
select is(jsonb_array_length(doc -> 'units'), 1, 'filtered to P2, Ava has only the vid1 unit') from detail_p2;
select is(pg_temp.unit_row(doc, 'v:vid1') -> 'roles', '["hook"]'::jsonb, 'filtered to P2, only the P2 role') from detail_p2;
select is((pg_temp.unit_row(doc, 'v:vid1') ->> 'target_achievement_pct')::numeric, 75.00,
  'filtered to P2, A1 uses P2''s target: 600 / (200 x 4.0)') from detail_p2;
select is(jsonb_path_query_array(pg_temp.unit_row(doc, 'v:vid1') -> 'products', '$[*].product_id'),
  '[920302]'::jsonb, 'filtered to P2, only P2 is listed') from detail_p2;

-- Owner tag: A5 is qualified (100 spend) but loses (ROAS 3.0 < 4.0) -> not winner_iterate.
select is(pg_temp.unit_row(doc, 'v:vid5') ->> 'diagnostic_tag', 'fix_cta_or_lp',
  'a qualified non-winner whose craft passes is fix_cta_or_lp, never winner_iterate') from detail_ben;

-- ---------------------------------------------------------------------------
-- 6. Editor Privacy Gate (as Ava's own login)
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000920002","role":"authenticated"}', true);
set local role authenticated;
select throws_ok($$select public.get_owner_scoreboard(920001, '2026-11-01', '2026-11-30')$$,
  '42501', null, 'an editor cannot call the owner scoreboard');
select throws_ok($$select public.get_owner_editor_detail(920001, 920201, '2026-11-01', '2026-11-30')$$,
  '42501', null, 'an editor cannot call the owner editor detail');
select is((select count(*)::int from public.ad_daily_metrics), 0, 'an editor reads 0 rows of ad_daily_metrics');
select throws_ok($$select * from private.analytics_units(920001, '2026-11-01', '2026-11-30', null, null, 920201)$$,
  '42501', null, 'an editor cannot call the private analytics helpers');
create temp table mine on commit drop as
  select public.get_my_editor_performance(920001, '2026-11-01', '2026-11-30') as doc;
select is((select doc ->> 'creative_score' from mine), '98.31', 'the editor RPC works for the editor''s own login');
select throws_ok($$select public.get_my_editor_performance(920002, '2026-11-01', '2026-11-30')$$,
  '42501', null, 'an editor gets nothing for a workspace they are not in');
reset role;
select set_config('request.jwt.claims', '', true);

select is(
  (select count(*)::int from mine, pg_temp.json_keys(mine.doc) k
   where k ~ '(spend|purchase|roas|cpa|cpc|cpm|target_achievement|actions|action_values|revenue)'),
  0, 'the editor payload has no financial key at any depth');
select set_eq(
  $$select jsonb_object_keys(doc) from mine$$,
  array['editor_id', 'display_name', 'level', 'avatar_url', 'date_from', 'date_to', 'settling_since', 'attribution_settling',
        'hook_rate_pct', 'hold_rate_pct', 'win_rate_pct', 'total_units',
        'approved_videos', 'creative_score', 'operations_score', 'volume_score', 'overall_score',
        'operations', 'low_data', 'videos'],
  'the editor payload has exactly the allow-listed keys (no tier, no qualified / winning counts)');
select set_eq(
  $$select jsonb_object_keys(doc -> 'low_data') from mine$$,
  array['hook', 'hold'],
  'the editor low-data flags are the craft gates only (no tier / spend gate)');
select set_eq(
  $$select jsonb_object_keys(doc -> 'videos' -> 0) from mine$$,
  array['creative_unit_key', 'thumbnail_url', 'ad_name', 'roles', 'hook_rate_pct', 'hold_rate_pct',
        'short_video_flag', 'attribution_settling', 'diagnostic_tag'],
  'each video has exactly the allow-listed keys');
-- (91.90 - .35 x 80) / .65: Win Rate, Hook, Hold and CTR at their own weights,
-- without the ROAS part.
select is((select (doc ->> 'creative_score')::numeric from mine), 98.31, 'the editor''s creative score leaves ROAS out (the owner sees 91.90)');
select is((select (doc ->> 'hook_rate_pct')::numeric from mine), 30.3704, 'and the same weighted hook rate');
select is((select jsonb_agg(v -> 'creative_unit_key') from mine, jsonb_array_elements(doc -> 'videos') v),
  '["v:vid1", "v:vid4", "a:920103"]'::jsonb, 'videos are ordered by impressions');
select is((select v ->> 'thumbnail_url' from mine, jsonb_array_elements(doc -> 'videos') v where v ->> 'creative_unit_key' = 'v:vid1'),
  'https://cdn.example.test/a1.jpg', 'the editor thumbnail is the most-viewed ad''s');
select is((select v ->> 'ad_name' from mine, jsonb_array_elements(doc -> 'videos') v where v ->> 'creative_unit_key' = 'v:vid1'),
  'A1', 'the editor ad name is the most-viewed ad''s');
select is((select jsonb_object_agg(v ->> 'creative_unit_key', v -> 'diagnostic_tag') from mine, jsonb_array_elements(doc -> 'videos') v),
  '{"v:vid1": "fix_hook", "v:vid4": "fix_body", "a:920103": "low_data"}'::jsonb, 'editor craft tags');

-- ---------------------------------------------------------------------------
-- 7. Money mutation regression: change spend, purchases and purchase value
--    (swapping spend between A1 and A2, which share vid1); craft metrics stay.
--    Every field of the editor payload except the approved Win Rate must
--    stay identical. That includes the scores: Migration 27 leaves ROAS out of
--    them, and the Win Rate in them stays at or above its target here.
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000920003","role":"authenticated"}', true);
set local role authenticated;
create temp table ben_before on commit drop as
  select public.get_my_editor_performance(920001, '2026-11-01', '2026-11-30') as doc;
reset role;
select set_config('request.jwt.claims', '', true);
select is((select v ->> 'diagnostic_tag' from ben_before, jsonb_array_elements(doc -> 'videos') v where v ->> 'creative_unit_key' = 'v:vid5'),
  'strong_craft', 'editor tag for passing craft is strong_craft, whatever the money did');

update public.ad_daily_metrics set spend = 25, purchases = 1, purchase_value = 30 where ad_id = 920101 and date in ('2026-11-01', '2026-11-02');
update public.ad_daily_metrics set spend = 200, purchases = 4, purchase_value = 900 where ad_id = 920102;
update public.ad_daily_metrics set spend = 300 where ad_id = 920103;
update public.ad_daily_metrics set spend = 10, purchases = 7, purchase_value = 10 where ad_id = 920104;
update public.ad_daily_metrics set spend = 50 where ad_id = 920105;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000920002","role":"authenticated"}', true);
set local role authenticated;
create temp table mine_after on commit drop as
  select public.get_my_editor_performance(920001, '2026-11-01', '2026-11-30') as doc;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000920003","role":"authenticated"}', true);
create temp table ben_after on commit drop as
  select public.get_my_editor_performance(920001, '2026-11-01', '2026-11-30') as doc;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000920001","role":"authenticated"}', true);
create temp table detail_after on commit drop as
  select public.get_owner_editor_detail(920001, 920201, '2026-11-01', '2026-11-30') as doc;
create temp table detail_ben_after on commit drop as
  select public.get_owner_editor_detail(920001, 920202, '2026-11-01', '2026-11-30') as doc;
reset role;
select set_config('request.jwt.claims', '', true);

select is(
  (select doc - 'win_rate_pct' from mine_after),
  (select doc - 'win_rate_pct' from mine),
  'Ava: money changes move nothing but the win rate (scores, thumbnail, ad name, rates, low data, order, tags)');
select is(
  (select doc - 'win_rate_pct' from ben_after),
  (select doc - 'win_rate_pct' from ben_before),
  'Ben: money changes move nothing but the win rate');
select isnt((select doc -> 'editor' ->> 'creative_score' from detail_after), (select doc -> 'editor' ->> 'creative_score' from detail),
  'the mutation did change the owner''s money-based Creative Score');
select is(pg_temp.unit_row(doc, 'v:vid1') ->> 'ad_name', 'A2',
  'the owner view (spend order) now leads with A2: a spend-ordered editor field would have leaked') from detail_after;
select is(pg_temp.unit_row(doc, 'v:vid5') ->> 'diagnostic_tag', 'testing_low_spend',
  'under the spend gate with passing craft the owner tag is testing_low_spend') from detail_ben_after;
select ok(not (pg_temp.unit_row(doc, 'v:vid5') ->> 'is_qualified')::boolean,
  'and the unit is indeed not qualified') from detail_ben_after;

-- ---------------------------------------------------------------------------
-- 8. Currency guard (run as postgres with the owner's claims)
--    A second W1 ad account in EUR, with an ad assigned to Cal.
-- ---------------------------------------------------------------------------
insert into public.meta_connections (id, workspace_id, ad_account_id, currency) overriding system value
  values (920002, 920001, 'act_920002', 'EUR');
insert into public.campaigns (id, workspace_id, connection_id, meta_campaign_id, name) overriding system value
  values (920002, 920001, 920002, '920002', 'EUR campaign');
insert into public.ad_sets (id, workspace_id, campaign_id, meta_adset_id, name) overriding system value
  values (920013, 920001, 920002, '920013', 'EUR set');
insert into public.ads (id, workspace_id, campaign_id, ad_set_id, meta_ad_id, name, video_id, video_length_sec)
  overriding system value values (920106, 920001, 920002, 920013, '920106', 'A6', 'vid6', 20);
insert into public.editor_ad_links (workspace_id, editor_id, product_id, role, scope, ad_set_id, ad_id) values
  (920001, 920203, 920301, 'hook', 'ad', null, 920106);
insert into public.ad_daily_metrics (workspace_id, ad_id, date, spend, impressions, video_3s_views, thruplays)
  values (920001, 920106, '2026-11-06', 0, 1000, 300, 100);

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000920001","role":"authenticated"}', true);
select is(public.get_owner_scoreboard(920001, '2026-11-01', '2026-11-30') ->> 'currency', 'USD',
  'an ad with no spend and no purchase value does not count toward the currency');
update public.ad_daily_metrics set spend = 10 where ad_id = 920106;
select is(pg_temp.error_hint($$select public.get_owner_scoreboard(920001, '2026-11-01', '2026-11-30')$$),
  '22023:mixed_currencies', 'USD and EUR money is never added together');
select is(pg_temp.error_hint($$select public.get_owner_editor_detail(920001, 920201, '2026-11-01', '2026-11-30')$$),
  '22023:mixed_currencies', 'the detail is guarded on the same scope as the scoreboard');
select is(public.get_owner_scoreboard(920001, '2026-11-01', '2026-11-30', null, 'cta') ->> 'currency', 'USD',
  'a filter that leaves only USD ads works');
select is(public.get_owner_scoreboard(920001, '2026-11-01', '2026-11-05') ->> 'currency', 'USD',
  'a period before the EUR spend works');
update public.meta_connections set currency = null where id = 920002;
select is(pg_temp.error_hint($$select public.get_owner_scoreboard(920001, '2026-11-01', '2026-11-30')$$),
  '22023:unknown_currency', 'money from an ad account with no currency is refused');
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000920002","role":"authenticated"}', true);
select is(pg_temp.error_hint($$select public.get_my_editor_performance(920001, '2026-11-01', '2026-11-30')$$),
  null, 'the editor RPC never raises for the workspace''s currencies');
select ok(public.get_my_editor_performance(920001, '2026-11-01', '2026-11-30') -> 'creative_score' <> 'null'::jsonb,
  'Ava''s own ads are all USD, so her scores stay');

-- ---------------------------------------------------------------------------
-- 9. Editor currency side-channel: Ava now also holds A6 (EUR account).
--    (body role; Cal holds its hook) Flip A6's money 0 -> >0 under an unknown and then a mixed currency:
--    the editor RPC must answer the same document every time, with every
--    craft field and NULL money-based scores, and never raise.
-- ---------------------------------------------------------------------------
insert into public.editor_ad_links (workspace_id, editor_id, product_id, role, scope, ad_set_id, ad_id) values
  (920001, 920201, 920301, 'body', 'ad', null, 920106);
-- Unknown currency (920002 has none), no money.
update public.ad_daily_metrics set spend = 0, purchases = 0, purchase_value = 0 where ad_id = 920106;
select is(pg_temp.error_hint($$select public.get_my_editor_performance(920001, '2026-11-01', '2026-11-30')$$),
  null, 'unknown currency, no money: the editor RPC succeeds');
create temp table cur_u0 on commit drop as
  select public.get_my_editor_performance(920001, '2026-11-01', '2026-11-30') as doc;
-- Unknown currency, with money.
update public.ad_daily_metrics set spend = 10, purchases = 1, purchase_value = 50 where ad_id = 920106;
select is(pg_temp.error_hint($$select public.get_my_editor_performance(920001, '2026-11-01', '2026-11-30')$$),
  null, 'unknown currency, with money: the editor RPC succeeds');
create temp table cur_u1 on commit drop as
  select public.get_my_editor_performance(920001, '2026-11-01', '2026-11-30') as doc;
-- Mixed currencies (USD + EUR), no money then money.
update public.meta_connections set currency = 'EUR' where id = 920002;
update public.ad_daily_metrics set spend = 0, purchases = 0, purchase_value = 0 where ad_id = 920106;
select is(pg_temp.error_hint($$select public.get_my_editor_performance(920001, '2026-11-01', '2026-11-30')$$),
  null, 'mixed currencies, no money: the editor RPC succeeds');
create temp table cur_m0 on commit drop as
  select public.get_my_editor_performance(920001, '2026-11-01', '2026-11-30') as doc;
update public.ad_daily_metrics set spend = 10, purchases = 1, purchase_value = 50 where ad_id = 920106;
select is(pg_temp.error_hint($$select public.get_my_editor_performance(920001, '2026-11-01', '2026-11-30')$$),
  null, 'mixed currencies, with money: the editor RPC succeeds');
create temp table cur_m1 on commit drop as
  select public.get_my_editor_performance(920001, '2026-11-01', '2026-11-30') as doc;

select is((select doc from cur_u1), (select doc from cur_u0),
  'unknown currency: money 0 -> >0 changes nothing in the editor document');
select is((select doc from cur_m1), (select doc from cur_m0),
  'mixed currencies: money 0 -> >0 changes nothing in the editor document');
select is((select doc from cur_m0), (select doc from cur_u0),
  'the editor can''t tell an unknown currency from mixed ones');
select ok((select doc -> 'win_rate_pct' = 'null'::jsonb and doc -> 'creative_score' = 'null'::jsonb
                  and doc -> 'overall_score' = 'null'::jsonb from cur_u0),
  'no single known currency: Win Rate, Creative and Overall are NULL (unknown)');
select ok((select doc -> 'win_rate_pct' = 'null'::jsonb and doc -> 'creative_score' = 'null'::jsonb
                  and doc -> 'overall_score' = 'null'::jsonb from cur_m1),
  'no single known currency: Win Rate, Creative and Overall are NULL (mixed, with money)');
-- One known currency again (same delivery, same money): only the scores differ.
update public.meta_connections set currency = 'USD' where id = 920002;
create temp table cur_usd on commit drop as
  select public.get_my_editor_performance(920001, '2026-11-01', '2026-11-30') as doc;
select ok((select doc -> 'creative_score' <> 'null'::jsonb and doc -> 'win_rate_pct' <> 'null'::jsonb from cur_usd),
  'with one known currency the scores come back');
select is((select doc - array['win_rate_pct', 'creative_score', 'overall_score'] from cur_m1),
          (select doc - array['win_rate_pct', 'creative_score', 'overall_score'] from cur_usd),
  'every craft field (thumbnail, ad name, hook, hold, low data, units, order, tags) is the same as with one currency');
select is((select jsonb_agg(v -> 'creative_unit_key') from cur_m1, jsonb_array_elements(doc -> 'videos') v),
  '["v:vid1", "v:vid4", "v:vid6", "a:920103"]'::jsonb, 'the A6 video is listed, in impressions order');
select is((select v ->> 'diagnostic_tag' from cur_m1, jsonb_array_elements(doc -> 'videos') v where v ->> 'creative_unit_key' = 'v:vid6'),
  'fix_cta_or_lp', 'the A6 video keeps its craft tag (hook and hold on target, no clicks)');
select set_config('request.jwt.claims', '', true);

-- Function privileges: anon can't call any RPC; nobody but postgres runs the helpers.
select ok(not has_function_privilege('anon', 'public.get_my_editor_performance(bigint, date, date)', 'execute'),
  'anon cannot execute the editor RPC');
select ok(not has_function_privilege('authenticated',
  'private.analytics_editor_rollup(bigint, date, date, bigint, public.editor_role, bigint)', 'execute'),
  'authenticated cannot execute the rollup helper');
select ok(not has_function_privilege('authenticated',
  'private.analytics_currency(bigint, date, date, bigint, public.editor_role, bigint)', 'execute'),
  'authenticated cannot execute the currency helper');
select ok(not has_function_privilege('authenticated',
  'private.analytics_editor_currency_ok(bigint, date, date, bigint)', 'execute'),
  'authenticated cannot execute the editor currency check');

select * from finish();
rollback;
