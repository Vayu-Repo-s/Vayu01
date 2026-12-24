-- =============================================================================
-- Migration 9: Output Volume score, 60/25/15 Overall Score and the
-- editor-first workspace leaderboard (docs/evaluation-rules.md §3.4, §4.1, §6.5).
--
--   1. workspace_settings: volume_weight (default 0.150), new Overall
--      defaults 0.600 / 0.250 / 0.150 and a three-way sum CHECK. Rows still at
--      the old default pair (0.700, 0.300) move to the new defaults; rows an
--      owner customised keep their pair with volume_weight = 0, so their
--      Overall Score does not change. target_weekly_approved_videos
--      (default 10, NULL = no volume target).
--   2. editors.weekly_output_target: optional per-editor override.
--   3. private.analytics_volume + the rollup rebuilt with approved_videos
--      and volume_score; Overall re-normalises the configured weights over
--      the components that have a value (private.analytics_overall).
--   4. get_my_editor_performance: volume_score and approved_videos.
--   5. public.get_workspace_leaderboard: any active member; scores, counts
--      and craft rates only, never a financial field.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Workspace settings
-- -----------------------------------------------------------------------------
alter table public.workspace_settings
  drop constraint workspace_settings_overall_weights_sum;

alter table public.workspace_settings
  add column volume_weight numeric(4,3) not null default 0
    check (volume_weight between 0 and 1),
  add column target_weekly_approved_videos numeric(6,2) default 10
    check (target_weekly_approved_videos is null or target_weekly_approved_videos > 0);

-- Untouched rows (still the old starter pair) take the new starter weights.
-- Customised rows keep their pair and get volume_weight = 0 (the column
-- default above), so the three weights still add up to 1.
update public.workspace_settings
   set creative_weight = 0.600, operations_weight = 0.250, volume_weight = 0.150
 where creative_weight = 0.700 and operations_weight = 0.300;

alter table public.workspace_settings
  alter column creative_weight   set default 0.600,
  alter column operations_weight set default 0.250,
  alter column volume_weight     set default 0.150;

-- numeric(4,3) sums are exact; round() keeps the rule readable if a scale
-- ever changes.
alter table public.workspace_settings
  add constraint workspace_settings_overall_weights_sum check (
    round((creative_weight + operations_weight + volume_weight) * 1000) = 1000
  );

comment on column public.workspace_settings.volume_weight is
  'Weight of the Output Volume score in the Overall Score (§4.1).';
comment on column public.workspace_settings.target_weekly_approved_videos is
  'Approved videos expected per editor per 7 days (§3.4). NULL: no Output Volume score.';

-- -----------------------------------------------------------------------------
-- 2. Per-editor weekly output target
-- -----------------------------------------------------------------------------
alter table public.editors
  add column weekly_output_target numeric(6,2)
    check (weekly_output_target is null or weekly_output_target > 0);

comment on column public.editors.weekly_output_target is
  'Approved videos expected per 7 days for this editor; NULL uses workspace_settings.target_weekly_approved_videos.';

-- -----------------------------------------------------------------------------
-- 3a. Output Volume inputs per editor (§3.4). Same product / role / editor
-- filters as analytics_ops. Over the inclusive UTC period:
--   approved_videos  distinct briefs approved in the period (a brief is one
--                    video however many revisions or ads it has);
--   eligible_briefs  distinct briefs that were work for the period: approved
--                    in it, or assigned in it and neither cancelled nor
--                    waiting for the reviewer. Waiting on review is the
--                    reviewer's queue, so it never lowers the editor's score.
-- -----------------------------------------------------------------------------
create function private.analytics_volume(
  p_workspace_id bigint,
  p_date_from    date,
  p_date_to      date,
  p_product_id   bigint,
  p_role         public.editor_role,
  p_editor_id    bigint
)
returns table (
  editor_id       bigint,
  approved_videos integer,
  eligible_briefs integer
)
language sql
stable
set search_path = ''
as $$
  with p as (
    select (p_date_from::timestamp at time zone 'UTC') as starts,
           ((p_date_to + 1)::timestamp at time zone 'UTC') as ends
  ),
  b as (
    select b.id,
           b.editor_id,
           (b.status = 'approved' and b.approved_at >= p.starts and b.approved_at < p.ends) as approved_in_period,
           (b.assigned_at >= p.starts and b.assigned_at < p.ends
             and b.status not in ('cancelled', 'waiting_for_review')) as assigned_open
    from public.briefs b
    cross join p
    where b.workspace_id = p_workspace_id
      and (p_product_id is null or b.product_id = p_product_id)
      and (p_role is null or b.role = p_role)
      and (p_editor_id is null or b.editor_id = p_editor_id)
  )
  select b.editor_id,
         (count(distinct b.id) filter (where b.approved_in_period))::integer,
         (count(distinct b.id) filter (where b.approved_in_period or b.assigned_open))::integer
  from b
  where b.approved_in_period or b.assigned_open
  group by b.editor_id;
