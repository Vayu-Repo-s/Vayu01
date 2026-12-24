-- =============================================================================
-- Migration 10: editor self-submitted deliverables + editor-safe product options
--
--   1. briefs.source (admin_assigned | editor_submitted). An editor can hand
--      in a finished video that no admin assigned: it starts in
--      waiting_for_review, submitted at the moment it is created, never
--      accepted. Only public.submit_editor_brief creates such a row (source
--      has no client column grant); source never changes afterwards.
--   2. public.submit_editor_brief: the editor's own submission.
--   3. public.get_workspace_product_options: id, name, is_active of the
--      workspace's products for any active member. Never a financial field;
--      the products table stays Owner/Admin-only under RLS.
--   4. Operations fairness: self-submitted briefs have no accept step, so
--      they are outside Response Time (already: accepted_at IS NULL) and
--      Creation Time (new: its own divisor, created_briefs). Revision
--      metrics and Output Volume count them like any other brief.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. briefs.source
-- -----------------------------------------------------------------------------
create type public.brief_source as enum ('admin_assigned', 'editor_submitted');

alter table public.briefs
  add column source public.brief_source not null default 'admin_assigned';

comment on column public.briefs.source is
  'admin_assigned: created by an Owner/Admin and accepted by the editor. '
  'editor_submitted: handed in by the editor through submit_editor_brief, '
  'never accepted (accepted_at NULL), submitted at assigned_at. Never changes.';

-- A self-submitted brief skips assigned/in_progress, so accepted_at stays
-- NULL in every later status.
alter table public.briefs drop constraint briefs_status_timestamps;
alter table public.briefs add constraint briefs_status_timestamps check (
  case status
    when 'assigned' then
      accepted_at is null and first_submitted_at is null and last_submitted_at is null
      and approved_at is null and cancelled_at is null and drive_url is null and revision_count = 0
    when 'in_progress' then
      accepted_at is not null and first_submitted_at is null and last_submitted_at is null
      and approved_at is null and cancelled_at is null and drive_url is null and revision_count = 0
    when 'waiting_for_review' then
      (accepted_at is not null or source = 'editor_submitted')
      and first_submitted_at is not null and last_submitted_at is not null
      and approved_at is null and cancelled_at is null and drive_url is not null
    when 'revising' then
      (accepted_at is not null or source = 'editor_submitted')
      and first_submitted_at is not null and last_submitted_at is not null
      and approved_at is null and cancelled_at is null and drive_url is not null and revision_count >= 1
    when 'approved' then
      (accepted_at is not null or source = 'editor_submitted')
      and first_submitted_at is not null and last_submitted_at is not null
      and approved_at is not null and cancelled_at is null and drive_url is not null
    when 'cancelled' then
      cancelled_at is not null and approved_at is null
      -- Cancelled from any open state: the earlier steps' timestamps stay.
      and (first_submitted_at is null or accepted_at is not null or source = 'editor_submitted')
      and ((first_submitted_at is null) = (last_submitted_at is null))
  end
);

-- The shape of a self-submitted brief in every status.
alter table public.briefs add constraint briefs_editor_submitted_shape check (
  source <> 'editor_submitted'
  or (
    status not in ('assigned', 'in_progress')
    and accepted_at is null
    and first_submitted_at is not null
    and first_submitted_at = assigned_at
    and last_submitted_by is not null
    and drive_url is not null
  )
);

-- -----------------------------------------------------------------------------
-- Guards. The insert guard keeps its archive checks and adds the
-- editor_submitted rules, which hold for every writer (service_role too):
-- such a row is born waiting_for_review, submitted by its creator, who is
-- the active editor row's linked user (and the caller, when there is one).
-- -----------------------------------------------------------------------------
create or replace function private.briefs_guard_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  editor_active  boolean;
  editor_user    uuid;
  product_active boolean;
  caller         uuid := auth.uid();
