-- pgTAP: migration 20261220153950_workspace_leaderboard_volume_score.
--   - workspace_settings defaults 0.600 / 0.250 / 0.150 and target 10 / week;
--     the 3-way weight CHECK; positive targets;
--   - Output Volume (§3.4): distinct approved briefs (revisions and duplicate
--     ads never add), UTC period boundaries, prorating, the per-editor
--     override, the workload cap, waiting_for_review and cancelled briefs
--     excluded, no target / no eligible brief -> NULL;
--   - Overall re-normalised over the non-null components; NULL when none
--     has a value or the remaining weights add up to 0;
--   - get_workspace_leaderboard: active editors only, competition ranks and
--     ties, the role filter, top creatives scored 40/25/20/15 (capped),
--     qualified units above low-data ones;
--   - privacy: every member can read it, an editor JWT gets no financial key
--     and still 42501 on the owner RPCs; an outsider gets P0002; anon is
--     refused.
-- Run with `npx supabase test db` (Docker).
begin;
create extension if not exists pgtap with schema extensions;
select plan(101);

-- ---------------------------------------------------------------------------
-- Fixtures (period 2026-11-01 .. 2026-11-07, 7 inclusive UTC days)
--   W1 940001: owner O, admin M, editor users Ava and Ben.
--   W2 940002: owner X (outsider to W1).
--   Editors: Ava (hook), Ben (body, weekly target override 2), Cal (no
--            activity), Dee (archived), Fay and Gus (identical, no ads).
--   Ads: A1 + A2 share video vid_a (one unit, Ava), A4 vid_c (Ava),
--        A3 vid_b 10s (Ben, under the spend gate -> low data).
-- ---------------------------------------------------------------------------
insert into public.workspaces (id, name) overriding system value values (940001, 'W1'), (940002, 'W2');
insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-000000940001', 'lb-owner@example.test'),
  ('00000000-0000-4000-8000-000000940002', 'lb-ava@example.test'),
  ('00000000-0000-4000-8000-000000940003', 'lb-ben@example.test'),
  ('00000000-0000-4000-8000-000000940004', 'lb-outsider@example.test'),
  ('00000000-0000-4000-8000-000000940005', 'lb-admin@example.test');
insert into public.workspace_members (workspace_id, user_id, role) values
  (940001, '00000000-0000-4000-8000-000000940001', 'owner'),
  (940001, '00000000-0000-4000-8000-000000940005', 'admin'),
  (940001, '00000000-0000-4000-8000-000000940002', 'editor'),
  (940001, '00000000-0000-4000-8000-000000940003', 'editor'),
  (940002, '00000000-0000-4000-8000-000000940004', 'owner');

insert into public.meta_connections (id, workspace_id, ad_account_id, currency) overriding system value
  values (940001, 940001, 'act_940001', 'USD');
insert into public.campaigns (id, workspace_id, connection_id, meta_campaign_id, name) overriding system value
  values (940001, 940001, 940001, '940001', 'Campaign');
insert into public.ad_sets (id, workspace_id, campaign_id, meta_adset_id, name) overriding system value
  values (940011, 940001, 940001, '940011', 'Set');
insert into public.ads (id, workspace_id, campaign_id, ad_set_id, meta_ad_id, name, video_id, video_length_sec, thumbnail_url)
  overriding system value values
  (940101, 940001, 940001, 940011, '940101', 'A1', 'vid_a', 30, 'https://cdn.example.test/lb-a1.jpg'),
  (940102, 940001, 940001, 940011, '940102', 'A2', 'vid_a', 30, 'https://cdn.example.test/lb-a2.jpg'),
  (940103, 940001, 940001, 940011, '940103', 'A3', 'vid_b', 10, null),
  (940104, 940001, 940001, 940011, '940104', 'A4', 'vid_c', 20, null);
insert into public.editors (id, workspace_id, user_id, display_name, weekly_output_target) overriding system value values
  (940201, 940001, '00000000-0000-4000-8000-000000940002', 'Ava', null),
  (940202, 940001, '00000000-0000-4000-8000-000000940003', 'Ben', 2),
  (940203, 940001, null, 'Cal', null),
  (940204, 940001, null, 'Dee', null),
  (940205, 940001, null, 'Fay', null),
  (940206, 940001, null, 'Gus', null);
insert into public.products (id, workspace_id, name) overriding system value values (940301, 940001, 'P1');
insert into public.editor_ad_links (workspace_id, editor_id, product_id, role, scope, ad_id) values
  (940001, 940201, 940301, 'hook', 'ad', 940101),
  (940001, 940201, 940301, 'hook', 'ad', 940102),
  (940001, 940201, 940301, 'hook', 'ad', 940104),
  (940001, 940202, 940301, 'body', 'ad', 940103);