$$;

-- -----------------------------------------------------------------------------
-- 3b. Overall Score (§4.1): the configured weights re-normalised over the
-- components that have a value. NULL when none has one, or when the weights
-- of those that do add up to 0.
-- -----------------------------------------------------------------------------
create function private.analytics_overall(
  p_creative          numeric,
  p_operations        numeric,
  p_volume            numeric,
  p_creative_weight   numeric,
  p_operations_weight numeric,
  p_volume_weight     numeric
)
returns numeric
language sql
immutable
set search_path = ''
as $$
  select round(private.safe_ratio(
           coalesce(p_creative_weight * p_creative, 0)
             + coalesce(p_operations_weight * p_operations, 0)
             + coalesce(p_volume_weight * p_volume, 0),
           (case when p_creative is null then 0 else p_creative_weight end)
             + (case when p_operations is null then 0 else p_operations_weight end)
             + (case when p_volume is null then 0 else p_volume_weight end)
         ), 2);
$$;

-- -----------------------------------------------------------------------------
-- 3c. The per-editor rollup: as in migration 20261219052038, plus
--   - approved_videos and volume_score (§3.4):
--       weekly target    = editors.weekly_output_target
--                          ?? workspace_settings.target_weekly_approved_videos
--       prorated target  = weekly target x (inclusive days / 7)
--       effective target = LEAST(prorated target, eligible_briefs)
--       volume_score     = min(100, 100 x approved_videos / effective target),
--                          NULL when there is no target or the effective
--                          target is 0 (no eligible brief): never 0 for
--                          lack of assigned work;
--   - Overall through private.analytics_overall (three components);
--   - editors with eligible briefs in the period are listed too.
-- The return type changes, so the function is dropped and created again.
-- -----------------------------------------------------------------------------
drop function private.analytics_editor_rollup(bigint, date, date, bigint, public.editor_role, bigint);

