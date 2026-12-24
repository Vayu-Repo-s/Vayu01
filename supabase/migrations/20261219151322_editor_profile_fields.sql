-- =============================================================================
-- Migration 6: editor profile fields for the Split Editor Card.
--
-- public.editors gains:
--   level       'editor' | 'intern' (enum public.editor_level), default 'editor'
--   avatar_url  optional https:// link (private.is_https_url, as brief links)
--   notes       optional profile note for the Owner/Admin, at most 500 chars
--
-- level and avatar_url are added to the three analytics RPCs so one call
-- renders the card:
--   get_owner_scoreboard / get_owner_editor_detail (through
--   private.analytics_editor_json) and get_my_editor_performance.
-- notes is never returned by an analytics RPC.
--
-- Privacy of notes: editors_select (migration 20261218131626) lets an active
-- editor read their own editors row, and Postgres RLS is row-level, so an
-- editor CAN read the notes on their own profile through PostgREST. notes is
-- therefore profile metadata (WhatsApp handle, timezone, specialty), never
-- financial and never anything that must be hidden from that editor. The
-- API only returns it on the Owner/Admin editors routes.
-- =============================================================================

create type public.editor_level as enum ('editor', 'intern');

alter table public.editors
  add column level      public.editor_level not null default 'editor',
  add column avatar_url text,
  add column notes      text;

-- NOT VALID would skip existing rows; every existing value is NULL, so the
-- full check is instant and keeps the constraints validated.
alter table public.editors
  add constraint editors_avatar_url_https
    check (avatar_url is null or private.is_https_url(avatar_url)),
  add constraint editors_notes_length
    check (notes is null or char_length(notes) <= 500);

comment on column public.editors.level is
  'editor or intern; shown on the editor card.';
comment on column public.editors.avatar_url is
  'Optional https:// avatar link (private.is_https_url).';
comment on column public.editors.notes is
  'Profile metadata for Owner/Admin (contact, specialty). The editor can read it on their own row: never put financial or private remarks here. Not returned by the analytics RPCs.';

-- -----------------------------------------------------------------------------
-- Owner/Admin rollup JSON: as in migration 20261219052038, plus the editor's
-- level and avatar_url (looked up by editor_id). Now STABLE, since it reads
-- public.editors. Only the SECURITY DEFINER owner RPCs call it.
-- -----------------------------------------------------------------------------
create or replace function private.analytics_editor_json(p_row jsonb)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select (p_row - array[
            'low_data_spend', 'low_data_hook', 'low_data_hold', 'low_data_tier',
            'completed_briefs', 'avg_revisions', 'first_pass_approval_rate_pct',
            'avg_response_hours', 'avg_creation_hours', 'avg_revision_hours',
            'on_time_delivery_rate_pct'])
    || jsonb_build_object(
         'low_data', jsonb_build_object(
           'spend', p_row -> 'low_data_spend',
           'hook', p_row -> 'low_data_hook',
           'hold', p_row -> 'low_data_hold',
           'tier', p_row -> 'low_data_tier'),
         'operations', private.analytics_operations_json(p_row),
         'level', e.level,
         'avatar_url', e.avatar_url)
  from (select (p_row ->> 'editor_id')::bigint as editor_id) k
  left join public.editors e on e.id = k.editor_id;
$$;

-- -----------------------------------------------------------------------------
-- The signed-in editor's own performance: as in migration 20261219052038,
-- plus their own level and avatar_url. Still no notes and no financial field.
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
           'creative_score', case when v_currency_ok then r.creative_score end,
           'operations_score', r.operations_score,
           'overall_score', case when v_currency_ok then r.overall_score else r.operations_score end,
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
  join public.editors e on e.id = r.editor_id;

  return v_result;
end;
$$;

-- create or replace keeps the existing privileges (EXECUTE revoked from
-- public/anon/authenticated on the private helper; granted to authenticated
-- on the public RPC); restated so this migration stands on its own.
revoke all on function private.analytics_editor_json(jsonb) from public, anon, authenticated;
revoke all on function public.get_my_editor_performance(bigint, date, date) from public, anon;
grant execute on function public.get_my_editor_performance(bigint, date, date) to authenticated;