-- Workspace targets: ROAS 2.5, hook 30 %, hold 25 %, CTR 1 %.
--   unit v:vid_a (A1 + A2): spend 200, pv 1000 (exp 500 -> 100), 3s 2000 of
--     10000 imp (exp 3000 -> 66.667), thruplays 1000 (exp 500 -> 100),
--     clicks 50 (exp 100 -> 50) => 0.40*100 + 0.25*66.667 + 0.20*100 + 0.15*50 = 84.17
--   unit v:vid_c (A4): pv 100 (exp 250 -> 40), 3s 3000 (exp 1500 -> 100),
--     thruplays 300 (exp 750 -> 40), clicks 100 (exp 50 -> 100) => 64.00
--   unit v:vid_b (A3): every part 100, but spend 50 < 100 -> low data, so
--     it ranks after both qualified units.
insert into public.ad_daily_metrics
  (workspace_id, ad_id, date, spend, impressions, video_3s_views, thruplays, purchases, purchase_value,
   outbound_clicks, inline_link_clicks, landing_page_views, add_to_cart)
values
  (940001, 940101, '2026-11-03', 120, 6000, 1200, 600, 3, 600, 30, 30, 0, 0),
  (940001, 940102, '2026-11-03',  80, 4000,  800, 400, 2, 400, 20, 20, 0, 0),
  (940001, 940101, '2026-10-15', 999, 99999, 9999, 9999, 9, 999, 9, 9, 0, 0),
  (940001, 940103, '2026-11-04',  50, 2000,  900, 300, 1, 200, 40, 40, 0, 0),
  (940001, 940104, '2026-11-05', 100, 5000, 3000, 300, 1, 100, 100, 100, 0, 0);

-- Briefs (as postgres, fixed timestamps).
--   Ava hook: B1 approved 11-02 after 2 revision rounds, B2 approved 11-03,
--     B3 approved 2026-11-07 23:59:59 UTC (inside), B4 assigned 11-07 but
--     approved 2026-11-08 00:00 UTC (not approved in the period, still
--     workload of it), B5 approved 2026-10-31 23:59 UTC (outside),
--     B6 in progress, B7 assigned, B8 waiting for review (excluded from the
--     workload), B9 cancelled (excluded).
--     => approved 3, eligible 6 (B1-B4, B6, B7); target 10 -> effective 6 -> 50.00.
--   Ben body (override 2): B10 approved, B11 and B12 assigned
--     => approved 1, eligible 3; effective min(2, 3) = 2 -> 50.00.
--   Fay and Gus full: one identical approved brief each -> 100.00 (tie).
--   Dee full: one approved brief, then archived.
insert into public.briefs
  (id, workspace_id, editor_id, product_id, role, title, status, assigned_at, accepted_at,
   first_submitted_at, last_submitted_at, approved_at, drive_url, revision_count)
overriding system value values
  (940401, 940001, 940201, 940301, 'hook', 'B1', 'approved', '2026-11-01 00:00Z', '2026-11-01 01:00Z',
   '2026-11-01 05:00Z', '2026-11-02 10:00Z', '2026-11-02 12:00Z', 'https://drive.google.com/file/d/b1', 2),
  (940402, 940001, 940201, 940301, 'hook', 'B2', 'approved', '2026-11-03 00:00Z', '2026-11-03 01:00Z',
   '2026-11-03 05:00Z', '2026-11-03 05:00Z', '2026-11-03 12:00Z', 'https://drive.google.com/file/d/b2', 0),
  (940403, 940001, 940201, 940301, 'hook', 'B3', 'approved', '2026-11-07 00:00Z', '2026-11-07 01:00Z',
   '2026-11-07 05:00Z', '2026-11-07 05:00Z', '2026-11-07 23:59:59Z', 'https://drive.google.com/file/d/b3', 0),
  (940404, 940001, 940201, 940301, 'hook', 'B4', 'approved', '2026-11-07 00:00Z', '2026-11-07 01:00Z',
   '2026-11-07 05:00Z', '2026-11-07 05:00Z', '2026-11-08 00:00Z', 'https://drive.google.com/file/d/b4', 0),
  (940405, 940001, 940201, 940301, 'hook', 'B5', 'approved', '2026-10-30 00:00Z', '2026-10-30 01:00Z',
   '2026-10-30 05:00Z', '2026-10-30 05:00Z', '2026-10-31 23:59Z', 'https://drive.google.com/file/d/b5', 0),
  (940410, 940001, 940202, 940301, 'body', 'B10', 'approved', '2026-11-02 00:00Z', '2026-11-02 01:00Z',
   '2026-11-02 05:00Z', '2026-11-02 05:00Z', '2026-11-02 12:00Z', 'https://drive.google.com/file/d/b10', 0),
  (940413, 940001, 940205, 940301, 'full', 'B13', 'approved', '2026-11-02 00:00Z', '2026-11-02 01:00Z',
   '2026-11-02 05:00Z', '2026-11-02 05:00Z', '2026-11-02 12:00Z', 'https://drive.google.com/file/d/b13', 0),
  (940414, 940001, 940206, 940301, 'full', 'B14', 'approved', '2026-11-02 00:00Z', '2026-11-02 01:00Z',
   '2026-11-02 05:00Z', '2026-11-02 05:00Z', '2026-11-02 12:00Z', 'https://drive.google.com/file/d/b14', 0),
  (940415, 940001, 940204, 940301, 'full', 'B15', 'approved', '2026-11-02 00:00Z', '2026-11-02 01:00Z',
   '2026-11-02 05:00Z', '2026-11-02 05:00Z', '2026-11-02 12:00Z', 'https://drive.google.com/file/d/b15', 0);
