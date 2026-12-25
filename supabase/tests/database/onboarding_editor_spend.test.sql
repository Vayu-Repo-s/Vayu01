-- pgTAP: migration 20261225094148_onboarding_editor_spend.
--   - workspace_settings: the five onboarding columns, their CHECKs, NULL in a
--     new workspace;
--   - privacy: Owner/Admin read and write them; an editor, an archived editor,
--     an editor without a profile, an outsider and anon can't, and no
--     editor-callable function mentions them;
--   - get_editor_spend_summary: Owner/Admin only, the last 30 inclusive UTC
--     days, winning units counted once for the whole team, and every status.
-- Run with `npx supabase test db` (Docker).
begin;
create extension if not exists pgtap with schema extensions;
select plan(65);

create function pg_temp.err(stmt text)
returns text language plpgsql as $$
begin
  execute stmt;
  return 'ok';
exception when others then
  return sqlstate;
end;
$$;
create function pg_temp.affected(stmt text)
returns bigint language plpgsql as $$
declare n bigint;
begin
  execute stmt;
  get diagnostics n = row_count;
  return n;
end;
$$;
-- 98500000N signs in as user N.
create function pg_temp.sign_in(n int)
returns void language sql as $$
  select set_config('request.jwt.claims',
    json_build_object('sub', '00000000-0000-4000-8000-00000098500' || n, 'role', 'authenticated')::text, true);
$$;
-- status | ad currency | winning units | cost
create function pg_temp.summary(p_workspace_id bigint)
returns text language sql as $$
  select concat_ws('|', r ->> 'status', coalesce(r ->> 'ad_currency', '-'),
                   coalesce(r ->> 'winning_units', '-'), coalesce(r ->> 'cost_per_winning_ad', '-'))
  from public.get_editor_spend_summary(p_workspace_id) r;
$$;
create function pg_temp.set_settings(assignments text)
returns text language sql as $$
  select pg_temp.err('update public.workspace_settings set ' || assignments || ' where workspace_id = 985001');
$$;
-- Between tests: prints nothing, and stops the file if the change is refused.
create function pg_temp.configure(assignments text)
returns void language plpgsql as $$
begin
  execute 'update public.workspace_settings set ' || assignments || ' where workspace_id = 985001';
end;
$$;
grant execute on function pg_temp.err(text), pg_temp.affected(text), pg_temp.sign_in(int),
  pg_temp.summary(bigint), pg_temp.set_settings(text) to authenticated, anon;

-- ---------------------------------------------------------------------------
-- Fixtures. D = today in UTC. Workspace defaults: ROAS win at 2.5, gate 100.
--   W1 985001: 1 owner, 2 admin, 3 editor Ava, 4 editor Arc (archived),
--              5 editor without a profile. Ben has no login.
--   W2 985002: 6 owner, an outsider to W1.
-- ---------------------------------------------------------------------------
insert into public.workspaces (id, name) overriding system value values (985001, 'W1'), (985002, 'W2');
insert into auth.users (id, email)
select ('00000000-0000-4000-8000-00000098500' || n)::uuid, 'spend-' || n || '@example.test'
from generate_series(1, 6) n;
insert into public.workspace_members (workspace_id, user_id, role) values
  (985001, '00000000-0000-4000-8000-000000985001', 'owner'),
  (985001, '00000000-0000-4000-8000-000000985002', 'admin'),
  (985001, '00000000-0000-4000-8000-000000985003', 'editor'),
  (985001, '00000000-0000-4000-8000-000000985004', 'editor'),
  (985001, '00000000-0000-4000-8000-000000985005', 'editor'),
  (985002, '00000000-0000-4000-8000-000000985006', 'owner');
insert into public.editors (id, workspace_id, user_id, display_name, is_active) overriding system value values
  (985201, 985001, '00000000-0000-4000-8000-000000985003', 'Ava', true),
  (985202, 985001, null, 'Ben', true),
  (985203, 985001, '00000000-0000-4000-8000-000000985004', 'Arc', false);
insert into public.products (id, workspace_id, name, target_roas) overriding system value
  values (985301, 985001, 'P1', 5);

