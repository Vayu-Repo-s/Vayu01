-- Resolve all three labels from the representative ad after ranking each creative.
create or replace function public.get_workspace_leaderboard(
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
  submissions as (
    -- One row per brief. Subsequent reviews and revisions do not change first submission.
    select b.editor_id, count(*)::integer as submitted_videos
    from public.briefs b
    where b.workspace_id = p_workspace_id
      and (p_role is null or b.role = p_role)
      and b.first_submitted_at >= (p_date_from::timestamp at time zone 'UTC')
      and b.first_submitted_at < ((p_date_to + 1)::timestamp at time zone 'UTC')
    group by b.editor_id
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
           coalesce(sub.submitted_videos, 0) as submitted_videos,
           r.approved_videos,
           case when r.currency_ok then r.winning_units end as winning_creatives,
           case when r.currency_ok then r.qualified_units end as qualified_creatives,
           case when r.currency_ok then r.win_rate_pct end as win_rate_pct,
           r.low_data_hook,
           r.low_data_hold,
           (not r.currency_ok or r.low_data_tier) as low_data_qualified
    from r
    left join submissions sub on sub.editor_id = r.editor_id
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
             'submitted_videos', k.submitted_videos,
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
             'ad_set_name', aset.name,
             'campaign_name', camp.name,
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
  join public.ads pa on pa.id = t.ad_ids_by_impressions[1] and pa.workspace_id = p_workspace_id
  left join public.ad_sets aset on aset.id = pa.ad_set_id and aset.workspace_id = p_workspace_id
  left join public.campaigns camp on camp.id = pa.campaign_id and camp.workspace_id = p_workspace_id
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