insert into public.brief_revisions
  (workspace_id, brief_id, round_number, feedback, requested_at, submitted_at, drive_url)
values
  (940001, 940401, 1, 'Tighter hook', '2026-11-01 06:00Z', '2026-11-01 09:00Z', 'https://drive.google.com/file/d/b1r1'),
  (940001, 940401, 2, 'Shorter CTA',  '2026-11-02 06:00Z', '2026-11-02 10:00Z', 'https://drive.google.com/file/d/b1r2');
insert into public.briefs
  (id, workspace_id, editor_id, product_id, role, title, status, assigned_at, accepted_at)
overriding system value values
  (940406, 940001, 940201, 940301, 'hook', 'B6', 'in_progress', '2026-11-04 00:00Z', '2026-11-04 01:00Z');
insert into public.briefs
  (id, workspace_id, editor_id, product_id, role, title, status, assigned_at)
overriding system value values
  (940407, 940001, 940201, 940301, 'hook', 'B7', 'assigned', '2026-11-05 00:00Z'),
  (940411, 940001, 940202, 940301, 'body', 'B11', 'assigned', '2026-11-03 00:00Z'),
  (940412, 940001, 940202, 940301, 'body', 'B12', 'assigned', '2026-11-04 00:00Z');
insert into public.briefs
  (id, workspace_id, editor_id, product_id, role, title, status, assigned_at, accepted_at,
   first_submitted_at, last_submitted_at, drive_url)
overriding system value values
  (940408, 940001, 940201, 940301, 'hook', 'B8', 'waiting_for_review', '2026-11-05 00:00Z', '2026-11-05 01:00Z',
   '2026-11-05 05:00Z', '2026-11-05 05:00Z', 'https://drive.google.com/file/d/b8');
insert into public.briefs
  (id, workspace_id, editor_id, product_id, role, title, status, assigned_at, cancelled_at)
overriding system value values
  (940409, 940001, 940201, 940301, 'hook', 'B9', 'cancelled', '2026-11-06 00:00Z', '2026-11-06 01:00Z');
update public.editors set is_active = false where id = 940204;

-- Helpers (run as postgres).
create function pg_temp.editor_row(doc jsonb, editor bigint)
returns jsonb language sql as $$
  select e from jsonb_array_elements(doc -> 'editors') e where (e ->> 'editor_id')::bigint = editor
$$;
create function pg_temp.creative_row(doc jsonb, unit_key text)
returns jsonb language sql as $$
  select c from jsonb_array_elements(doc -> 'top_creatives') c where c ->> 'unit_key' = unit_key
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
grant execute on function pg_temp.editor_row(jsonb, bigint) to authenticated;
grant execute on function pg_temp.creative_row(jsonb, text) to authenticated;
grant execute on function pg_temp.error_hint(text) to authenticated;
grant execute on function pg_temp.json_keys(jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- 1. Settings: defaults and checks
-- ---------------------------------------------------------------------------
select is(
  (select array[creative_weight, operations_weight, volume_weight, target_weekly_approved_videos]
   from public.workspace_settings where workspace_id = 940001),
  array[0.600, 0.250, 0.150, 10.00]::numeric[],
  'a new workspace gets 0.600 / 0.250 / 0.150 and 10 approved videos a week');
select throws_ok(
  $$update public.workspace_settings set creative_weight = 0.7, operations_weight = 0.3, volume_weight = 0.1
    where workspace_id = 940002$$,
  '23514', null, 'the three Overall weights must add up to 1');
select lives_ok(
  $$update public.workspace_settings set creative_weight = 0.7, operations_weight = 0.3, volume_weight = 0
    where workspace_id = 940002$$,
  'a 0 volume weight is allowed while the three add up to 1');
select throws_ok(
  $$update public.workspace_settings set volume_weight = -0.1, creative_weight = 0.85, operations_weight = 0.25
    where workspace_id = 940002$$,
  '23514', null, 'a negative volume weight is refused');
select throws_ok(
  $$update public.workspace_settings set target_weekly_approved_videos = 0 where workspace_id = 940002$$,
  '23514', null, 'the weekly target must be positive');
select lives_ok(
  $$update public.workspace_settings set target_weekly_approved_videos = null where workspace_id = 940002$$,
  'the weekly target may be NULL (no volume score)');
select throws_ok(
  $$update public.editors set weekly_output_target = 0 where id = 940203$$,
  '23514', null, 'an editor weekly target must be positive');
select throws_ok(
  $$update public.editors set weekly_output_target = -2 where id = 940203$$,
  '23514', null, 'an editor weekly target cannot be negative');

-- ---------------------------------------------------------------------------
-- 2. Overall re-normalisation (private.analytics_overall)
-- ---------------------------------------------------------------------------
select is(private.analytics_overall(80, 60, 40, 0.6, 0.25, 0.15), 69.00, 'all three: 0.6*80 + 0.25*60 + 0.15*40');
select is(private.analytics_overall(null, 80, 50, 0.6, 0.25, 0.15), 68.75, 'no Creative: (0.25*80 + 0.15*50) / 0.40');
select is(private.analytics_overall(90, null, null, 0.6, 0.25, 0.15), 90.00, 'Creative only: Overall = Creative');
select is(private.analytics_overall(null, null, null, 0.6, 0.25, 0.15), null, 'no component -> NULL');
select is(private.analytics_overall(null, 80, 50, 1, 0, 0), null, 'the remaining weights add up to 0 -> NULL');
select is(private.analytics_overall(70, 80, null, 0.7, 0.3, 0), 73.00, 'the old 70/30 weights still work');

-- ---------------------------------------------------------------------------
-- 3. Output Volume through the owner scoreboard and the leaderboard
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims',
  '{"sub":"00000000-0000-4000-8000-000000940001","role":"authenticated"}', true);