insert into public.meta_connections (id, workspace_id, ad_account_id, currency) overriding system value values
  (985001, 985001, 'act_985001', 'USD'),
  (985002, 985001, 'act_985002', 'EUR'),
  (985003, 985002, 'act_985003', 'USD');
insert into public.campaigns (id, workspace_id, connection_id, meta_campaign_id, name) overriding system value values
  (985001, 985001, 985001, '985001', 'C1'),
  (985002, 985001, 985002, '985002', 'C2'),
  (985003, 985002, 985003, '985003', 'C3');
insert into public.ad_sets (id, workspace_id, campaign_id, meta_adset_id, name) overriding system value values
  (985011, 985001, 985001, '985011', 'S1'),
  (985012, 985001, 985002, '985012', 'S2'),
  (985013, 985002, 985003, '985013', 'S3');
insert into public.ads (id, workspace_id, campaign_id, ad_set_id, meta_ad_id, name, video_id) overriding system value values
  (985101, 985001, 985001, 985011, '985101', 'A1', 'vid_a'),
  (985102, 985001, 985001, 985011, '985102', 'A2', 'vid_a'),
  (985103, 985001, 985001, 985011, '985103', 'A3', 'vid_b'),
  (985104, 985001, 985001, 985011, '985104', 'A4', 'vid_c'),
  (985105, 985001, 985001, 985011, '985105', 'A5', 'vid_d'),
  (985106, 985001, 985001, 985011, '985106', 'A6', 'vid_e'),
  (985107, 985001, 985001, 985011, '985107', 'A7', 'vid_f'),
  (985108, 985001, 985001, 985011, '985108', 'A8', 'vid_g'),
  (985109, 985001, 985001, 985011, '985109', 'A9', 'vid_h'),
  (985110, 985001, 985001, 985011, '985110', 'A10', 'vid_i'),
  (985111, 985001, 985002, 985012, '985111', 'E1', 'vid_eur'),
  (985112, 985002, 985003, 985013, '985112', 'X1', 'vid_x');
insert into public.editor_ad_links (workspace_id, editor_id, product_id, role, scope, ad_id) values
  (985001, 985201, null,   'hook', 'ad', 985101),
  (985001, 985202, null,   'body', 'ad', 985101),
  (985001, 985201, null,   'hook', 'ad', 985102),
  (985001, 985202, null,   'body', 'ad', 985102),
  (985001, 985202, null,   'full', 'ad', 985103),
  (985001, 985201, 985301, 'hook', 'ad', 985104),
  (985001, 985202, 985301, 'body', 'ad', 985104),
  (985001, 985201, 985301, 'hook', 'ad', 985105),
  (985001, 985202, null,   'body', 'ad', 985105),
  (985001, 985201, null,   'full', 'ad', 985107),
  (985001, 985201, null,   'full', 'ad', 985108),
  (985001, 985201, null,   'full', 'ad', 985109),
  (985001, 985201, null,   'full', 'ad', 985110),
  (985001, 985201, null,   'full', 'ad', 985111);
insert into public.ad_daily_metrics (workspace_id, ad_id, date, spend, impressions, purchases, purchase_value)
select 985001, v.ad_id, (now() at time zone 'utc')::date + v.day, v.spend, 1000, v.purchases, v.value
from (values
  (985101::bigint,  -1,  60.00, 1, 200.00),  -- vid_a: 120 spent, 350 earned over two ads: a winner
  (985102,          -2,  60.00, 1, 150.00),
  (985103,          -1, 200.00, 10, 100.00), -- vid_b: loses on ROAS, CPA 20
  (985104,          -1, 100.00, 0, 300.00),  -- vid_c: 3.0 beats the workspace's 2.5, not P1's 5
  (985105,           0, 100.00, 0, 300.00),  -- vid_d: links disagree on the product, so 2.5 counts
  (985106,          -1, 500.00, 0, 5000.00), -- vid_e: no editor
  (985107,          -1,  99.99, 0, 999.00),  -- vid_f: under the gate
  (985108,         -29, 100.00, 0, 1000.00), -- vid_g: first day of the window
  (985109,         -30, 100.00, 0, 1000.00), -- vid_h: the day before
  (985110,           1, 100.00, 0, 1000.00)  -- vid_i: tomorrow
) v(ad_id, day, spend, purchases, value);