create function private.analytics_editor_rollup(
  p_workspace_id bigint,
  p_date_from    date,
  p_date_to      date,
  p_product_id   bigint,
  p_role         public.editor_role,
  p_editor_id    bigint
)
returns table (
  editor_id                    bigint,
  display_name                 text,
  is_active                    boolean,
  ads_count                    integer,
  spend                        numeric,
  impressions                  numeric,
  purchases                    numeric,
  purchase_value               numeric,
  editor_roas                  numeric,
  target_achievement_pct       numeric,
  cpa                          numeric,
  hook_rate_pct                numeric,
  hold_rate_pct                numeric,
  outbound_ctr_pct             numeric,
  lp_atc_rate_pct              numeric,
  outbound_cpc                 numeric,
  cpm                          numeric,
  total_units                  integer,
  qualified_units              integer,
  winning_units                integer,
  win_rate_pct                 numeric,
  winning_spend                numeric,
  low_data_spend               boolean,
  low_data_hook                boolean,
  low_data_hold                boolean,
  low_data_tier                boolean,
  is_low_data                  boolean,
  completed_briefs             integer,
  avg_revisions                numeric,
  first_pass_approval_rate_pct numeric,
  avg_response_hours           numeric,
  avg_creation_hours           numeric,
  avg_revision_hours           numeric,
  on_time_delivery_rate_pct    numeric,
  approved_videos              integer,
  creative_score               numeric,
  operations_score             numeric,
  volume_score                 numeric,
  overall_score                numeric,
  matrix_quadrant              text,
  tier                         text,
  rank                         integer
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
  ops as (
    select x.*
    from private.analytics_ops(p_workspace_id, p_date_from, p_date_to, p_product_id, p_role, p_editor_id) x
  ),
  vol as (
    select x.*
    from private.analytics_volume(p_workspace_id, p_date_from, p_date_to, p_product_id, p_role, p_editor_id) x
  ),
  b as (
    select e.id as editor_id,
           e.display_name,
           e.is_active,
           e.weekly_output_target,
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
           coalesce(agg.winning_spend, 0) as winning_spend,
           coalesce(ops.completed_briefs, 0) as completed_briefs,
           coalesce(ops.revision_rounds, 0) as revision_rounds,
           coalesce(ops.first_pass_briefs, 0) as first_pass_briefs,
           coalesce(ops.briefs_with_due_date, 0) as briefs_with_due_date,
           coalesce(ops.on_time_briefs, 0) as on_time_briefs,
           ops.creation_hours,
           ops.revision_hours,
           coalesce(ops.responded_briefs, 0) as responded_briefs,
           ops.response_hours,
           coalesce(vol.approved_videos, 0) as approved_videos,
           coalesce(vol.eligible_briefs, 0) as eligible_briefs
    from public.editors e
    left join agg on agg.editor_id = e.id
    left join ops on ops.editor_id = e.id
    left join vol on vol.editor_id = e.id
    where e.workspace_id = p_workspace_id
      and (p_editor_id is null or e.id = p_editor_id)
      and (e.is_active or agg.editor_id is not null or ops.editor_id is not null
           or vol.editor_id is not null or p_editor_id is not null)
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
           s.w_creative_hold_rate, s.w_creative_outbound_ctr,
           -- Operations (§3.1). NULL on a zero denominator.
           private.safe_ratio(b.revision_rounds, b.completed_briefs) as avg_revisions_raw,
           private.safe_ratio(b.first_pass_briefs, b.completed_briefs, 100) as first_pass_raw,
           private.safe_ratio(b.response_hours, b.responded_briefs) as avg_response_raw,
           private.safe_ratio(b.creation_hours, b.completed_briefs) as avg_creation_raw,
           private.safe_ratio(b.revision_hours, b.revision_rounds) as avg_revision_raw,
           private.safe_ratio(b.on_time_briefs, b.briefs_with_due_date, 100) as on_time_raw,
           s.w_ops_creation_time, s.w_ops_revisions, s.w_ops_revision_time, s.w_ops_response_time,
           s.target_avg_revisions, s.target_response_hours, s.target_creation_hours, s.target_revision_hours,
           -- Output Volume (§3.4): the prorated target, capped by the work
           -- the editor actually had. NULL without a target (LEAST ignores
           -- NULLs, so the CASE is needed).
           case when coalesce(b.weekly_output_target, s.target_weekly_approved_videos) is not null then
             least(
               coalesce(b.weekly_output_target, s.target_weekly_approved_videos)
                 * ((p_date_to - p_date_from + 1) / 7.0),
               b.eligible_briefs
             )
           end as volume_target
    from b
    cross join s
  ),
  sc as (
    select c.*,
           private.inverse_score(c.avg_creation_raw, c.target_creation_hours) as ops_creation_score,
           private.inverse_score(c.avg_revisions_raw, c.target_avg_revisions) as ops_revisions_score,
           private.inverse_score(c.avg_revision_raw, c.target_revision_hours) as ops_revision_time_score,
           private.inverse_score(c.avg_response_raw, c.target_response_hours) as ops_response_score
    from c
  ),
  cs as (
    select sc.*,
           round(private.safe_ratio(
             coalesce(sc.w_creative_roas * sc.roas_score, 0)
               + coalesce(sc.w_creative_win_rate * sc.win_score, 0)
               + coalesce(sc.w_creative_hook_rate * sc.hook_score, 0)
               + coalesce(sc.w_creative_hold_rate * sc.hold_score, 0)
               + coalesce(sc.w_creative_outbound_ctr * sc.ctr_score, 0),
             (case when sc.roas_score is null then 0 else sc.w_creative_roas end)
               + (case when sc.win_score is null then 0 else sc.w_creative_win_rate end)
               + (case when sc.hook_score is null then 0 else sc.w_creative_hook_rate end)
               + (case when sc.hold_score is null then 0 else sc.w_creative_hold_rate end)
               + (case when sc.ctr_score is null then 0 else sc.w_creative_outbound_ctr end)
           ), 2) as creative_score,
           -- §3.3, re-normalised over the components with data (unchanged).
           round(private.safe_ratio(
               coalesce(sc.w_ops_creation_time * sc.ops_creation_score, 0)
                 + coalesce(sc.w_ops_revisions * sc.ops_revisions_score, 0)
                 + coalesce(sc.w_ops_revision_time * sc.ops_revision_time_score, 0)
                 + coalesce(sc.w_ops_response_time * sc.ops_response_score, 0),
               (case when sc.ops_creation_score is null then 0 else sc.w_ops_creation_time end)
                 + (case when sc.ops_revisions_score is null then 0 else sc.w_ops_revisions end)
                 + (case when sc.ops_revision_time_score is null then 0 else sc.w_ops_revision_time end)
                 + (case when sc.ops_response_score is null then 0 else sc.w_ops_response_time end)
           ), 2) as operations_score,
           case when sc.volume_target > 0 then
             round(least(100, 100 * sc.approved_videos / sc.volume_target), 2)
           end as volume_score
    from sc
  ),
  o as (
    select cs.*,
           private.analytics_overall(
             cs.creative_score, cs.operations_score, cs.volume_score,
             s.creative_weight, s.operations_weight, s.volume_weight
           ) as overall_score,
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
         t.completed_briefs,
         round(t.avg_revisions_raw, 4),
         round(t.first_pass_raw, 2),
         round(t.avg_response_raw, 2),
         round(t.avg_creation_raw, 2),
         round(t.avg_revision_raw, 2),
         round(t.on_time_raw, 2),
         t.approved_videos,
         t.creative_score,
         t.operations_score,
         t.volume_score,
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
-- 4. The signed-in editor's own performance: as in migration
-- 20261219151322, plus volume_score and approved_videos (brief counts, no
-- financial input). When their ads don't share one known currency, Creative
-- is NULL and Overall is re-normalised over Operations and Volume only, the
-- same value the leaderboard shows for them.
-- -----------------------------------------------------------------------------
create or replace function public.get_my_editor_performance(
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
  v_currency_ok := private.analytics_editor_currency_ok(p_workspace_id, p_date_from, p_date_to, v_editor_id);
  v_settling_since := private.analytics_settling_since(p_workspace_id);

  select jsonb_build_object(
           'editor_id', r.editor_id,
           'display_name', r.display_name,
           -- Profile card fields. Never notes: those are Owner/Admin metadata.
           'level', e.level,
           'avatar_url', e.avatar_url,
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
           -- Distinct briefs approved in the period (§3.4).
           'approved_videos', r.approved_videos,
           'creative_score', case when v_currency_ok then r.creative_score end,
           'operations_score', r.operations_score,
           'volume_score', r.volume_score,
           'overall_score', case
             when v_currency_ok then r.overall_score
             else private.analytics_overall(
               null, r.operations_score, r.volume_score,
               s.creative_weight, s.operations_weight, s.volume_weight)
           end,
           -- Workflow timings and counts only: nothing here reads money.
           'operations', private.analytics_operations_json(to_jsonb(r)),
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
  from private.analytics_editor_rollup(p_workspace_id, p_date_from, p_date_to, null, null, v_editor_id) r
  join public.editors e on e.id = r.editor_id
  cross join public.workspace_settings s
  where s.workspace_id = p_workspace_id;

  return v_result;
end;
$$;

-- -----------------------------------------------------------------------------
-- 5. The workspace leaderboard (§6.5): every active member, editors included.
--
-- editors: every ACTIVE editor of the workspace (archived editors are left
--   out). Scores as in the rollup with the role filter applied. For an
--   editor whose delivered ads don't share one known currency (the same
--   check as get_my_editor_performance), creative_score, win_rate_pct and
--   the winning / qualified counts are NULL, low_data.qualified is true and
--   Overall is re-normalised over Operations and Volume.
--   Order: overall_score DESC NULLS LAST, creative_score DESC NULLS LAST,
--   approved_videos DESC, display_name, editor_id. rank is competition rank
--   (1, 1, 3) over (overall, creative, approved_videos); equal on all three
--   share a rank. An editor with a NULL Overall has rank NULL and sorts last.
--
-- top_creatives: the 10 best (editor, creative unit) pairs in the period.
--   creative_score = 40% ROAS target achievement + 25% Hook + 20% Hold +
--   15% Outbound CTR, each min(actual / target x 100, 100) against the
--   effective (product ?? workspace) targets and re-normalised over the
--   parts that have a value. The ROAS part is left out (and is_winner is
--   false) for an editor failing the currency check. low_data = below a
--   hook / hold sample gate, under the spend qualification gate, or the
--   editor failing the currency check (the spend gate can't be trusted).
--   Order: low_data (qualified first), creative_score DESC NULLS LAST,
--   impressions DESC, unit key, editor_id. A unit two editors worked on is
--   listed once per editor, with that editor's first role (full, hook,
--   body, cta order).
--
-- Never returns spend, revenue, purchases, ROAS, CPA, currency, tier,
-- quadrant or notes. Not a member (or unknown workspace): P0002.
-- -----------------------------------------------------------------------------
create function public.get_workspace_leaderboard(
  p_workspace_id bigint,
  p_date_from    date,
  p_date_to      date,
  p_role         public.editor_role default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user           uuid := (select auth.uid());
  v_settling_since date;
  v_editors        jsonb;
  v_creatives      jsonb;
  v_listed         bigint[];
  v_currency_ok    bigint[];
begin
  if v_user is null then
    raise exception 'must be signed in' using errcode = '42501';
  end if;
  if not private.has_workspace_role(p_workspace_id, '{owner,admin,editor}') then
    raise exception 'workspace not found' using errcode = 'P0002', hint = 'workspace_not_found';
  end if;
  perform private.analytics_check_period(p_date_from, p_date_to);
  v_settling_since := private.analytics_settling_since(p_workspace_id);

  with s as (
    select ws.*
    from public.workspace_settings ws
    where ws.workspace_id = p_workspace_id
  ),
  r as (
    select r.*,
           private.analytics_editor_currency_ok(p_workspace_id, p_date_from, p_date_to, r.editor_id) as currency_ok
    from private.analytics_editor_rollup(p_workspace_id, p_date_from, p_date_to, null, p_role, null) r
    where r.is_active
  ),
  g as (
    select r.editor_id,
           r.display_name,
           e.level,
           e.avatar_url,
           coalesce(e.user_id = v_user, false) as is_viewer,
           r.currency_ok,
           case when r.currency_ok then r.creative_score end as creative_score,
           r.operations_score,
           r.volume_score,
           case
             when r.currency_ok then r.overall_score
             else private.analytics_overall(
               null, r.operations_score, r.volume_score,
               s.creative_weight, s.operations_weight, s.volume_weight)
           end as overall_score,
           r.approved_videos,
           case when r.currency_ok then r.winning_units end as winning_creatives,
           case when r.currency_ok then r.qualified_units end as qualified_creatives,
           case when r.currency_ok then r.win_rate_pct end as win_rate_pct,
           r.low_data_hook,
           r.low_data_hold,
           (not r.currency_ok or r.low_data_tier) as low_data_qualified
    from r
    join public.editors e on e.id = r.editor_id
    cross join s
  ),
  k as (
    select g.*,
           case when g.overall_score is not null then
             (rank() over (order by g.overall_score desc nulls last,
                                    g.creative_score desc nulls last,
                                    g.approved_videos desc))::integer
           end as rank
    from g
  )
  select coalesce(jsonb_agg(
           jsonb_build_object(
             'rank', k.rank,
             'editor_id', k.editor_id,
             'display_name', k.display_name,
             'level', k.level,
             'avatar_url', k.avatar_url,
             'is_viewer', k.is_viewer,
             'overall_score', k.overall_score,
             'creative_score', k.creative_score,
             'operations_score', k.operations_score,
             'volume_score', k.volume_score,
             'approved_videos', k.approved_videos,
             'winning_creatives', k.winning_creatives,
             'qualified_creatives', k.qualified_creatives,
             'win_rate_pct', k.win_rate_pct,
             'low_data', jsonb_build_object(
               'hook', k.low_data_hook,
               'hold', k.low_data_hold,
               'qualified', k.low_data_qualified))
           order by k.overall_score desc nulls last,
                    k.creative_score desc nulls last,
                    k.approved_videos desc,
                    k.display_name,
                    k.editor_id), '[]'::jsonb),
         coalesce(array_agg(k.editor_id), '{}'),
         coalesce(array_agg(k.editor_id) filter (where k.currency_ok), '{}')
    into v_editors, v_listed, v_currency_ok
  from k;

  with u as (
    select u.*,
           (u.editor_id = any (v_currency_ok)) as currency_ok,
           (u.craft_tag = 'low_data' or not (u.editor_id = any (v_currency_ok)) or not u.is_qualified) as low_data
    from private.analytics_units(p_workspace_id, p_date_from, p_date_to, null, p_role, null) u
    -- Only the editors listed above (active ones).
    where u.editor_id = any (v_listed)
  ),
  sc as (
    select u.*,
           case when u.currency_ok then private.capped_score(u.purchase_value, u.expected_purchase_value) end as roas_part,
           private.capped_score(u.video_3s_views, u.expected_3s_views) as hook_part,
           private.capped_score(u.thruplays, u.expected_thruplays) as hold_part,
           private.capped_score(u.link_clicks, u.expected_link_clicks) as ctr_part
    from u
  ),
  scored as (
    select sc.*,
           round(private.safe_ratio(
             coalesce(0.40 * sc.roas_part, 0)
               + coalesce(0.25 * sc.hook_part, 0)
               + coalesce(0.20 * sc.hold_part, 0)
               + coalesce(0.15 * sc.ctr_part, 0),
             (case when sc.roas_part is null then 0 else 0.40 end)
               + (case when sc.hook_part is null then 0 else 0.25 end)
               + (case when sc.hold_part is null then 0 else 0.20 end)
               + (case when sc.ctr_part is null then 0 else 0.15 end)
           ), 2) as creative_score
    from sc
  ),
  top as (
    select scored.*,
           (row_number() over (order by scored.low_data,
                                        scored.creative_score desc nulls last,
                                        scored.impressions desc,
                                        scored.creative_unit_key,
                                        scored.editor_id))::integer as rank
    from scored
  )
  select coalesce(jsonb_agg(
           jsonb_build_object(
             'rank', t.rank,
             'unit_key', t.creative_unit_key,
             'title', pa.name,
             'thumbnail_url', (
               select a.thumbnail_url
               -- Picked by reach, never by spend.
               from unnest(t.ad_ids_by_impressions) with ordinality as x(id, ord)
               join public.ads a on a.id = x.id
               where a.thumbnail_url is not null
               order by x.ord
               limit 1),
             'editor_id', t.editor_id,
             'editor_name', e.display_name,
             'editor_avatar_url', e.avatar_url,
             'role', t.roles[1],
             'creative_score', t.creative_score,
             'hook_rate_pct', round(private.safe_ratio(t.video_3s_views, t.impressions, 100), 4),
             'hold_rate_pct', round(private.safe_ratio(t.thruplays, t.video_3s_views, 100), 4),
             'outbound_ctr_pct', round(private.safe_ratio(t.link_clicks, t.impressions, 100), 4),
             'is_short_video', coalesce(t.video_length_sec < 15, false),
             'low_data', t.low_data,
             'is_winner', t.currency_ok and t.is_winner)
           order by t.rank), '[]'::jsonb)
    into v_creatives
  from top t
  join public.ads pa on pa.id = t.ad_ids_by_impressions[1]
  join public.editors e on e.id = t.editor_id
  where t.rank <= 10;

  return jsonb_build_object(
    'date_from', p_date_from,
    'date_to', p_date_to,
    'role', p_role,
    'attribution_settling', coalesce(p_date_to >= v_settling_since, false),
    'editors', v_editors,
    'top_creatives', v_creatives
  );
end;
$$;

-- -----------------------------------------------------------------------------
-- Privileges
-- -----------------------------------------------------------------------------
revoke all on function private.analytics_volume(bigint, date, date, bigint, public.editor_role, bigint)
  from public, anon, authenticated;
revoke all on function private.analytics_overall(numeric, numeric, numeric, numeric, numeric, numeric)
  from public, anon, authenticated;
revoke all on function private.analytics_editor_rollup(bigint, date, date, bigint, public.editor_role, bigint)
  from public, anon, authenticated;
revoke all on function public.get_my_editor_performance(bigint, date, date) from public, anon;
grant execute on function public.get_my_editor_performance(bigint, date, date) to authenticated;
revoke all on function public.get_workspace_leaderboard(bigint, date, date, public.editor_role) from public, anon;
grant execute on function public.get_workspace_leaderboard(bigint, date, date, public.editor_role) to authenticated;