set local role authenticated;
create temp table sb on commit drop as
  select public.get_owner_scoreboard(940001, '2026-11-01', '2026-11-07') as doc;
create temp table lb on commit drop as
  select public.get_workspace_leaderboard(940001, '2026-11-01', '2026-11-07') as doc;
reset role;

select is((select (pg_temp.editor_row(doc, 940201) ->> 'submitted_videos')::int from lb), 5,
  'First submissions include pending review and later approval, and count a revised brief once');
select is((pg_temp.editor_row(public.get_workspace_leaderboard(940001, '2026-11-02', '2026-11-02'), 940201) ->> 'submitted_videos')::int, 0,
  'Revision and approval alone do not count as a submission');
select is((pg_temp.editor_row(public.get_workspace_leaderboard(940001, '2026-11-01', '2026-11-07', 'body'), 940201) ->> 'submitted_videos')::int, 0,
  'Body filter excludes hook submissions');
select is((select (pg_temp.editor_row(doc, 940201) ->> 'approved_videos')::int from lb), 3,
  'Ava: 3 distinct approvals (revisions, duplicate ads and out-of-period approvals never add)');
select is((select (pg_temp.editor_row(doc, 940201) ->> 'volume_score')::numeric from lb), 50.00,
  'Ava: 3 / min(10, 6 eligible) = 50 (waiting_for_review and cancelled briefs excluded)');
select is((select (pg_temp.editor_row(doc, 940202) ->> 'approved_videos')::int from lb), 1, 'Ben: 1 approval');
select is((select (pg_temp.editor_row(doc, 940202) ->> 'volume_score')::numeric from lb), 50.00,
  'Ben: his override 2 beats the workspace target -> 1 / 2 = 50');
select is((select (pg_temp.editor_row(doc, 940205) ->> 'volume_score')::numeric from lb), 100.00,
  'Fay: 1 approval of 1 eligible brief -> capped at her workload -> 100');
select is((select pg_temp.editor_row(doc, 940203) ->> 'volume_score' from lb), null,
  'Cal: no eligible brief -> volume NULL, never 0');
select is((select (pg_temp.editor_row(doc, 940203) ->> 'approved_videos')::int from lb), 0, 'Cal: 0 approvals');
select is((select pg_temp.editor_row(doc, 940201) -> 'volume_score' from sb),
  (select pg_temp.editor_row(doc, 940201) -> 'volume_score' from lb),
  'the owner scoreboard shows the same volume score');
select is((select pg_temp.editor_row(doc, 940201) -> 'approved_videos' from sb),
  (select pg_temp.editor_row(doc, 940201) -> 'approved_videos' from lb),
  'and the same approved_videos');

-- Overall = configured weights over Creative, Operations and Volume.
select is(
  (select (pg_temp.editor_row(lb.doc, 940201) ->> 'overall_score')::numeric from lb),
  (select private.analytics_overall(
            (pg_temp.editor_row(lb.doc, 940201) ->> 'creative_score')::numeric,
            (pg_temp.editor_row(lb.doc, 940201) ->> 'operations_score')::numeric,
            50, 0.6, 0.25, 0.15) from lb),
  'Ava Overall = 0.60 Creative + 0.25 Operations + 0.15 Volume');
select is((select pg_temp.editor_row(sb.doc, 940201) -> 'overall_score' from sb),
  (select pg_temp.editor_row(lb.doc, 940201) -> 'overall_score' from lb),
  'the leaderboard Overall matches the owner scoreboard');
select is((select pg_temp.editor_row(sb.doc, 940201) -> 'creative_score' from sb),
  (select pg_temp.editor_row(lb.doc, 940201) -> 'creative_score' from lb),
  'and so does Creative');
select is(
  (select (pg_temp.editor_row(lb.doc, 940205) ->> 'overall_score')::numeric from lb),
  (select private.analytics_overall(
            null, (pg_temp.editor_row(lb.doc, 940205) ->> 'operations_score')::numeric,
            100, 0.6, 0.25, 0.15) from lb),
  'Fay (no ads): Overall re-normalised over Operations and Volume');