-- ---------------------------------------------------------------------------
-- 1. Columns and constraints
-- ---------------------------------------------------------------------------
select col_type_is('public', 'workspace_settings', 'editor_count_estimate', 'integer', 'editor_count_estimate is an integer');
select col_type_is('public', 'workspace_settings', 'monthly_editor_spend', 'numeric(14,2)', 'monthly_editor_spend is numeric(14,2)');
select col_type_is('public', 'workspace_settings', 'editor_spend_currency', 'text', 'editor_spend_currency is text');
select col_type_is('public', 'workspace_settings', 'formula_feedback', 'text', 'formula_feedback is text');
select col_type_is('public', 'workspace_settings', 'onboarding_completed_at', 'timestamp with time zone', 'onboarding_completed_at is a timestamptz');
select is(
  (select num_nulls(editor_count_estimate, monthly_editor_spend, editor_spend_currency, formula_feedback, onboarding_completed_at)
   from public.workspace_settings where workspace_id = 985001),
  5, 'a new workspace starts with all five empty');

select is(pg_temp.set_settings('editor_count_estimate = 0'), 'ok', 'editor count 0 is allowed');
select is(pg_temp.set_settings('editor_count_estimate = 10000'), 'ok', 'editor count 10000 is allowed');
select is(pg_temp.set_settings('editor_count_estimate = -1'), '23514', 'a negative editor count is refused');
select is(pg_temp.set_settings('editor_count_estimate = 10001'), '23514', 'editor count 10001 is refused');
select is(pg_temp.set_settings('monthly_editor_spend = 10'), '23514', 'an amount without a currency is refused');
select is(pg_temp.set_settings($$editor_spend_currency = 'USD'$$), 'ok', 'a currency without an amount is allowed');
select is(pg_temp.set_settings('monthly_editor_spend = 0'), 'ok', 'a spend of 0 is allowed');
select is(pg_temp.set_settings('monthly_editor_spend = -0.01'), '23514', 'a negative spend is refused');
select is(pg_temp.set_settings($$monthly_editor_spend = 'NaN'$$), '23514', 'NaN is refused');
select is(pg_temp.set_settings('editor_spend_currency = null'), '23514', 'the currency can''t be cleared under an amount');
select is(pg_temp.set_settings($$editor_spend_currency = 'usd'$$), '23514', 'a lower-case currency is refused');
select is(pg_temp.set_settings($$editor_spend_currency = 'USDT'$$), '23514', 'a four-letter currency is refused');
select is(pg_temp.set_settings($$editor_spend_currency = E'USD\n'$$), '23514', 'a currency with a line break is refused');
select is(pg_temp.set_settings($$formula_feedback = repeat('é', 500)$$), 'ok', '500 characters of feedback are allowed');
select is(pg_temp.set_settings($$formula_feedback = repeat('é', 501)$$), '23514', '501 characters are refused');
select is(pg_temp.set_settings($$formula_feedback = E'line\n\ttwo'$$), 'ok', 'line breaks and tabs are allowed');
select is(pg_temp.set_settings($$formula_feedback = E'a\u0007b'$$), '23514', 'control characters are refused');
select is(pg_temp.set_settings($$onboarding_completed_at = 'infinity'$$), '23514', 'an infinite completion time is refused');
select is(pg_temp.set_settings($$onboarding_completed_at = now()$$), 'ok', 'a completion time is allowed');

-- ---------------------------------------------------------------------------
-- 2. Who can read and write them
-- ---------------------------------------------------------------------------
select is(
  pg_temp.set_settings($$monthly_editor_spend = 7654.32, editor_spend_currency = 'USD', editor_count_estimate = 4321, formula_feedback = 'private-note'$$),
  'ok', 'values to look for');