begin
  if new.source = 'editor_submitted' then
    if new.status <> 'waiting_for_review'
       or new.revision_count <> 0
       or new.accepted_at is not null
       or new.first_submitted_at is distinct from new.assigned_at
       or new.last_submitted_at is distinct from new.assigned_at
       or new.last_submitted_by is null
       or new.created_by is distinct from new.last_submitted_by
       or (caller is not null and caller <> new.last_submitted_by)
    then
      raise exception 'a self-submitted brief starts waiting for review, submitted by its creator at creation'
        using errcode = 'check_violation', hint = 'brief_invalid_submission';
    end if;

    select e.is_active, e.user_id into editor_active, editor_user
    from public.editors e
    where e.id = new.editor_id and e.workspace_id = new.workspace_id
    for share;

    if editor_user is distinct from new.last_submitted_by then
      raise exception 'only the editor''s linked user can submit for them'
        using errcode = '42501', hint = 'brief_editor_only';
    end if;
  elsif not private.guard_may_check(new.workspace_id) then
    return new;  -- RLS rejects the write before anything is read
  else
    select e.is_active into editor_active
    from public.editors e
    where e.id = new.editor_id and e.workspace_id = new.workspace_id
    for share;
  end if;

  select p.is_active into product_active
  from public.products p
  where p.id = new.product_id and p.workspace_id = new.workspace_id
  for share;

  -- Missing rows are left to the composite FKs (23503).
  if editor_active is false then
    raise exception 'editor % is archived and cannot get a brief', new.editor_id
      using errcode = 'check_violation', hint = 'editor_archived';
  end if;
  if product_active is false then
    raise exception 'product % is archived and cannot get a brief', new.product_id
      using errcode = 'check_violation', hint = 'product_archived';
  end if;
  return new;
end;
$$;

-- As migration 20261219052038, with source in the immutable tuple.
create or replace function private.briefs_guard_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.status in ('approved', 'cancelled') then
    raise exception 'brief % is % and can no longer change', old.id, old.status
      using errcode = 'object_not_in_prerequisite_state', hint = 'brief_closed';
  end if;

  if (new.id, new.workspace_id, new.editor_id, new.product_id, new.role,
      new.assigned_at, new.created_by, new.created_at, new.source)
     is distinct from
     (old.id, old.workspace_id, old.editor_id, old.product_id, old.role,
      old.assigned_at, old.created_by, old.created_at, old.source)
  then
    raise exception 'a brief''s editor, product, role, source and assignment never change; cancel it and create a new one'
      using errcode = 'check_violation', hint = 'brief_immutable';
  end if;

  if new.status is distinct from old.status then
    if not (
      (old.status = 'assigned'           and new.status = 'in_progress')
      or (old.status = 'in_progress'     and new.status = 'waiting_for_review')
      or (old.status = 'waiting_for_review' and new.status in ('revising', 'approved'))
      or (old.status = 'revising'        and new.status = 'waiting_for_review')
      or new.status = 'cancelled'
    ) then
      raise exception 'a brief cannot go from % to %', old.status, new.status
        using errcode = 'object_not_in_prerequisite_state', hint = 'brief_invalid_transition';
    end if;
  elsif (new.accepted_at, new.first_submitted_at, new.last_submitted_at, new.last_submitted_by,
         new.approved_at, new.cancelled_at, new.drive_url, new.revision_count)
        is distinct from
        (old.accepted_at, old.first_submitted_at, old.last_submitted_at, old.last_submitted_by,
         old.approved_at, old.cancelled_at, old.drive_url, old.revision_count)
  then
    raise exception 'workflow fields change only with a status step'
      using errcode = 'object_not_in_prerequisite_state', hint = 'brief_invalid_transition';
  end if;

  new.updated_at := greatest(
    clock_timestamp(), old.updated_at, new.accepted_at, new.first_submitted_at,
    new.last_submitted_at, new.approved_at, new.cancelled_at);
  return new;
end;
$$;

-- -----------------------------------------------------------------------------
-- 2. public.submit_editor_brief
--   The signed-in editor hands in a finished video for one of the
--   workspace's active products. The row is created waiting_for_review;
--   from there an Owner/Admin approves, requests a revision or cancels it
--   through transition_brief, which still refuses self-approval.
--
--   Errors (HINT):
--     P0002 workspace_not_found     not signed in, or not a member
--     42501 brief_editor_only       no active editor row linked to the caller
--     P0002 product_not_found       no such product in this workspace
--     23514 product_archived        the product is archived
--     22023 invalid_title           title empty after trim or over 200 chars
--     23514 invalid_drive_url       drive_url is not an https:// link
--     22023 invalid_notes           notes over 5000 characters
--     22023 invalid_role            role missing
-- -----------------------------------------------------------------------------
create function public.submit_editor_brief(
  p_workspace_id bigint,
  p_product_id   bigint,
  p_role         public.editor_role,
  p_title        text,
  p_drive_url    text,
  p_notes        text default null
)
returns public.briefs
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user      uuid := auth.uid();
  v_editor_id bigint;
  v_active    boolean;
  v_title     text := btrim(p_title);
  v_drive_url text := btrim(p_drive_url);
  v_now       timestamptz;
  v_brief     public.briefs;