select is((select pg_temp.editor_row(doc, 940205) ->> 'creative_score' from lb), null, 'Fay has no Creative score');
select is((select pg_temp.editor_row(doc, 940203) ->> 'overall_score' from lb), null, 'Cal: every component NULL -> Overall NULL');

-- Prorating, the workload cap and missing targets.
set local role authenticated;
create temp table lb14 on commit drop as
  select public.get_workspace_leaderboard(940001, '2026-11-01', '2026-11-14') as doc;
reset role;
select is((select (pg_temp.editor_row(doc, 940202) ->> 'volume_score')::numeric from lb14), 33.33,
  'Ben over 14 days: target 2 x 2 = 4, capped at 3 eligible -> 1 / 3');
select is((select (pg_temp.editor_row(doc, 940201) ->> 'approved_videos')::int from lb14), 4,
  'Ava over 14 days also counts the 2026-11-08 00:00 UTC approval');

update public.workspace_settings set target_weekly_approved_videos = 3.5 where workspace_id = 940001;
set local role authenticated;
create temp table lb_low on commit drop as
  select public.get_workspace_leaderboard(940001, '2026-11-01', '2026-11-07') as doc;
create temp table lb_short on commit drop as
  select public.get_workspace_leaderboard(940001, '2026-11-01', '2026-11-02') as doc;
reset role;
select is((select (pg_temp.editor_row(doc, 940201) ->> 'volume_score')::numeric from lb_low), 85.71,
  'Ava with a 3.5 / week target: 3 / min(3.5, 6) = 85.71');
select is((select (pg_temp.editor_row(doc, 940201) ->> 'volume_score')::numeric from lb_short), 100.00,
  'Ava over 2 days: target 3.5 x 2/7 = 1, 1 approval -> 100');
select is((select (pg_temp.editor_row(doc, 940201) ->> 'approved_videos')::int from lb_short), 1,
  'only B1 is approved in 2026-11-01 .. 2026-11-02');

update public.workspace_settings set target_weekly_approved_videos = null where workspace_id = 940001;
set local role authenticated;
create temp table lb_none on commit drop as
  select public.get_workspace_leaderboard(940001, '2026-11-01', '2026-11-07') as doc;
reset role;
select is((select pg_temp.editor_row(doc, 940201) ->> 'volume_score' from lb_none), null,
  'no workspace target and no override -> volume NULL');
select is((select (pg_temp.editor_row(doc, 940202) ->> 'volume_score')::numeric from lb_none), 50.00,
  'Ben''s own override still applies');
select is((select (pg_temp.editor_row(doc, 940201) ->> 'approved_videos')::int from lb_none), 3,
  'approved_videos is still reported without a target');
select is(
  (select (pg_temp.editor_row(lb_none.doc, 940201) ->> 'overall_score')::numeric from lb_none),
  (select private.analytics_overall(
            (pg_temp.editor_row(lb_none.doc, 940201) ->> 'creative_score')::numeric,
            (pg_temp.editor_row(lb_none.doc, 940201) ->> 'operations_score')::numeric,
            null, 0.6, 0.25, 0.15) from lb_none),
  'with Volume NULL, Overall is re-normalised over Creative and Operations');
update public.workspace_settings set target_weekly_approved_videos = 10 where workspace_id = 940001;

-- ---------------------------------------------------------------------------
-- 4. Leaderboard listing, ranks and ties
-- ---------------------------------------------------------------------------
select is((select doc ->> 'date_from' from lb), '2026-11-01', 'date_from echoed');
select is((select doc ->> 'date_to' from lb), '2026-11-07', 'date_to echoed');
select is((select doc -> 'role' from lb), 'null'::jsonb, 'role is null without a filter');
select is((select jsonb_typeof(doc -> 'attribution_settling') from lb), 'boolean', 'attribution_settling is a boolean');
select set_eq(
  $$select (e ->> 'editor_id')::bigint from lb, jsonb_array_elements(doc -> 'editors') e$$,
  array[940201, 940202, 940203, 940205, 940206]::bigint[],
  'every active editor is listed; archived Dee is not');
select is((select pg_temp.editor_row(doc, 940204) from lb), null, 'Dee (archived) is not on the leaderboard');
select is((select (pg_temp.editor_row(doc, 940205) ->> 'rank')::int from lb),
  (select (pg_temp.editor_row(doc, 940206) ->> 'rank')::int from lb),
  'Fay and Gus tie on Overall, Creative and approvals -> same rank');
select is(
  (select array_agg(e ->> 'display_name' order by ord) from lb,
     jsonb_array_elements(doc -> 'editors') with ordinality x(e, ord)
   where e ->> 'editor_id' in ('940205', '940206')),
  array['Fay', 'Gus'], 'a tie is listed by display name');
select is((select pg_temp.editor_row(doc, 940203) ->> 'rank' from lb), null, 'Cal (no Overall) has no rank');
select is((select doc -> 'editors' -> -1 ->> 'display_name' from lb), 'Cal', 'and is listed last');
select is(
  (select count(*)::int from lb, jsonb_array_elements(doc -> 'editors') with ordinality a(e, i),
     jsonb_array_elements(doc -> 'editors') with ordinality b(f, j)
   where i < j and (e ->> 'overall_score')::numeric < (f ->> 'overall_score')::numeric),
  0, 'editors are ordered by Overall descending');
