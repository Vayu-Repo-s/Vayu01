-- =============================================================================
-- Migration 3: scoreboard & analytics RPCs (Backend_todo.md §6)
--
--   public.get_owner_scoreboard      Owner/Admin: one row per editor + team totals
--   public.get_owner_editor_detail   Owner/Admin: one editor, per creative unit
--   public.get_my_editor_performance The signed-in editor: own scores only,
--                                    ZERO financial fields (evaluation-rules §5)
--
-- Math (docs/evaluation-rules.md §1-§4)
--   * Every rate is SUM(numerator) / SUM(denominator); nothing is averaged.
--     A zero or NULL denominator gives NULL, never 0 / NaN / Infinity.
--   * Daily ad grain: ad_daily_metrics is summed per ad first, then each ad
--     is counted ONCE per editor (an editor holding hook + body on one ad
--     counts it once) and ONCE in team totals (multi-editor ads are never
--     double-counted).
--   * Creative unit (§2.2): ads.creative_unit_key ('v:<video_id>', else
--     'a:<meta_ad_id>'); win_unit_mode = 'ad_id' uses the ad instead.
--   * Effective targets: coalesce(product override, workspace setting), per
--     ad, through the product of the editor's assignment. An ad where the
--     editor's roles carry DIFFERENT products (e.g. hook for A, body for B)
--     and no product filter is set uses the workspace defaults, never one
--     product picked by role order; its unit still lists every product.
--     When one editor or unit spans products, each target is applied to its
--     own ads' volume:
--     "ROAS on target" means SUM(purchase_value) >= SUM(spend x target_roas),
--     "hook on target" means SUM(3s views) >= SUM(impressions x target %),
--     and so on. With a single product this is exactly actual >= target.
--   * Metric score = min(actual / target x 100, 100). Creative Score is the
--     weighted sum of the component scores that exist, divided by those
--     components' weights (a component with no data, e.g. no qualified
--     unit for Win Rate, is left out instead of scoring 0).
--   * Operations Score is NULL until Section 7 (briefs/revisions). Overall
--     Score then falls back to Creative Score and the matrix quadrant is NULL.
--   * Outbound CTR / CPC use outbound_clicks; an ad with no outbound clicks
--     in the period falls back to its inline_link_clicks.
--   * Currency: money is summed across ads only when every ad with spend or
--     purchase value in the period comes from ad accounts of ONE known
--     currency. Otherwise the Owner RPCs raise 22023 with HINT
--     mixed_currencies or unknown_currency, instead of adding EUR to USD.
--     The editor RPC never raises for currency (that would reveal money
--     activity): when the editor's delivered ads, money or not, don't share
--     one known currency, Win Rate, Creative and Overall Score are NULL.
--
-- Security
--   * All three RPCs are SECURITY DEFINER (they read ad_daily_metrics, which
--     editors can't) and check the caller first: Owner/Admin of the
--     workspace for the owner RPCs, the caller's own active editor row (with
--     a live membership) for the editor RPC. Anything else: 42501.
--   * The private.analytics_* helpers do the math. Nobody but the definer
--     (postgres) may execute them.
--   * get_my_editor_performance builds its JSON key by key from an
--     allow-list; no financial value is ever selected into it. Beyond the
--     approved Win Rate and scores, nothing it returns depends on spend,
--     purchases or purchase value: the representative thumbnail / ad name
--     are picked by impressions, videos are ordered by impressions, the
--     per-video tag is the craft-only craft_tag, and tier, the tier
--     low-data flag and the qualified / winning unit counts are left out.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Small pure helpers
-- -----------------------------------------------------------------------------

-- num / den x scale, or NULL when the denominator is 0 or NULL.
create function private.safe_ratio(p_num numeric, p_den numeric, p_scale numeric default 1)
returns numeric
language sql
immutable
set search_path = ''
as $$
  select case when p_den is null or p_den = 0 then null else p_num / p_den * p_scale end;
$$;

-- min(actual / expected x 100, 100); NULL when there is no expectation.
create function private.capped_score(p_actual numeric, p_expected numeric)
returns numeric
language sql
immutable
set search_path = ''
as $$
  select case
    when p_expected is null or p_expected <= 0 or p_actual is null then null
    else least(p_actual / p_expected * 100, 100)
  end;
$$;

-- The date range every RPC accepts: both ends set, ordered, at most 366 days.
create function private.analytics_check_period(p_date_from date, p_date_to date)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_date_from is null or p_date_to is null then
    raise exception 'date_from and date_to are required'
      using errcode = '22023', hint = 'invalid_period';
  end if;
  if p_date_from > p_date_to then
    raise exception 'date_from must be on or before date_to'
      using errcode = '22023', hint = 'invalid_period';
  end if;
  if p_date_to - p_date_from > 365 then
    raise exception 'the period can span at most 366 days'
      using errcode = '22023', hint = 'invalid_period';
  end if;
end;
$$;

-- -----------------------------------------------------------------------------
-- Assignments: one row per (editor, ad) with the roles the editor holds on it
-- (after the product / role filters) and their products. product_id, the
-- product whose targets apply, is set only when those roles share ONE
-- product; otherwise it is NULL and the workspace defaults apply.
-- -----------------------------------------------------------------------------
create function private.analytics_editor_ads(
  p_workspace_id bigint,
  p_product_id   bigint,
  p_role         public.editor_role,
  p_editor_id    bigint
)
returns table (
  editor_id   bigint,
  ad_id       bigint,
  product_id  bigint,
  product_ids bigint[],
  roles       public.editor_role[]
)
language sql
stable
set search_path = ''
as $$
  select r.editor_id,
         r.ad_id,
         case when count(distinct r.product_id) = 1 then min(r.product_id) end,
         array_agg(distinct r.product_id order by r.product_id),
         array_agg(r.role order by r.role)
  from private.resolved_ad_assignments() r
  where r.workspace_id = p_workspace_id
    and (p_product_id is null or r.product_id = p_product_id)
    and (p_role is null or r.role = p_role)
    and (p_editor_id is null or r.editor_id = p_editor_id)
  group by r.editor_id, r.ad_id;