set local role authenticated;
select pg_temp.sign_in(1);
select is((select monthly_editor_spend from public.workspace_settings where workspace_id = 985001), 7654.32, 'the owner reads the spend');
select is(pg_temp.affected('update public.workspace_settings set editor_count_estimate = 4321 where workspace_id = 985001'), 1::bigint, 'the owner writes');
select pg_temp.sign_in(2);
select is((select formula_feedback from public.workspace_settings where workspace_id = 985001), 'private-note', 'an admin reads the note');
select is(pg_temp.affected('update public.workspace_settings set editor_count_estimate = 4321 where workspace_id = 985001'), 1::bigint, 'an admin writes');

select pg_temp.sign_in(3);
select is((select count(*) from public.workspace_settings), 0::bigint, 'an editor reads no settings row');
select is(pg_temp.affected('update public.workspace_settings set monthly_editor_spend = 1'), 0::bigint, 'an editor changes no settings row');
select is(pg_temp.err('select public.get_editor_spend_summary(985001)'), '42501', 'an editor can''t call the summary');
select unalike(
  public.get_my_editor_performance(985001, current_date - 29, current_date)::text,
  '%7654.32%', 'an editor''s own performance has no spend');
select unalike(
  public.get_workspace_leaderboard(985001, current_date - 29, current_date)::text,
  '%7654.32%', 'the leaderboard has no spend');
select doesnt_match(
  public.get_my_editor_performance(985001, current_date - 29, current_date)::text
    || public.get_workspace_leaderboard(985001, current_date - 29, current_date)::text,
  'monthly_editor_spend|editor_spend_currency|editor_count_estimate|formula_feedback|private-note|4321',
  'neither has any of the onboarding answers');

select pg_temp.sign_in(4);
select is((select count(*) from public.workspace_settings), 0::bigint, 'an archived editor reads no settings row');
select is(pg_temp.err('select public.get_editor_spend_summary(985001)'), '42501', 'an archived editor can''t call the summary');
select pg_temp.sign_in(5);
select is((select count(*) from public.workspace_settings), 0::bigint, 'an editor without a profile reads no settings row');
select is(pg_temp.err('select public.get_editor_spend_summary(985001)'), '42501', 'an editor without a profile can''t call the summary');
select pg_temp.sign_in(6);
select is((select count(*) from public.workspace_settings where workspace_id = 985001), 0::bigint, 'an outsider reads no settings row');
select is(pg_temp.affected('update public.workspace_settings set monthly_editor_spend = 1 where workspace_id = 985001'), 0::bigint, 'an outsider changes nothing');
select is(pg_temp.err('select public.get_editor_spend_summary(985001)'), '42501', 'an outsider can''t call the summary');
select is(pg_temp.err('select public.get_editor_spend_summary(null)'), '42501', 'no workspace is refused');
select is(pg_temp.err('select private.analytics_team_winning_units(985002, current_date, current_date)'), '42501', 'nobody signed in can call the helper');
reset role;

set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select is(pg_temp.err('select monthly_editor_spend from public.workspace_settings'), '42501', 'anon can''t read settings');
select is(pg_temp.err('select public.get_editor_spend_summary(985001)'), '42501', 'anon can''t call the summary');
reset role;

select is(
  (select array_agg(p.proname::text order by p.proname)
   from pg_catalog.pg_proc p
   where p.pronamespace = 'public'::regnamespace
     and has_function_privilege('authenticated', p.oid, 'execute')
     and p.prosrc ~ 'monthly_editor_spend|editor_spend_currency|editor_count_estimate|formula_feedback'),
  array['get_editor_spend_summary'], 'the summary is the only client function that reads them');

-- ---------------------------------------------------------------------------
-- 3. Cost per Winning Ad
-- ---------------------------------------------------------------------------
select is(pg_temp.set_settings($$monthly_editor_spend = 1000, editor_spend_currency = 'USD'$$), 'ok', 'spend 1000 USD');

set local role authenticated;
select pg_temp.sign_in(2);
select is(pg_temp.summary(985001), 'ok|USD|3|333.33', 'an admin: vid_a, vid_d and vid_g win, 1000 / 3');
select is(
  (select array(select jsonb_object_keys(r) order by 1) from public.get_editor_spend_summary(985001) r),
  array['ad_currency', 'cost_per_winning_ad', 'date_from', 'date_to', 'editor_spend_currency',
        'monthly_editor_spend', 'status', 'winning_units', 'workspace_id'],
  'the payload has exactly these keys');