select is(
  (select count(*)::int from lb, jsonb_array_elements(doc -> 'editors') a(e),
     jsonb_array_elements(doc -> 'editors') b(f)
   where e ->> 'rank' is not null and f ->> 'rank' is not null
     and (e ->> 'overall_score')::numeric > (f ->> 'overall_score')::numeric
     and (e ->> 'rank')::int >= (f ->> 'rank')::int),
  0, 'a higher Overall always gets a better rank');
select is(
  (select array_agg(distinct (e ->> 'rank')::int) from lb, jsonb_array_elements(doc -> 'editors') e
   where (e ->> 'overall_score')::numeric
         = (select max((f ->> 'overall_score')::numeric) from jsonb_array_elements(lb.doc -> 'editors') f)),
  array[1], 'the best Overall is rank 1');
select is(
  (select count(*)::int from lb, jsonb_array_elements(doc -> 'editors') e
   where (e ->> 'rank')::int = (select (pg_temp.editor_row(lb.doc, 940205) ->> 'rank')::int) + 1),
  0, 'competition ranking: the rank after a 2-way tie is skipped');
select ok((select (pg_temp.editor_row(doc, 940201) ->> 'is_viewer')::boolean = false from lb),
  'is_viewer is false for every row when the owner reads it');
select is((select pg_temp.editor_row(doc, 940201) -> 'low_data' from lb),
  '{"hook": false, "hold": false, "qualified": true}'::jsonb,
  'Ava low_data: enough sample, but under 5 qualified units');
select is((select (pg_temp.editor_row(doc, 940201) ->> 'qualified_creatives')::int from lb), 2, 'Ava: 2 qualified units');
select is((select (pg_temp.editor_row(doc, 940201) ->> 'winning_creatives')::int from lb), 1, 'Ava: 1 winning unit');
select is((select (pg_temp.editor_row(doc, 940201) ->> 'win_rate_pct')::numeric from lb), 50.00, 'Ava: win rate 50 %');

-- ---------------------------------------------------------------------------
-- 5. Top creatives (40 % ROAS achievement / 25 % Hook / 20 % Hold / 15 % CTR)
-- ---------------------------------------------------------------------------
select is(
  (select jsonb_agg(c -> 'unit_key' order by (c ->> 'rank')::int) from lb, jsonb_array_elements(doc -> 'top_creatives') c),
  '["v:vid_a", "v:vid_c", "v:vid_b"]'::jsonb,
  'qualified units by score, then the low-data unit');
select is((select (pg_temp.creative_row(doc, 'v:vid_a') ->> 'creative_score')::numeric from lb), 84.17,
  'v:vid_a: 0.40*100 + 0.25*66.67 + 0.20*100 + 0.15*50');
select is((select (pg_temp.creative_row(doc, 'v:vid_c') ->> 'creative_score')::numeric from lb), 64.00,
  'v:vid_c: 0.40*40 + 0.25*100 + 0.20*40 + 0.15*100');
select is((select (pg_temp.creative_row(doc, 'v:vid_b') ->> 'creative_score')::numeric from lb), 100.00,
  'v:vid_b: every part capped at 100');
select is((select pg_temp.creative_row(doc, 'v:vid_b') -> 'low_data' from lb), 'true'::jsonb,
  'v:vid_b is under the spend gate -> low data');
select is((select pg_temp.creative_row(doc, 'v:vid_a') -> 'is_winner' from lb), 'true'::jsonb, 'v:vid_a is a winner');
select is((select pg_temp.creative_row(doc, 'v:vid_b') -> 'is_winner' from lb), 'false'::jsonb,
  'an unqualified unit is never a winner');
select is((select pg_temp.creative_row(doc, 'v:vid_a') ->> 'title' from lb), 'A1',
  'the title is the name of the ad with the most impressions');
select is((select pg_temp.creative_row(doc, 'v:vid_a') ->> 'thumbnail_url' from lb), 'https://cdn.example.test/lb-a1.jpg',
  'and so is the thumbnail');
select is(
  (select pg_temp.creative_row(doc, 'v:vid_a') - 'creative_score' - 'rank' - 'title' - 'thumbnail_url' - 'editor_avatar_url' from lb),
  jsonb_build_object('ad_set_name', 'Set', 'campaign_name', 'Campaign', 'unit_key', 'v:vid_a', 'editor_id', 940201, 'editor_name', 'Ava', 'role', 'hook',
    'hook_rate_pct', 20.0000, 'hold_rate_pct', 50.0000, 'outbound_ctr_pct', 0.5000,
    'is_short_video', false, 'low_data', false, 'is_winner', true),
  'v:vid_a rates are weighted over both ads (no averaging)');
select is((select pg_temp.creative_row(doc, 'v:vid_b') -> 'is_short_video' from lb), 'true'::jsonb, 'a 10 s video is short');
select is((select pg_temp.creative_row(doc, 'v:vid_b') ->> 'role' from lb), 'body', 'role is the editor''s role on the unit');