$$;

-- -----------------------------------------------------------------------------
-- Per-ad sums over the period (daily grain -> ad), for the given ads only.
-- -----------------------------------------------------------------------------
create function private.analytics_ad_sums(
  p_workspace_id bigint,
  p_date_from    date,
  p_date_to      date,
  p_ad_ids       bigint[]
)
returns table (
  ad_id                bigint,
  spend                numeric,
  impressions          numeric,
  purchases            numeric,
  purchase_value       numeric,
  video_3s_views       numeric,
  thruplays            numeric,
  video_plays          numeric,
  video_p25_views      numeric,
  video_p50_views      numeric,
  video_p75_views      numeric,
  video_p95_views      numeric,
  video_p100_views     numeric,
  watch_time_sec_total numeric,
  link_clicks          numeric,
  landing_page_views   numeric,
  add_to_cart          numeric,
  last_date            date
)
language sql
stable
set search_path = ''
as $$
  select d.ad_id,
         sum(d.spend),
         sum(d.impressions),
         sum(d.purchases),
         sum(d.purchase_value),
         sum(d.video_3s_views),
         sum(d.thruplays),
         sum(d.video_plays),
         sum(d.video_p25_views),
         sum(d.video_p50_views),
         sum(d.video_p75_views),
         sum(d.video_p95_views),
         sum(d.video_p100_views),
         sum(d.watch_time_sec_total),
         -- Outbound clicks; inline link clicks when the ad reported none.
         case when sum(d.outbound_clicks) > 0 then sum(d.outbound_clicks) else sum(d.inline_link_clicks) end,
         sum(d.landing_page_views),
         sum(d.add_to_cart),
         max(d.date)
  from public.ad_daily_metrics d
  where d.workspace_id = p_workspace_id
    and d.date between p_date_from and p_date_to
    and d.ad_id = any (p_ad_ids)
  group by d.ad_id;
$$;