begin
  -- 1. Who the caller is. Nothing is read or locked for an outsider.
  if v_user is null or not exists (
    select 1 from public.workspace_members m
    where m.workspace_id = p_workspace_id and m.user_id = v_user
  ) then
    raise exception 'workspace % not found', p_workspace_id
      using errcode = 'P0002', hint = 'workspace_not_found';
  end if;

  select e.id into v_editor_id
  from public.editors e
  where e.workspace_id = p_workspace_id and e.user_id = v_user and e.is_active;
  if v_editor_id is null then
    raise exception 'only an active editor can submit a deliverable'
      using errcode = '42501', hint = 'brief_editor_only';
  end if;

  -- 2. Input.
  if p_role is null then
    raise exception 'role is required'
      using errcode = '22023', hint = 'invalid_role';
  end if;
  if v_title is null or char_length(v_title) not between 1 and 200 then
    raise exception 'title must be 1 to 200 characters'
      using errcode = '22023', hint = 'invalid_title';
  end if;
  if not coalesce(private.is_https_url(v_drive_url), false) then
    raise exception 'drive_url must be an https:// link'
      using errcode = 'check_violation', hint = 'invalid_drive_url';
  end if;
  if p_notes is not null and char_length(p_notes) > 5000 then
    raise exception 'notes can be at most 5000 characters'
      using errcode = '22023', hint = 'invalid_notes';
  end if;

  -- 3. The product (locked against a concurrent archive; the insert guard
  --    checks it again under the same lock).
  select p.is_active into v_active
  from public.products p
  where p.id = p_product_id and p.workspace_id = p_workspace_id
  for share;
  if not found then
    raise exception 'product % not found', p_product_id
      using errcode = 'P0002', hint = 'product_not_found';
  end if;
  if not v_active then
    raise exception 'product % is archived and cannot get a brief', p_product_id
      using errcode = 'check_violation', hint = 'product_archived';
  end if;

  -- 4. The row: assigned, first and last submitted at one instant.
  v_now := clock_timestamp();
  insert into public.briefs (
    workspace_id, editor_id, product_id, role, title, notes, source, status,
    assigned_at, first_submitted_at, last_submitted_at, last_submitted_by,
    drive_url, created_by)
  values (
    p_workspace_id, v_editor_id, p_product_id, p_role, v_title, p_notes,
    'editor_submitted', 'waiting_for_review',
    v_now, v_now, v_now, v_user,
    v_drive_url, v_user)
  returning * into v_brief;

  return v_brief;
end;
$$;

comment on function public.submit_editor_brief(bigint, bigint, public.editor_role, text, text, text) is
  'The signed-in editor hands in a finished video (source editor_submitted, waiting_for_review). Returns the briefs row.';

-- -----------------------------------------------------------------------------
-- 3. public.get_workspace_product_options
--   Product names for pickers, for any member. Only id, name and is_active:
--   ROAS and CPA targets stay behind the Owner/Admin-only products RLS.
-- -----------------------------------------------------------------------------
create function public.get_workspace_product_options(p_workspace_id bigint)
returns table (id bigint, name text, is_active boolean)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or not exists (
    select 1 from public.workspace_members m
    where m.workspace_id = p_workspace_id and m.user_id = auth.uid()
  ) then
    raise exception 'workspace % not found', p_workspace_id
      using errcode = 'P0002', hint = 'workspace_not_found';
  end if;

  return query
    select p.id, p.name, p.is_active
    from public.products p
    where p.workspace_id = p_workspace_id
    order by p.name, p.id;
end;
$$;

comment on function public.get_workspace_product_options(bigint) is
  'id, name, is_active of the workspace''s products for any member, ordered by name. Never a financial field.';

-- -----------------------------------------------------------------------------
-- 4. Operations: Creation Time = first submission − acceptance, so it is
--    averaged over the approved briefs that were accepted (created_briefs).
--    A self-submitted brief has no acceptance and never counts as 0 hours.
--    Everything else is as migration 20261219052038. The return type
--    changes, so the function is dropped and created again (the rollup is
--    a SQL function resolved at run time, and is recreated below).
-- -----------------------------------------------------------------------------
drop function private.analytics_ops(bigint, date, date, bigint, public.editor_role, bigint);