-- Role filter: volume and creatives follow it.
set local role authenticated;
create temp table lb_body on commit drop as
  select public.get_workspace_leaderboard(940001, '2026-11-01', '2026-11-07', 'body') as doc;
reset role;
select is((select doc ->> 'role' from lb_body), 'body', 'the role filter is echoed');
select is(
  (select jsonb_agg(c -> 'unit_key') from lb_body, jsonb_array_elements(doc -> 'top_creatives') c),
  '["v:vid_b"]'::jsonb, 'only body units are listed');
select is((select pg_temp.editor_row(doc, 940201) ->> 'volume_score' from lb_body), null,
  'Ava has no body brief -> volume NULL for that role');
select is((select (pg_temp.editor_row(doc, 940202) ->> 'volume_score')::numeric from lb_body), 50.00,
  'Ben''s body briefs still count');

-- ---------------------------------------------------------------------------
-- 6. Access and privacy
-- ---------------------------------------------------------------------------
select throws_ok($$select public.get_workspace_leaderboard(940001, '2026-11-07', '2026-11-01')$$,
  '22023', null, 'an inverted period is refused');

-- Admin.
select set_config('request.jwt.claims',
  '{"sub":"00000000-0000-4000-8000-000000940005","role":"authenticated"}', true);
set local role authenticated;
select lives_ok($$select public.get_workspace_leaderboard(940001, '2026-11-01', '2026-11-07')$$,
  'an admin can read the leaderboard');
reset role;

-- Editor Ava.
select set_config('request.jwt.claims',
  '{"sub":"00000000-0000-4000-8000-000000940002","role":"authenticated"}', true);
set local role authenticated;
create temp table lb_ava on commit drop as
  select public.get_workspace_leaderboard(940001, '2026-11-01', '2026-11-07') as doc;
create temp table mine on commit drop as
  select public.get_my_editor_performance(940001, '2026-11-01', '2026-11-07') as doc;
select throws_ok($$select public.get_owner_scoreboard(940001, '2026-11-01', '2026-11-07')$$,
  '42501', null, 'an editor still cannot call the owner scoreboard');
select throws_ok($$select public.get_owner_editor_detail(940001, 940202, '2026-11-01', '2026-11-07')$$,
  '42501', null, 'an editor still cannot call the owner editor detail');
select is(pg_temp.error_hint($$select public.get_workspace_leaderboard(940002, '2026-11-01', '2026-11-07')$$),
  'P0002:workspace_not_found', 'an editor gets workspace_not_found for another workspace');
reset role;

select is((select doc -> 'volume_score' from mine), (select pg_temp.editor_row(doc, 940201) -> 'volume_score' from lb),
  'my-performance shows the editor the same volume score');
select is((select doc -> 'approved_videos' from mine), '3'::jsonb, 'and the same approved_videos');
select is((select doc -> 'overall_score' from mine), (select pg_temp.editor_row(doc, 940201) -> 'overall_score' from lb_ava),
  'and the same Overall as the editor''s leaderboard');
-- Migration 27: an editor's scores leave ROAS out. In this fixture that moves
-- the top creatives and no editor row. v:vid_c (ROAS 1.0) passes v:vid_a (ROAS
-- 5.0): (0.25*100 + 0.20*40 + 0.15*100) / 0.60 = 80.00 against
-- (0.25*66.667 + 0.20*100 + 0.15*50) / 0.60 = 73.61.
select is((select doc - 'top_creatives' from lb_ava), (select
  jsonb_set(doc - 'top_creatives', '{editors}', (
    select jsonb_agg(case when e ->> 'editor_id' = '940201' then jsonb_set(e, '{is_viewer}', 'true') else e end
                     order by ord)
    from jsonb_array_elements(doc -> 'editors') with ordinality x(e, ord))) from lb),
  'the editor sees the same editor rows as the owner, with only their own marked is_viewer');
select is(
  (select jsonb_agg(jsonb_build_array(c -> 'unit_key', c -> 'creative_score') order by (c ->> 'rank')::int)
   from lb_ava, jsonb_array_elements(doc -> 'top_creatives') c),
  '[["v:vid_c", 80.00], ["v:vid_a", 73.61], ["v:vid_b", 100.00]]'::jsonb,
  'the editor''s top creatives are scored and ordered without ROAS');
select is(
  (select jsonb_object_agg(c ->> 'unit_key', c - 'creative_score' - 'rank') from lb_ava, jsonb_array_elements(doc -> 'top_creatives') c),
  (select jsonb_object_agg(c ->> 'unit_key', c - 'creative_score' - 'rank') from lb, jsonb_array_elements(doc -> 'top_creatives') c),
  'everything else about them is what the owner sees');
select is(
  (select count(*)::int from lb_ava, pg_temp.json_keys(lb_ava.doc) k
   where k ~ '(spend|purchase|roas|cpa|cpc|cpm|target_achievement|actions|action_values|revenue|currency|tier|quadrant|notes|budget)'),
  0, 'the leaderboard has no financial key at any depth');
select set_eq($$select jsonb_object_keys(doc) from lb_ava$$,
  array['date_from', 'date_to', 'role', 'attribution_settling', 'editors', 'top_creatives'],
  'top-level keys are allow-listed');