-- -----------------------------------------------------------------------------
-- Creative units per editor: each editor's ads (deduplicated) grouped by
-- creative unit, with the effective-target expectations, the win rule and
-- the auto-diagnostic tag (§2.4). Units with no delivery in the period
-- (no ad_daily_metrics row) are not units for that period.
-- -----------------------------------------------------------------------------
create function private.analytics_units(
  p_workspace_id bigint,
  p_date_from    date,
  p_date_to      date,
  p_product_id   bigint,
  p_role         public.editor_role,
  p_editor_id    bigint
)
returns table (
  editor_id                bigint,
  creative_unit_key        text,
  ad_ids                   bigint[],   -- highest spend first (Owner views)
  ad_ids_by_impressions    bigint[],   -- most impressions first (editor view: no spend dependency)
  product_ids              bigint[],   -- every product the editor's roles carry on these ads
  roles                    public.editor_role[],
  spend                    numeric,
  impressions              numeric,
  purchases                numeric,
  purchase_value           numeric,
  video_3s_views           numeric,
  thruplays                numeric,
  video_plays              numeric,
  video_p25_views          numeric,
  video_p50_views          numeric,
  video_p75_views          numeric,
  video_p95_views          numeric,
  video_p100_views         numeric,
  watch_time_sec_total     numeric,
  link_clicks              numeric,
  landing_page_views       numeric,
  add_to_cart              numeric,
  expected_purchase_value  numeric,   -- SUM(spend x effective target_roas)
  breakeven_purchase_value numeric,   -- SUM(spend x effective breakeven_roas)
  expected_3s_views        numeric,   -- SUM(impressions x target hook %)
  expected_thruplays       numeric,   -- SUM(3s views x target hold %)
  expected_link_clicks     numeric,   -- SUM(impressions x target CTR %)
  cpa_budget               numeric,   -- SUM(purchases x effective target_cpa)
  last_date                date,
  video_length_sec         numeric,
  is_qualified             boolean,
  is_winner                boolean,
  diagnostic_tag           text,       -- Owner tag (uses spend qualification and the win rule)
  craft_tag                text        -- editor tag: impressions, 3s views, thruplays, clicks only
)
language sql
stable
set search_path = ''
as $$
  with s as (
    select ws.*
    from public.workspace_settings ws
    where ws.workspace_id = p_workspace_id
  ),
  ea as (
    select x.editor_id, x.ad_id, x.product_id, x.product_ids, x.roles
    from private.analytics_editor_ads(p_workspace_id, p_product_id, p_role, p_editor_id) x
  ),
  m as (
    select x.*
    from private.analytics_ad_sums(
      p_workspace_id, p_date_from, p_date_to,
      array(select distinct ea.ad_id from ea)
    ) x
  ),
  r as (
    select ea.editor_id,
           ea.product_id,
           a.id as ad_id,
           case when s.win_unit_mode = 'ad_id' then 'a:' || a.meta_ad_id else a.creative_unit_key end as unit_key,
           a.video_length_sec,
           m.spend, m.impressions, m.purchases, m.purchase_value,
           m.video_3s_views, m.thruplays, m.video_plays,
           m.video_p25_views, m.video_p50_views, m.video_p75_views, m.video_p95_views, m.video_p100_views,
           m.watch_time_sec_total, m.link_clicks, m.landing_page_views, m.add_to_cart, m.last_date,
           m.spend * coalesce(p.target_roas, s.target_roas)                          as expected_purchase_value,
           m.spend * coalesce(p.breakeven_roas, s.breakeven_roas)                    as breakeven_purchase_value,
           m.impressions * coalesce(p.target_hook_rate_pct, s.target_hook_rate_pct) / 100       as expected_3s_views,
           m.video_3s_views * coalesce(p.target_hold_rate_pct, s.target_hold_rate_pct) / 100    as expected_thruplays,
           m.impressions * coalesce(p.target_outbound_ctr_pct, s.target_outbound_ctr_pct) / 100 as expected_link_clicks,
           m.purchases * coalesce(p.target_cpa, s.target_cpa)                        as cpa_budget
    from ea
    join m on m.ad_id = ea.ad_id
    join public.ads a on a.id = ea.ad_id
    left join public.products p on p.id = ea.product_id   -- NULL: workspace defaults
    cross join s
  ),
  u as (
    select r.editor_id,
           r.unit_key,
           array_agg(r.ad_id order by r.spend desc, r.ad_id)          as ad_ids,
           array_agg(r.ad_id order by r.impressions desc, r.ad_id)    as ad_ids_by_impressions,
           sum(r.spend) as spend, sum(r.impressions) as impressions,
           sum(r.purchases) as purchases, sum(r.purchase_value) as purchase_value,
           sum(r.video_3s_views) as video_3s_views, sum(r.thruplays) as thruplays,
           sum(r.video_plays) as video_plays,
           sum(r.video_p25_views) as video_p25_views, sum(r.video_p50_views) as video_p50_views,
           sum(r.video_p75_views) as video_p75_views, sum(r.video_p95_views) as video_p95_views,
           sum(r.video_p100_views) as video_p100_views,
           sum(r.watch_time_sec_total) as watch_time_sec_total,
           sum(r.link_clicks) as link_clicks, sum(r.landing_page_views) as landing_page_views,
           sum(r.add_to_cart) as add_to_cart,
           sum(r.expected_purchase_value) as expected_purchase_value,
           sum(r.breakeven_purchase_value) as breakeven_purchase_value,
           sum(r.expected_3s_views) as expected_3s_views,
           sum(r.expected_thruplays) as expected_thruplays,
           sum(r.expected_link_clicks) as expected_link_clicks,
           sum(r.cpa_budget) as cpa_budget,
           max(r.last_date) as last_date,
           max(r.video_length_sec) as video_length_sec
    from r
    group by r.editor_id, r.unit_key
  ),
  q as (
    select u.*,
           u.spend >= s.min_spend_qualified as is_qualified,
           -- Hook and hold can only be judged past their sample-size gates.
           (u.impressions = 0 or u.impressions < s.min_impressions_hook
             or u.video_3s_views = 0 or u.video_3s_views < s.min_3s_views_hold) as is_low_sample,
           u.video_3s_views >= u.expected_3s_views as hook_ok,
           u.thruplays >= u.expected_thruplays     as hold_ok,
           u.link_clicks >= u.expected_link_clicks as ctr_ok,
           s.win_rule,
           s.min_purchases_for_win
    from u
    cross join s
  ),
  w as (
    select q.*,
           q.is_qualified and coalesce(
             case q.win_rule
               when 'roas' then q.spend > 0 and q.purchase_value >= q.expected_purchase_value
               when 'cpa' then q.purchases > 0 and q.spend <= q.cpa_budget
               when 'min_purchases' then q.purchases >= q.min_purchases_for_win
             end,
             false) as is_winner
    from q
  )
  select w.editor_id,
         w.unit_key,
         w.ad_ids,
         w.ad_ids_by_impressions,
         array(
           select distinct x
           from ea
           cross join lateral unnest(ea.product_ids) as x
           where ea.editor_id = w.editor_id and ea.ad_id = any (w.ad_ids)
           order by x
         ),
         array(
           select distinct x
           from ea
           cross join lateral unnest(ea.roles) as x
           where ea.editor_id = w.editor_id and ea.ad_id = any (w.ad_ids)
           order by x
         ),
         w.spend, w.impressions, w.purchases, w.purchase_value,
         w.video_3s_views, w.thruplays, w.video_plays,
         w.video_p25_views, w.video_p50_views, w.video_p75_views, w.video_p95_views, w.video_p100_views,
         w.watch_time_sec_total, w.link_clicks, w.landing_page_views, w.add_to_cart,
         w.expected_purchase_value, w.breakeven_purchase_value,
         w.expected_3s_views, w.expected_thruplays, w.expected_link_clicks, w.cpa_budget,
         w.last_date,
         w.video_length_sec,
         w.is_qualified,
         w.is_winner,
         -- §2.4 auto-diagnostic (Owner). Both rates under target: fix the hook
         -- first (the earliest drop-off). winner_iterate only for a qualified
         -- winner; a unit under the spend gate whose craft passes is
         -- testing_low_spend, so the tag never contradicts is_qualified.
         case
           when w.is_low_sample then 'low_data'
           when not w.hook_ok then 'fix_hook'
           when not w.hold_ok then 'fix_body'
           when w.is_qualified and w.is_winner then 'winner_iterate'
           when not w.is_qualified and w.ctr_ok then 'testing_low_spend'
           else 'fix_cta_or_lp'
         end,
         -- Editor tag: the same funnel with no spend, qualification or win
         -- input, so it cannot reveal a financial comparison.
         case
           when w.is_low_sample then 'low_data'
           when not w.hook_ok then 'fix_hook'
           when not w.hold_ok then 'fix_body'
           when not w.ctr_ok then 'fix_cta_or_lp'
           else 'strong_craft'
         end
  from w;
$$;