create function private.analytics_ops(
  p_workspace_id bigint,
  p_date_from    date,
  p_date_to      date,
  p_product_id   bigint,
  p_role         public.editor_role,
  p_editor_id    bigint
)
returns table (
  editor_id            bigint,
  completed_briefs     integer,
  created_briefs       integer,
  revision_rounds      integer,
  first_pass_briefs    integer,
  briefs_with_due_date integer,
  on_time_briefs       integer,
  creation_hours       numeric,
  revision_hours       numeric,
  responded_briefs     integer,
  response_hours       numeric
)
language sql
stable
set search_path = ''
as $$
  with b as (
    select b.id, b.editor_id, b.accepted_at, b.first_submitted_at,
           b.last_submitted_at, b.due_at
    from public.briefs b
    where b.workspace_id = p_workspace_id
      and b.status = 'approved'
      and b.approved_at >= (p_date_from::timestamp at time zone 'UTC')
      and b.approved_at <  ((p_date_to + 1)::timestamp at time zone 'UTC')
      and (p_product_id is null or b.product_id = p_product_id)
      and (p_role is null or b.role = p_role)
      and (p_editor_id is null or b.editor_id = p_editor_id)
  ),
  r as (
    select rv.brief_id,
           count(*)::integer as rounds,
           sum(extract(epoch from (rv.submitted_at - rv.requested_at)) / 3600) as hours
    from public.brief_revisions rv
    where rv.brief_id in (select b.id from b)
    group by rv.brief_id
  ),
  done as (
    select b.editor_id,
           count(*)::integer as completed_briefs,
           (count(*) filter (where b.accepted_at is not null))::integer as created_briefs,
           coalesce(sum(r.rounds), 0)::integer as revision_rounds,
           (count(*) filter (where r.rounds is null))::integer as first_pass_briefs,
           (count(*) filter (where b.due_at is not null))::integer as briefs_with_due_date,
           -- Delivered = the approved (final) cut was submitted by the due time.
           (count(*) filter (where b.due_at is not null and b.last_submitted_at <= b.due_at))::integer
             as on_time_briefs,
           sum(extract(epoch from (b.first_submitted_at - b.accepted_at)) / 3600)
             filter (where b.accepted_at is not null) as creation_hours,
           coalesce(sum(r.hours), 0) as revision_hours
    from b
    left join r on r.brief_id = b.id
    group by b.editor_id
  ),
  resp as (
    -- Self-submitted briefs are never accepted, so never in this cohort.
    select a.editor_id,
           count(*)::integer as responded_briefs,
           sum(extract(epoch from (a.accepted_at - a.assigned_at)) / 3600) as response_hours
    from public.briefs a
    where a.workspace_id = p_workspace_id
      and a.assigned_at >= (p_date_from::timestamp at time zone 'UTC')
      and a.assigned_at <  ((p_date_to + 1)::timestamp at time zone 'UTC')
      and a.status <> 'cancelled'
      and a.accepted_at is not null
      and (p_product_id is null or a.product_id = p_product_id)
      and (p_role is null or a.role = p_role)
      and (p_editor_id is null or a.editor_id = p_editor_id)
    group by a.editor_id
  )
  select coalesce(done.editor_id, resp.editor_id),
         coalesce(done.completed_briefs, 0),
         coalesce(done.created_briefs, 0),
         coalesce(done.revision_rounds, 0),
         coalesce(done.first_pass_briefs, 0),
         coalesce(done.briefs_with_due_date, 0),
         coalesce(done.on_time_briefs, 0),
         done.creation_hours,
         done.revision_hours,
         coalesce(resp.responded_briefs, 0),
         resp.response_hours
  from done
  full join resp on resp.editor_id = done.editor_id;
$$;

-- -----------------------------------------------------------------------------
-- The rollup: as migration 20261220153950, except avg_creation_hours divides
-- by created_briefs (accepted, approved briefs) instead of completed_briefs.
-- Same return type; its plpgsql callers resolve it at run time.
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
           coalesce(ops.created_briefs, 0) as created_briefs,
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
           private.safe_ratio(b.creation_hours, b.created_briefs) as avg_creation_raw,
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
-- Privileges
--   source has no client insert/update grant (the column grants of
--   migration 20261219052038 are unchanged), so only submit_editor_brief
--   creates an editor_submitted row.
-- -----------------------------------------------------------------------------
revoke all on function private.briefs_guard_insert() from public, anon, authenticated;
revoke all on function private.briefs_guard_update() from public, anon, authenticated;
revoke all on function private.analytics_ops(bigint, date, date, bigint, public.editor_role, bigint)
  from public, anon, authenticated;
revoke all on function private.analytics_editor_rollup(bigint, date, date, bigint, public.editor_role, bigint)
  from public, anon, authenticated;

revoke all on function
  public.submit_editor_brief(bigint, bigint, public.editor_role, text, text, text)
from public, anon, service_role;
grant execute on function
  public.submit_editor_brief(bigint, bigint, public.editor_role, text, text, text)
to authenticated;

revoke all on function public.get_workspace_product_options(bigint) from public, anon, service_role;
grant execute on function public.get_workspace_product_options(bigint) to authenticated;