select set_eq($$select jsonb_object_keys(doc -> 'editors' -> 0) from lb_ava$$,
  array['rank', 'editor_id', 'display_name', 'level', 'avatar_url', 'is_viewer', 'overall_score',
        'creative_score', 'operations_score', 'volume_score', 'submitted_videos', 'approved_videos', 'winning_creatives',
        'qualified_creatives', 'win_rate_pct', 'low_data'],
  'editor rows have exactly the allow-listed keys');
select set_eq($$select jsonb_object_keys(doc -> 'top_creatives' -> 0) from lb_ava$$,
  array['rank', 'unit_key', 'title', 'ad_set_name', 'campaign_name', 'thumbnail_url', 'editor_id', 'editor_name', 'editor_avatar_url', 'role',
        'creative_score', 'hook_rate_pct', 'hold_rate_pct', 'outbound_ctr_pct', 'is_short_video',
        'low_data', 'is_winner'],
  'top creatives have exactly the allow-listed keys');

-- Outsider and anon.
select set_config('request.jwt.claims',
  '{"sub":"00000000-0000-4000-8000-000000940004","role":"authenticated"}', true);
set local role authenticated;
select is(pg_temp.error_hint($$select public.get_workspace_leaderboard(940001, '2026-11-01', '2026-11-07')$$),
  'P0002:workspace_not_found', 'an outsider gets workspace_not_found');
reset role;
select set_config('request.jwt.claims', '', true);
set local role anon;
select throws_ok($$select public.get_workspace_leaderboard(940001, '2026-11-01', '2026-11-07')$$,
  '42501', null, 'anon cannot call the leaderboard');
reset role;
set local role authenticated;
select throws_ok($$select public.get_workspace_leaderboard(940001, '2026-11-01', '2026-11-07')$$,
  '42501', null, 'a session without a user is refused');
select throws_ok($$select private.analytics_volume(940001, '2026-11-01', '2026-11-07', null, null, null)$$,
  '42501', null, 'the volume helper is not callable by clients');
reset role;

-- Mixed currencies: Ava gains a delivered EUR ad (A5 on a second connection),
-- so her ads no longer share one currency. Her units can't be trusted as
-- qualified (the spend gate compares mixed money): they become low data and
-- never winners; her row loses Creative and the qualified counts.
insert into public.meta_connections (id, workspace_id, ad_account_id, currency) overriding system value
  values (940002, 940001, 'act_940002', 'EUR');
insert into public.campaigns (id, workspace_id, connection_id, meta_campaign_id, name) overriding system value
  values (940002, 940001, 940002, '940002', 'Campaign EUR');
insert into public.ad_sets (id, workspace_id, campaign_id, meta_adset_id, name) overriding system value
  values (940012, 940001, 940002, '940012', 'Set EUR');
insert into public.ads (id, workspace_id, campaign_id, ad_set_id, meta_ad_id, name, video_id, video_length_sec)
  overriding system value values (940105, 940001, 940002, 940012, '940105', 'A5', 'vid_e', 30);
insert into public.editor_ad_links (workspace_id, editor_id, product_id, role, scope, ad_id) values
  (940001, 940201, 940301, 'hook', 'ad', 940105);
insert into public.ad_daily_metrics
  (workspace_id, ad_id, date, spend, impressions, video_3s_views, thruplays, purchases, purchase_value,
   outbound_clicks, inline_link_clicks, landing_page_views, add_to_cart)
values (940001, 940105, '2026-11-03', 150, 5000, 1500, 500, 2, 500, 50, 50, 0, 0);

select set_config('request.jwt.claims',
  '{"sub":"00000000-0000-4000-8000-000000940001","role":"authenticated"}', true);
set local role authenticated;
create temp table lb_mixed on commit drop as
  select public.get_workspace_leaderboard(940001, '2026-11-01', '2026-11-07') as doc;
reset role;

select is((select pg_temp.creative_row(doc, 'v:vid_a') -> 'low_data' from lb_mixed), 'true'::jsonb,
  'mixed currencies: a unit that was qualified becomes low data');
select is((select pg_temp.creative_row(doc, 'v:vid_a') -> 'is_winner' from lb_mixed), 'false'::jsonb,
  'mixed currencies: a unit that was a winner is not a winner');
select is((select pg_temp.creative_row(doc, 'v:vid_e') -> 'low_data' from lb_mixed), 'true'::jsonb,
  'mixed currencies: the EUR unit is low data too');
select is((select pg_temp.editor_row(doc, 940201) -> 'low_data' -> 'qualified' from lb_mixed), 'true'::jsonb,
  'mixed currencies: the editor row is flagged low data (qualified)');
select is((select pg_temp.editor_row(doc, 940201) -> 'creative_score' from lb_mixed), 'null'::jsonb,
  'mixed currencies: the editor has no Creative Score');
select is((select pg_temp.creative_row(doc, 'v:vid_c') -> 'low_data' from lb_mixed), 'true'::jsonb,
  'mixed currencies: every unit of that editor is low data');

select * from finish();
rollback;