-- -----------------------------------------------------------------------------
-- Per-editor rollup: weighted metrics, Win Rate, low-data flags, scores,
-- quadrant, tier and leaderboard rank. Lists every active editor of the
-- workspace (plus archived ones with delivery, or the one asked for).
-- -----------------------------------------------------------------------------
create function private.analytics_editor_rollup(
  p_workspace_id bigint,
  p_date_from    date,
  p_date_to      date,
  p_product_id   bigint,
  p_role         public.editor_role,
  p_editor_id    bigint
)
returns table (
  editor_id              bigint,
  display_name           text,
  is_active              boolean,
  ads_count              integer,
  spend                  numeric,
  impressions            numeric,
  purchases              numeric,
  purchase_value         numeric,
  editor_roas            numeric,
  target_achievement_pct numeric,
  cpa                    numeric,
  hook_rate_pct          numeric,
  hold_rate_pct          numeric,
  outbound_ctr_pct       numeric,
  lp_atc_rate_pct        numeric,
  outbound_cpc           numeric,
  cpm                    numeric,
  total_units            integer,
  qualified_units        integer,
  winning_units          integer,
  win_rate_pct           numeric,
  winning_spend          numeric,
  low_data_spend         boolean,
  low_data_hook          boolean,
  low_data_hold          boolean,
  low_data_tier          boolean,
  is_low_data            boolean,
  creative_score         numeric,
  operations_score       numeric,
  overall_score          numeric,
  matrix_quadrant        text,
  tier                   text,
  rank                   integer
)
language sql
stable
set search_path = ''
as $$
  with s as (
    select ws.*
    from public.workspace_settings ws
    where ws.workspace_id = p_workspace_id
  ),
  u as (
    select x.*
    from private.analytics_units(p_workspace_id, p_date_from, p_date_to, p_product_id, p_role, p_editor_id) x
  ),
  agg as (
    select u.editor_id,
           sum(cardinality(u.ad_ids))::integer as ads_count,
           sum(u.spend) as spend, sum(u.impressions) as impressions,
           sum(u.purchases) as purchases, sum(u.purchase_value) as purchase_value,
           sum(u.video_3s_views) as video_3s_views, sum(u.thruplays) as thruplays,
           sum(u.link_clicks) as link_clicks, sum(u.landing_page_views) as landing_page_views,
           sum(u.add_to_cart) as add_to_cart,
           sum(u.expected_purchase_value) as expected_purchase_value,
           sum(u.breakeven_purchase_value) as breakeven_purchase_value,
           sum(u.expected_3s_views) as expected_3s_views,
           sum(u.expected_thruplays) as expected_thruplays,
           sum(u.expected_link_clicks) as expected_link_clicks,
           count(*)::integer as total_units,
           (count(*) filter (where u.is_qualified))::integer as qualified_units,
           (count(*) filter (where u.is_winner))::integer as winning_units,
           coalesce(sum(u.spend) filter (where u.is_winner), 0) as winning_spend
    from u
    group by u.editor_id
  ),
  b as (
    select e.id as editor_id,
           e.display_name,
           e.is_active,
           coalesce(agg.ads_count, 0) as ads_count,
           coalesce(agg.spend, 0) as spend,
           coalesce(agg.impressions, 0) as impressions,
           coalesce(agg.purchases, 0) as purchases,
           coalesce(agg.purchase_value, 0) as purchase_value,
           coalesce(agg.video_3s_views, 0) as video_3s_views,
           coalesce(agg.thruplays, 0) as thruplays,
           coalesce(agg.link_clicks, 0) as link_clicks,
           coalesce(agg.landing_page_views, 0) as landing_page_views,
           coalesce(agg.add_to_cart, 0) as add_to_cart,
           coalesce(agg.expected_purchase_value, 0) as expected_purchase_value,
           coalesce(agg.breakeven_purchase_value, 0) as breakeven_purchase_value,
           coalesce(agg.expected_3s_views, 0) as expected_3s_views,
           coalesce(agg.expected_thruplays, 0) as expected_thruplays,
           coalesce(agg.expected_link_clicks, 0) as expected_link_clicks,
           coalesce(agg.total_units, 0) as total_units,
           coalesce(agg.qualified_units, 0) as qualified_units,
           coalesce(agg.winning_units, 0) as winning_units,
           coalesce(agg.winning_spend, 0) as winning_spend
    from public.editors e
    left join agg on agg.editor_id = e.id
    where e.workspace_id = p_workspace_id
      and (p_editor_id is null or e.id = p_editor_id)
      and (e.is_active or agg.editor_id is not null or p_editor_id is not null)
  ),
  c as (
    select b.*,
           private.safe_ratio(b.winning_units, b.qualified_units, 100) as win_rate_raw,
           private.capped_score(b.purchase_value, b.expected_purchase_value) as roas_score,
           private.capped_score(b.video_3s_views, b.expected_3s_views)       as hook_score,
           private.capped_score(b.thruplays, b.expected_thruplays)           as hold_score,
           private.capped_score(b.link_clicks, b.expected_link_clicks)       as ctr_score,
           private.capped_score(
             private.safe_ratio(b.winning_units, b.qualified_units, 100), s.target_win_rate_pct
           ) as win_score,
           s.w_creative_roas, s.w_creative_win_rate, s.w_creative_hook_rate,
           s.w_creative_hold_rate, s.w_creative_outbound_ctr
    from b
    cross join s
  ),
  cs as (
    select c.*,
           round(private.safe_ratio(
             coalesce(c.w_creative_roas * c.roas_score, 0)
               + coalesce(c.w_creative_win_rate * c.win_score, 0)
               + coalesce(c.w_creative_hook_rate * c.hook_score, 0)
               + coalesce(c.w_creative_hold_rate * c.hold_score, 0)
               + coalesce(c.w_creative_outbound_ctr * c.ctr_score, 0),
             (case when c.roas_score is null then 0 else c.w_creative_roas end)
               + (case when c.win_score is null then 0 else c.w_creative_win_rate end)
               + (case when c.hook_score is null then 0 else c.w_creative_hook_rate end)
               + (case when c.hold_score is null then 0 else c.w_creative_hold_rate end)
               + (case when c.ctr_score is null then 0 else c.w_creative_outbound_ctr end)
           ), 2) as creative_score,
           null::numeric as operations_score   -- Section 7
    from c
  ),
  o as (
    select cs.*,
           case
             when cs.operations_score is null then cs.creative_score
             else round(s.creative_weight * cs.creative_score + s.operations_weight * cs.operations_score, 2)
           end as overall_score,
           case
             when cs.creative_score is null or cs.operations_score is null then null
             when cs.creative_score >= s.matrix_split_score and cs.operations_score >= s.matrix_split_score then 'a_player'
             when cs.creative_score >= s.matrix_split_score then 'slow_winner'
             when cs.operations_score >= s.matrix_split_score then 'fast_grinder'
             else 'at_risk'
           end as matrix_quadrant,
           cs.spend < s.min_spend_qualified                         as low_data_spend,
           cs.impressions < s.min_impressions_hook                  as low_data_hook,
           cs.video_3s_views < s.min_3s_views_hold                  as low_data_hold,
           cs.qualified_units < s.min_qualified_videos_for_tier     as low_data_tier,
           s.tier_excellent_score,
           s.tier_strong_score
    from cs
    cross join s
  ),
  t as (
    select o.*,
           (o.low_data_spend or o.low_data_hook or o.low_data_hold or o.low_data_tier) as is_low_data,
           case
             when o.low_data_tier then 'insufficient_data'
             when o.overall_score >= o.tier_excellent_score
                  and o.spend > 0 and o.purchase_value >= o.expected_purchase_value then 'excellent'
             when o.overall_score >= o.tier_strong_score
                  and o.spend > 0 and o.purchase_value >= o.breakeven_purchase_value then 'strong'
             else 'needs_coaching'
           end as tier
    from o
  )
  select t.editor_id,
         t.display_name,
         t.is_active,
         t.ads_count,
         t.spend,
         t.impressions,
         t.purchases,
         t.purchase_value,
         round(private.safe_ratio(t.purchase_value, t.spend), 4),
         round(private.safe_ratio(t.purchase_value, t.expected_purchase_value, 100), 2),
         round(private.safe_ratio(t.spend, t.purchases), 4),
         round(private.safe_ratio(t.video_3s_views, t.impressions, 100), 4),
         round(private.safe_ratio(t.thruplays, t.video_3s_views, 100), 4),
         round(private.safe_ratio(t.link_clicks, t.impressions, 100), 4),
         round(private.safe_ratio(t.add_to_cart, t.landing_page_views, 100), 4),
         round(private.safe_ratio(t.spend, t.link_clicks), 4),
         round(private.safe_ratio(t.spend, t.impressions, 1000), 4),
         t.total_units,
         t.qualified_units,
         t.winning_units,
         round(t.win_rate_raw, 2),
         t.winning_spend,
         t.low_data_spend,
         t.low_data_hook,
         t.low_data_hold,
         t.low_data_tier,
         t.is_low_data,
         t.creative_score,
         t.operations_score,
         t.overall_score,
         t.matrix_quadrant,
         t.tier,
         -- Low-data editors are listed but never ranked (§4.3, §6.1).
         case when not t.is_low_data then
           (rank() over (partition by t.is_low_data order by t.overall_score desc nulls last))::integer
         end
  from t;