select is(
  (select (r ->> 'date_to')::date - (r ->> 'date_from')::date from public.get_editor_spend_summary(985001) r),
  29, 'the window is 30 inclusive days');
select is(
  (select (r ->> 'date_to')::date from public.get_editor_spend_summary(985001) r),
  (now() at time zone 'utc')::date, 'and ends today in UTC');
reset role;
select is(
  (select count(*) from private.analytics_units(985001, (now() at time zone 'utc')::date - 29, (now() at time zone 'utc')::date, null, null, null) u
   where u.is_winner),
  4::bigint, 'adding up the editors would count the shared video twice');

select pg_temp.sign_in(1);
select pg_temp.configure($$win_unit_mode = 'ad_id'$$);
select is(pg_temp.summary(985001), 'ok|USD|2|500.00', 'ad_id mode judges A1 and A2 alone, both under the gate');
select pg_temp.configure($$win_unit_mode = 'unique_video_id', win_rule = 'cpa', target_cpa = 50$$);
select is(pg_temp.summary(985001), 'ok|USD|1|1000.00', 'CPA rule: only vid_b');
select pg_temp.configure($$win_rule = 'min_purchases', min_purchases_for_win = 2$$);
select is(pg_temp.summary(985001), 'ok|USD|2|500.00', 'purchase rule: vid_a and vid_b');
select pg_temp.configure($$win_rule = 'roas'$$);

select pg_temp.configure('monthly_editor_spend = 0');
select is(pg_temp.summary(985001), 'ok|USD|3|0.00', 'a spend of 0 costs 0 per winner');
select pg_temp.configure($$monthly_editor_spend = 1000, editor_spend_currency = 'INR'$$);
select is(pg_temp.summary(985001), 'currency_mismatch|USD|3|-', 'another currency: no cost, nothing converted');
select pg_temp.configure($$editor_spend_currency = 'USD', min_spend_qualified = 100000$$);
select is(pg_temp.summary(985001), 'no_winners|USD|0|-', 'no winner: no cost, never 0 or infinity');
select pg_temp.configure('min_spend_qualified = 100, monthly_editor_spend = null');
select is(pg_temp.summary(985001), 'spend_not_set|USD|3|-', 'no spend saved: no cost');
select pg_temp.configure('monthly_editor_spend = 1000');

insert into public.ad_daily_metrics (workspace_id, ad_id, date, spend, impressions, purchases, purchase_value)
  values (985001, 985111, (now() at time zone 'utc')::date, 100, 1000, 0, 1000);
select is(pg_temp.summary(985001), 'mixed_currencies|-|-|-', 'USD and EUR ads: no cost');
update public.meta_connections set currency = null where id = 985002;
select is(pg_temp.summary(985001), 'unknown_currency|-|-|-', 'an account without a currency: no cost');

-- W2 has nothing linked, then a purchase win without any money.
select pg_temp.sign_in(6);
update public.workspace_settings
   set monthly_editor_spend = 500, editor_spend_currency = 'USD', win_rule = 'min_purchases',
       min_purchases_for_win = 1, min_spend_qualified = 0
 where workspace_id = 985002;
select is(pg_temp.summary(985002), 'no_winners|-|0|-', 'a workspace without ads has no winners');
insert into public.editors (id, workspace_id, display_name) overriding system value values (985204, 985002, 'Xia');
insert into public.editor_ad_links (workspace_id, editor_id, role, scope, ad_id) values (985002, 985204, 'full', 'ad', 985112);
insert into public.ad_daily_metrics (workspace_id, ad_id, date, spend, impressions, purchases, purchase_value)
  values (985002, 985112, (now() at time zone 'utc')::date, 0, 1000, 3, 0);
select is(pg_temp.summary(985002), 'unknown_currency|-|1|-', 'winners without any money have no currency to compare');

select * from finish();
rollback;