$$;

-- -----------------------------------------------------------------------------
-- Team totals over DISTINCT ads (multi-editor ads counted once, §1.7).
-- -----------------------------------------------------------------------------
create function private.analytics_team_totals(
  p_workspace_id bigint,
  p_date_from    date,
  p_date_to      date,
  p_product_id   bigint,
  p_role         public.editor_role
)
returns jsonb
language sql
stable
set search_path = ''
as $$
  with ea as (
    select x.editor_id, x.ad_id
    from private.analytics_editor_ads(p_workspace_id, p_product_id, p_role, null) x
  ),
  m as (
    select x.*
    from private.analytics_ad_sums(
      p_workspace_id, p_date_from, p_date_to,
      array(select distinct ea.ad_id from ea)
    ) x
  ),
  t as (
    select count(*)::integer as ads_count,
           coalesce(sum(m.spend), 0) as spend,
           coalesce(sum(m.impressions), 0) as impressions,
           coalesce(sum(m.purchases), 0) as purchases,
           coalesce(sum(m.purchase_value), 0) as purchase_value,
           coalesce(sum(m.video_3s_views), 0) as video_3s_views,
           coalesce(sum(m.thruplays), 0) as thruplays,
           coalesce(sum(m.link_clicks), 0) as link_clicks,
           coalesce(sum(m.landing_page_views), 0) as landing_page_views,
           coalesce(sum(m.add_to_cart), 0) as add_to_cart
    from m
  )
  select jsonb_build_object(
    'ads_count', t.ads_count,
    'editors_count', (select count(distinct ea.editor_id) from ea join m on m.ad_id = ea.ad_id)::integer,
    'spend', t.spend,
    'impressions', t.impressions,
    'purchases', t.purchases,
    'purchase_value', t.purchase_value,
    'roas', round(private.safe_ratio(t.purchase_value, t.spend), 4),
    'cpa', round(private.safe_ratio(t.spend, t.purchases), 4),
    'hook_rate_pct', round(private.safe_ratio(t.video_3s_views, t.impressions, 100), 4),
    'hold_rate_pct', round(private.safe_ratio(t.thruplays, t.video_3s_views, 100), 4),
    'outbound_ctr_pct', round(private.safe_ratio(t.link_clicks, t.impressions, 100), 4),
    'lp_atc_rate_pct', round(private.safe_ratio(t.add_to_cart, t.landing_page_views, 100), 4),
    'outbound_cpc', round(private.safe_ratio(t.spend, t.link_clicks), 4),
    'cpm', round(private.safe_ratio(t.spend, t.impressions, 1000), 4)
  )
  from t;
$$;

-- An editor rollup row as JSON, with the low-data flags nested.
create function private.analytics_editor_json(p_row jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select (p_row - array['low_data_spend', 'low_data_hook', 'low_data_hold', 'low_data_tier'])
    || jsonb_build_object('low_data', jsonb_build_object(
         'spend', p_row -> 'low_data_spend',
         'hook', p_row -> 'low_data_hook',
         'hold', p_row -> 'low_data_hold',
         'tier', p_row -> 'low_data_tier'));
$$;

-- First day still inside the attribution-settling window (§6.4).
create function private.analytics_settling_since(p_workspace_id bigint)
returns date
language sql
stable
set search_path = ''
as $$
  select current_date - s.attribution_settling_days + 1
  from public.workspace_settings s
  where s.workspace_id = p_workspace_id;
$$;

-- =============================================================================
-- Public RPCs
-- =============================================================================

-- Owner/Admin scoreboard: every editor + distinct-ad team totals.
-- -----------------------------------------------------------------------------
-- The one currency of the money being summed. Looks at every matched ad
-- (after the filters) with spend or purchase value in the period, through
-- its campaign's Meta connection. NULL when no such ad exists. Raises 22023:
--   HINT unknown_currency  an ad account with no currency has money rows;
--   HINT mixed_currencies  more than one currency would be added together.
-- -----------------------------------------------------------------------------
create function private.analytics_currency(
  p_workspace_id bigint,
  p_date_from    date,
  p_date_to      date,
  p_product_id   bigint,
  p_role         public.editor_role,
  p_editor_id    bigint
)
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  v_currencies text[];
  v_unknown    boolean;
begin
  select array_agg(distinct cur.code) filter (where cur.code is not null),
         coalesce(bool_or(cur.code is null), false)
    into v_currencies, v_unknown
  from (
    select distinct x.ad_id
    from private.analytics_editor_ads(p_workspace_id, p_product_id, p_role, p_editor_id) x
  ) ea
  join public.ads a on a.id = ea.ad_id
  join public.campaigns c on c.id = a.campaign_id
  join public.meta_connections mc on mc.id = c.connection_id
  cross join lateral (select nullif(btrim(mc.currency), '') as code) cur
  where exists (
    select 1
    from public.ad_daily_metrics d
    where d.workspace_id = p_workspace_id
      and d.ad_id = ea.ad_id
      and d.date between p_date_from and p_date_to
      and (d.spend <> 0 or d.purchase_value <> 0)
  );

  if v_unknown then
    raise exception 'an ad account in this period has no currency'
      using errcode = '22023', hint = 'unknown_currency';
  end if;
  if coalesce(cardinality(v_currencies), 0) > 1 then
    raise exception 'this period mixes ad account currencies'
      using errcode = '22023', hint = 'mixed_currencies';
  end if;
  return v_currencies[1];
end;
$$;

-- -----------------------------------------------------------------------------
-- Editor-side currency check, which never raises: TRUE when every ad matched to
-- the editor with any delivery row in the period comes from ad accounts of
-- ONE known currency (or there is no such ad). It does not look at spend or
-- purchase value, so its answer can't change when money appears or goes.
-- -----------------------------------------------------------------------------
create function private.analytics_editor_currency_ok(
  p_workspace_id bigint,
  p_date_from    date,
  p_date_to      date,
  p_editor_id    bigint
)
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce(bool_and(cur.code is not null), true)
         and count(distinct cur.code) <= 1
  from (
    select distinct x.ad_id
    from private.analytics_editor_ads(p_workspace_id, null, null, p_editor_id) x
  ) ea
  join public.ads a on a.id = ea.ad_id
  join public.campaigns c on c.id = a.campaign_id
  join public.meta_connections mc on mc.id = c.connection_id
  cross join lateral (select nullif(btrim(mc.currency), '') as code) cur
  where exists (
    select 1
    from public.ad_daily_metrics d
    where d.workspace_id = p_workspace_id
      and d.ad_id = ea.ad_id
      and d.date between p_date_from and p_date_to
  );
$$;

create function public.get_owner_scoreboard(
  p_workspace_id bigint,
  p_date_from    date,
  p_date_to      date,
  p_product_id   bigint default null,
  p_role         public.editor_role default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_settling_since date;
  v_currency       text;
begin
  if not private.has_workspace_role(p_workspace_id, '{owner,admin}') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  perform private.analytics_check_period(p_date_from, p_date_to);
  v_currency := private.analytics_currency(p_workspace_id, p_date_from, p_date_to, p_product_id, p_role, null);
  v_settling_since := private.analytics_settling_since(p_workspace_id);

  return jsonb_build_object(
    'workspace_id', p_workspace_id,
    'date_from', p_date_from,
    'date_to', p_date_to,
    'product_id', p_product_id,
    'role', p_role,
    'currency', v_currency,
    'settling_since', v_settling_since,
    'attribution_settling', p_date_to >= v_settling_since,
    'team_totals', private.analytics_team_totals(p_workspace_id, p_date_from, p_date_to, p_product_id, p_role),
    'editors', coalesce((
      select jsonb_agg(
               private.analytics_editor_json(to_jsonb(r))
               order by r.rank nulls last, r.overall_score desc nulls last, r.display_name, r.editor_id)
      from private.analytics_editor_rollup(p_workspace_id, p_date_from, p_date_to, p_product_id, p_role, null) r
    ), '[]'::jsonb)
  );
end;
$$;

-- Owner/Admin: one editor's rollup + every creative unit they worked on.
create function public.get_owner_editor_detail(
  p_workspace_id bigint,
  p_editor_id    bigint,
  p_date_from    date,
  p_date_to      date,
  p_product_id   bigint default null,
  p_role         public.editor_role default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_settling_since date;
  v_currency       text;
  v_editor         jsonb;
begin
  if not private.has_workspace_role(p_workspace_id, '{owner,admin}') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  perform private.analytics_check_period(p_date_from, p_date_to);
  if not exists (
    select 1 from public.editors e where e.id = p_editor_id and e.workspace_id = p_workspace_id
  ) then
    raise exception 'editor % not found', p_editor_id using errcode = 'P0002';
  end if;
  -- Same scope as the scoreboard, since the rank compares this editor to the team.
  v_currency := private.analytics_currency(p_workspace_id, p_date_from, p_date_to, p_product_id, p_role, null);
  v_settling_since := private.analytics_settling_since(p_workspace_id);

  -- The editor's row of the team rollup, so rank matches the scoreboard.
  -- An editor missing from it (archived, no delivery) gets their own rollup.
  select private.analytics_editor_json(to_jsonb(r)) into v_editor
  from private.analytics_editor_rollup(p_workspace_id, p_date_from, p_date_to, p_product_id, p_role, null) r
  where r.editor_id = p_editor_id;
  if v_editor is null then
    select private.analytics_editor_json(to_jsonb(r)) into v_editor
    from private.analytics_editor_rollup(p_workspace_id, p_date_from, p_date_to, p_product_id, p_role, p_editor_id) r;
  end if;

  return jsonb_build_object(
    'workspace_id', p_workspace_id,
    'date_from', p_date_from,
    'date_to', p_date_to,
    'product_id', p_product_id,
    'role', p_role,
    'currency', v_currency,
    'settling_since', v_settling_since,
    'attribution_settling', p_date_to >= v_settling_since,
    'editor', v_editor,
    'units', coalesce((
      select jsonb_agg(
               jsonb_build_object(
                 'creative_unit_key', u.creative_unit_key,
                 'video_id', pa.video_id,
                 'thumbnail_url', (
                   select a.thumbnail_url
                   from unnest(u.ad_ids) with ordinality as x(id, ord)
                   join public.ads a on a.id = x.id
                   where a.thumbnail_url is not null
                   order by x.ord
                   limit 1),
                 'ad_name', pa.name,
                 'video_length_sec', u.video_length_sec,
                 'short_video_flag', coalesce(u.video_length_sec < 15, false),
                 'roles', to_jsonb(u.roles),
                 'products', (
                   select jsonb_agg(jsonb_build_object('product_id', p.id, 'name', p.name) order by p.id)
                   from public.products p
                   where p.id = any (u.product_ids)),
                 'ads', (
                   select jsonb_agg(jsonb_build_object(
                            'ad_id', a.id,
                            'meta_ad_id', a.meta_ad_id,
                            'name', a.name,
                            'effective_status', a.effective_status,
                            'campaign_id', a.campaign_id,
                            'campaign_name', c.name,
                            'ad_set_id', a.ad_set_id,
                            'ad_set_name', st.name) order by x.ord)
                   from unnest(u.ad_ids) with ordinality as x(id, ord)
                   join public.ads a on a.id = x.id
                   join public.campaigns c on c.id = a.campaign_id
                   join public.ad_sets st on st.id = a.ad_set_id),
                 'spend', u.spend,
                 'impressions', u.impressions,
                 'purchases', u.purchases,
                 'purchase_value', u.purchase_value,
                 'roas', round(private.safe_ratio(u.purchase_value, u.spend), 4),
                 'target_achievement_pct', round(private.safe_ratio(u.purchase_value, u.expected_purchase_value, 100), 2),
                 'cpa', round(private.safe_ratio(u.spend, u.purchases), 4),
                 'hook_rate_pct', round(private.safe_ratio(u.video_3s_views, u.impressions, 100), 4),
                 'hold_rate_pct', round(private.safe_ratio(u.thruplays, u.video_3s_views, 100), 4),
                 'outbound_ctr_pct', round(private.safe_ratio(u.link_clicks, u.impressions, 100), 4),
                 'lp_atc_rate_pct', round(private.safe_ratio(u.add_to_cart, u.landing_page_views, 100), 4),
                 'outbound_cpc', round(private.safe_ratio(u.spend, u.link_clicks), 4),
                 'cpm', round(private.safe_ratio(u.spend, u.impressions, 1000), 4),
                 'retention', jsonb_build_object(
                   'p25', jsonb_build_object(
                     'of_impressions_pct', round(private.safe_ratio(u.video_p25_views, u.impressions, 100), 4),
                     'of_3s_views_pct', round(private.safe_ratio(u.video_p25_views, u.video_3s_views, 100), 4)),
                   'p50', jsonb_build_object(
                     'of_impressions_pct', round(private.safe_ratio(u.video_p50_views, u.impressions, 100), 4),
                     'of_3s_views_pct', round(private.safe_ratio(u.video_p50_views, u.video_3s_views, 100), 4)),
                   'p75', jsonb_build_object(
                     'of_impressions_pct', round(private.safe_ratio(u.video_p75_views, u.impressions, 100), 4),
                     'of_3s_views_pct', round(private.safe_ratio(u.video_p75_views, u.video_3s_views, 100), 4)),
                   'p95', jsonb_build_object(
                     'of_impressions_pct', round(private.safe_ratio(u.video_p95_views, u.impressions, 100), 4),
                     'of_3s_views_pct', round(private.safe_ratio(u.video_p95_views, u.video_3s_views, 100), 4)),
                   'p100', jsonb_build_object(
                     'of_impressions_pct', round(private.safe_ratio(u.video_p100_views, u.impressions, 100), 4),
                     'of_3s_views_pct', round(private.safe_ratio(u.video_p100_views, u.video_3s_views, 100), 4))),
                 'avg_watch_time_sec', round(private.safe_ratio(u.watch_time_sec_total, u.video_plays), 3),
                 'quality_ranking', pa.quality_ranking,
                 'engagement_rate_ranking', pa.engagement_rate_ranking,
                 'conversion_rate_ranking', pa.conversion_rate_ranking,
                 'is_qualified', u.is_qualified,
                 'is_winner', u.is_winner,
                 'last_date', u.last_date,
                 'attribution_settling', u.last_date >= v_settling_since,
                 'diagnostic_tag', u.diagnostic_tag)
               order by u.spend desc, u.creative_unit_key)
      from private.analytics_units(p_workspace_id, p_date_from, p_date_to, p_product_id, p_role, p_editor_id) u
      join public.ads pa on pa.id = u.ad_ids[1]
    ), '[]'::jsonb)
  );
end;
$$;

-- The signed-in editor's own performance. Allow-listed, non-financial only.
create function public.get_my_editor_performance(
  p_workspace_id bigint,
  p_date_from    date,
  p_date_to      date
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user           uuid := (select auth.uid());
  v_editor_id      bigint;
  v_settling_since date;
  v_currency_ok    boolean;
  v_result         jsonb;
begin
  if v_user is null then
    raise exception 'must be signed in' using errcode = '42501';
  end if;

  -- The caller's own active editor row, while they are still a member.
  select e.id into v_editor_id
  from public.editors e
  join public.workspace_members m
    on m.workspace_id = e.workspace_id and m.user_id = e.user_id
  where e.workspace_id = p_workspace_id
    and e.user_id = v_user
    and e.is_active;
  if v_editor_id is null then
    raise exception 'no active editor profile in this workspace'
      using errcode = '42501', hint = 'no_editor_profile';
  end if;

  perform private.analytics_check_period(p_date_from, p_date_to);
  -- Never the throwing owner guard here: its answer moves with spend and
  -- purchase value, so the response itself would reveal money activity.
  -- When the editor's delivered ads don't share one known currency (checked
  -- without looking at money), the ROAS-based Win Rate and scores are NULL
  -- and every craft field is returned as usual. No error, no reason.
  v_currency_ok := private.analytics_editor_currency_ok(p_workspace_id, p_date_from, p_date_to, v_editor_id);
  v_settling_since := private.analytics_settling_since(p_workspace_id);

  select jsonb_build_object(
           'editor_id', r.editor_id,
           'display_name', r.display_name,
           'date_from', p_date_from,
           'date_to', p_date_to,
           'settling_since', v_settling_since,
           'attribution_settling', p_date_to >= v_settling_since,
           'hook_rate_pct', r.hook_rate_pct,
           'hold_rate_pct', r.hold_rate_pct,
           'win_rate_pct', case when v_currency_ok then r.win_rate_pct end,
           -- A plain count of the editor's creative units; it says nothing
           -- about spend. Qualified and winning counts are left out.
           'total_units', r.total_units,
           'creative_score', case when v_currency_ok then r.creative_score end,
           'operations_score', r.operations_score,
           'overall_score', case when v_currency_ok then r.overall_score end,
           -- Craft sample gates only (impressions, 3s views). No tier and no
           -- tier gate: both rest on ROAS thresholds and spend qualification.
           'low_data', jsonb_build_object(
             'hook', r.low_data_hook,
             'hold', r.low_data_hold),
           'videos', coalesce((
             select jsonb_agg(
                      jsonb_build_object(
                        'creative_unit_key', u.creative_unit_key,
                        'thumbnail_url', (
                          select a.thumbnail_url
                          -- Picked by reach, never by spend.
                          from unnest(u.ad_ids_by_impressions) with ordinality as x(id, ord)
                          join public.ads a on a.id = x.id
                          where a.thumbnail_url is not null
                          order by x.ord
                          limit 1),
                        'ad_name', pa.name,
                        'roles', to_jsonb(u.roles),
                        'hook_rate_pct', round(private.safe_ratio(u.video_3s_views, u.impressions, 100), 4),
                        'hold_rate_pct', round(private.safe_ratio(u.thruplays, u.video_3s_views, 100), 4),
                        'short_video_flag', coalesce(u.video_length_sec < 15, false),
                        'attribution_settling', u.last_date >= v_settling_since,
                        -- Craft-only tag: impressions, 3s views, hook, hold, CTR.
                        'diagnostic_tag', u.craft_tag)
                      -- Ordered by reach, not spend, so the order leaks nothing financial.
                      order by u.impressions desc, u.creative_unit_key)
             from private.analytics_units(p_workspace_id, p_date_from, p_date_to, null, null, v_editor_id) u
             join public.ads pa on pa.id = u.ad_ids_by_impressions[1]
           ), '[]'::jsonb))
    into v_result
  from private.analytics_editor_rollup(p_workspace_id, p_date_from, p_date_to, null, null, v_editor_id) r;

  return v_result;
end;
$$;

-- =============================================================================
-- Privileges
-- =============================================================================
revoke all on function
  private.safe_ratio(numeric, numeric, numeric),
  private.capped_score(numeric, numeric),
  private.analytics_check_period(date, date),
  private.analytics_editor_ads(bigint, bigint, public.editor_role, bigint),
  private.analytics_ad_sums(bigint, date, date, bigint[]),
  private.analytics_units(bigint, date, date, bigint, public.editor_role, bigint),
  private.analytics_editor_rollup(bigint, date, date, bigint, public.editor_role, bigint),
  private.analytics_team_totals(bigint, date, date, bigint, public.editor_role),
  private.analytics_editor_json(jsonb),
  private.analytics_currency(bigint, date, date, bigint, public.editor_role, bigint),
  private.analytics_editor_currency_ok(bigint, date, date, bigint),
  private.analytics_settling_since(bigint)
from public, anon, authenticated;

revoke all on function
  public.get_owner_scoreboard(bigint, date, date, bigint, public.editor_role),
  public.get_owner_editor_detail(bigint, bigint, date, date, bigint, public.editor_role),
  public.get_my_editor_performance(bigint, date, date)
from public, anon;
grant execute on function
  public.get_owner_scoreboard(bigint, date, date, bigint, public.editor_role),
  public.get_owner_editor_detail(bigint, bigint, date, date, bigint, public.editor_role),
  public.get_my_editor_performance(bigint, date, date)
to authenticated;
