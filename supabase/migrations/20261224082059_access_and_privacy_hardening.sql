-- Migration 27: access and privacy hardening.
--   1. An archived editor loses the workspace, not only their own numbers.
--   2. A workspace always keeps an owner; members can be removed.
--   3. Billing rows are read by the server only.
--   4. Editor-facing scores leave ROAS out, so it can't be worked out from them.

-- -----------------------------------------------------------------------------
-- 1. Archived editors
-- -----------------------------------------------------------------------------
-- The caller's memberships that count. An editor whose linked profile is
-- archived has none there; one without a profile yet, and an Owner or Admin
-- whose own profile is archived, keep theirs. Every membership check of the
-- caller goes through this function.
create function private.my_memberships()
returns table (workspace_id bigint, role public.workspace_role)
language sql
stable
security definer
set search_path to ''
as $$
  select m.workspace_id, m.role
  from public.workspace_members m
  where m.user_id = (select auth.uid())
    and (m.role <> 'editor' or not exists (
      select 1
      from public.editors e
      where e.workspace_id = m.workspace_id
        and e.user_id = m.user_id
        and not e.is_active));
$$;
revoke all on function private.my_memberships() from public, anon, authenticated, service_role;

create or replace function private.user_workspace_ids()
returns setof bigint
language sql
stable
security definer
set search_path to ''
as $$
  select m.workspace_id from private.my_memberships() m;
$$;

create or replace function private.workspace_ids_with_role(p_roles public.workspace_role[])
returns setof bigint
language sql
stable
security definer
set search_path to ''
as $$
  select m.workspace_id from private.my_memberships() m where m.role = any (p_roles);
$$;

create or replace function private.has_workspace_role(p_workspace_id bigint, p_roles public.workspace_role[])
returns boolean
language sql
stable
security definer
set search_path to ''
as $$
  select exists (
    select 1
    from private.my_memberships() m
    where m.workspace_id = p_workspace_id and m.role = any (p_roles)
  );
$$;

-- The API reads this row to authorise a request, so an archived editor gets
-- the same 404 there as an outsider.
alter policy workspace_members_select on public.workspace_members
  using (
    (user_id = (select auth.uid()) and workspace_id in (select private.user_workspace_ids()))
    or workspace_id in (select private.workspace_ids_with_role('{owner,admin}'))
  );

-- These read workspace_members themselves; only that check changes.
create or replace function public.get_creative_library_editors(p_workspace_id bigint)
 RETURNS TABLE(editor_id bigint, display_name text, avatar_url text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
as $$
begin
  if (select auth.uid()) is null then
    raise exception 'must be signed in' using errcode = '42501';
  end if;
  if not exists (
    select 1 from private.my_memberships() m where m.workspace_id = p_workspace_id
  ) then
    raise exception 'workspace not found' using errcode = 'P0002', hint = 'workspace_not_found';
  end if;

  return query
    select e.id, e.display_name, e.avatar_url
    from public.editors e
    where e.workspace_id = p_workspace_id and e.is_active
    order by lower(e.display_name), e.id;
end;
$$;

create or replace function public.get_workspace_product_options(p_workspace_id bigint)
 RETURNS TABLE(id bigint, name text, is_active boolean)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
as $$
begin
  if not exists (
    select 1 from private.my_memberships() m where m.workspace_id = p_workspace_id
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

create or replace function public.get_creative_library_items(p_workspace_id bigint, p_date_from date, p_date_to date, p_search text DEFAULT NULL::text, p_tag_option_ids bigint[] DEFAULT NULL::bigint[], p_editor_id bigint DEFAULT NULL::bigint, p_limit integer DEFAULT 500, p_offset integer DEFAULT 0)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
as $$
declare
  v_user       uuid := (select auth.uid());
  v_role       public.workspace_role;
  v_is_manager boolean;
  v_search     text := nullif(lower(btrim(p_search)), '');
  v_total      bigint;
  v_items      jsonb;
begin
  if v_user is null then
    raise exception 'must be signed in' using errcode = '42501';
  end if;
  select m.role into v_role
  from private.my_memberships() m
  where m.workspace_id = p_workspace_id;
  if v_role is null then
    raise exception 'workspace not found' using errcode = 'P0002', hint = 'workspace_not_found';
  end if;
  v_is_manager := v_role in ('owner', 'admin');
  perform private.analytics_check_period(p_date_from, p_date_to);
  if p_limit is null or p_limit not between 1 and 1000 or p_offset is null or p_offset < 0 then
    raise exception 'invalid page' using errcode = '22023', hint = 'invalid_page';
  end if;

  with ed as materialized (
    -- One row per (ad, editor): several roles never repeat an editor.
    select r.ad_id, r.editor_id, e.display_name, e.avatar_url, array_agg(r.role order by r.role) as roles
    from private.resolved_ad_assignments() r
    join public.editors e on e.id = r.editor_id and e.workspace_id = p_workspace_id
    where r.workspace_id = p_workspace_id
    group by r.ad_id, r.editor_id, e.display_name, e.avatar_url
  ),
  pr as materialized (
    select r.ad_id, string_agg(distinct p.name, ', ' order by p.name) as product_name
    from private.resolved_ad_assignments() r
    join public.products p on p.id = r.product_id and p.workspace_id = p_workspace_id
    where r.workspace_id = p_workspace_id and v_is_manager
    group by r.ad_id
  ),
  wanted as (
    -- Unknown options fall into group 0, which no ad can match.
    select coalesce(o.group_id, 0) as group_id, array_agg(x.id) as option_ids
    from unnest(p_tag_option_ids) as x(id)
    left join public.creative_tag_options o on o.id = x.id and o.workspace_id = p_workspace_id
    group by coalesce(o.group_id, 0)
  ),
  matched as materialized (
    select a.id, a.name, coalesce(a.effective_status, a.status) as status, a.thumbnail_url, a.video_id,
           a.creative_unit_key, c.name as campaign_name, s.name as ad_set_name, pr.product_name,
           nullif(btrim(mc.currency), '') as currency
    from public.ads a
    join public.campaigns c on c.id = a.campaign_id
    join public.ad_sets s on s.id = a.ad_set_id
    join public.meta_connections mc on mc.id = c.connection_id
    left join pr on pr.ad_id = a.id
    where a.workspace_id = p_workspace_id
      and (p_editor_id is null
           or exists (select 1 from ed where ed.ad_id = a.id and ed.editor_id = p_editor_id))
      and (v_search is null
           or strpos(lower(a.name), v_search) > 0
           or exists (select 1 from ed where ed.ad_id = a.id and strpos(lower(ed.display_name), v_search) > 0)
           or (v_is_manager and (strpos(lower(c.name), v_search) > 0
                                 or strpos(lower(s.name), v_search) > 0
                                 or strpos(lower(pr.product_name), v_search) > 0)))
      and not exists (
        select 1 from wanted w
        where not exists (
          select 1 from public.creative_ad_tags t
          where t.ad_id = a.id and t.tag_option_id = any (w.option_ids)))
  ),
  sums as materialized (
    select x.*
    from private.analytics_ad_sums(p_workspace_id, p_date_from, p_date_to, array(select m.id from matched m)) x
  ),
  page as (
    select m.*,
           coalesce(x.impressions, 0) as impressions, x.video_3s_views, x.thruplays, x.link_clicks,
           coalesce(x.spend, 0) as spend, x.purchases, coalesce(x.purchase_value, 0) as purchase_value,
           row_number() over (order by coalesce(x.impressions, 0) desc, m.id desc) as ord
    from matched m
    left join sums x on x.ad_id = m.id
    order by ord
    limit p_limit offset p_offset
  )
  select (select count(*) from matched),
         coalesce(jsonb_agg(
           jsonb_build_object(
             'ad_id', p.id,
             'name', p.name,
             'status', p.status,
             'thumbnail_url', p.thumbnail_url,
             'video_id', p.video_id,
             'creative_unit_key', p.creative_unit_key,
             'editors', coalesce((
               select jsonb_agg(jsonb_build_object(
                        'editor_id', ed.editor_id, 'display_name', ed.display_name,
                        'avatar_url', ed.avatar_url, 'roles', to_jsonb(ed.roles))
                      order by ed.display_name, ed.editor_id)
               from ed where ed.ad_id = p.id), '[]'::jsonb),
             'impressions', p.impressions,
             'thumbstop_rate', round(private.safe_ratio(p.video_3s_views, p.impressions, 100), 4),
             'hold_rate', round(private.safe_ratio(p.thruplays, p.video_3s_views, 100), 4),
             'ctr', round(private.safe_ratio(p.link_clicks, p.impressions, 100), 4),
             'tag_option_ids', coalesce((
               select jsonb_agg(t.tag_option_id order by t.tag_option_id)
               from public.creative_ad_tags t where t.ad_id = p.id), '[]'::jsonb),
             'cells', coalesce((
               select jsonb_object_agg(v.column_id::text, v.value)
               from public.creative_library_cell_values v where v.ad_id = p.id), '{}'::jsonb))
           || case when v_is_manager then
             jsonb_build_object(
               'campaign_name', p.campaign_name,
               'ad_set_name', p.ad_set_name,
               'product_name', p.product_name,
               'spend', p.spend,
               'revenue', p.purchase_value,
               'roas', round(private.safe_ratio(p.purchase_value, p.spend), 4),
               'cpa', round(private.safe_ratio(p.spend, p.purchases), 4),
               'currency', p.currency)
             else '{}'::jsonb end
           order by p.ord), '[]'::jsonb)
    into v_total, v_items
  from page p;

  return jsonb_build_object(
    'role', v_role,
    'date_from', p_date_from,
    'date_to', p_date_to,
    'total', v_total,
    'items', v_items);
end;
$$;

create or replace function public.get_workspace_billing(p_workspace_id bigint)
 RETURNS TABLE(access text, can_manage boolean, billed boolean, status text, trial_ends_at timestamp with time zone, current_period_end timestamp with time zone, cancel_at_period_end boolean, has_portal boolean, billed_in_other_workspace boolean)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
as $$
#variable_conflict use_column
declare
  v_role   public.workspace_role;
  v_row    public.workspace_billing;
  v_billed boolean;
  v_live   boolean;
begin
  select m.role into v_role
  from private.my_memberships() m
  where m.workspace_id = p_workspace_id;
  if not found then
    raise exception 'workspace not found' using errcode = 'P0002', hint = 'workspace_not_found';
  end if;

  select e.* into v_row from private.effective_billing(p_workspace_id) e;
  v_billed := found;
  v_live   := not v_billed or private.billing_is_live(v_row);
  access   := case when v_live then 'full' else 'paused' end;

  if v_role in ('owner', 'admin') then
    can_manage := true;
    billed     := v_billed;
    -- Its trial or subscription lives on, and is managed in, another workspace.
    billed_in_other_workspace := v_billed and v_row.workspace_id <> p_workspace_id;
    -- The portal shows its customer's cards and invoices: for the payer only,
    -- while still an owner, and never an old customer of a covered workspace.
    has_portal := v_role = 'owner' and not billed_in_other_workspace and exists (
      select 1 from public.workspace_billing b
      where b.workspace_id = p_workspace_id
        and b.dodo_customer_id is not null
        and b.dodo_payer_user_id = (select auth.uid()));
    cancel_at_period_end := v_billed and v_row.cancel_at_period_end;
    if v_billed then
      -- Nothing rewrites the row when a trial runs out.
      status := case when v_row.status = 'trialing' and not v_live then 'expired' else v_row.status end;
      trial_ends_at      := v_row.trial_ends_at;
      current_period_end := v_row.current_period_end;
    end if;
  end if;
  return next;
end;
$$;

-- -----------------------------------------------------------------------------
-- 2. Members: the last owner stays, and a member can be removed
-- -----------------------------------------------------------------------------
create function private.lock_workspace_owners(p_workspace_id bigint)
returns void
language sql
volatile
set search_path to ''
as $$
  select pg_advisory_xact_lock(hashtextextended('workspace_owners:' || p_workspace_id::text, 0));
$$;

-- Applies to every role. Deleting the workspace takes its owners with it;
-- deleting an account that is the only owner of one is refused.
create function private.workspace_members_keep_owner()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  if exists (select 1 from public.workspaces w where w.id = old.workspace_id) then
    -- Two owners removed at once wait here, and the second one sees the first.
    perform private.lock_workspace_owners(old.workspace_id);
    if not exists (
      select 1
      from public.workspace_members m
      where m.workspace_id = old.workspace_id and m.role = 'owner' and m.user_id <> old.user_id
    ) then
      raise exception 'a workspace needs at least one owner'
        using errcode = '23514', hint = 'last_owner_required';
    end if;
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

create trigger workspace_members_keep_owner_on_delete
  before delete on public.workspace_members
  for each row when (old.role = 'owner')
  execute function private.workspace_members_keep_owner();
create trigger workspace_members_keep_owner_on_update
  before update on public.workspace_members
  for each row when (old.role = 'owner' and (new.role <> 'owner' or new.workspace_id <> old.workspace_id))
  execute function private.workspace_members_keep_owner();

-- The editor profile and its history stay, linked to nobody, however the
-- membership ends. A link left behind would block the person from coming back.
create function private.workspace_members_unlink_editor()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  update public.editors e
     set user_id = null
   where e.workspace_id = old.workspace_id and e.user_id = old.user_id;
  return null;
end;
$$;
create trigger workspace_members_unlink_editor
  after delete on public.workspace_members
  for each row execute function private.workspace_members_unlink_editor();

revoke all on function
  private.lock_workspace_owners(bigint),
  private.workspace_members_keep_owner(),
  private.workspace_members_unlink_editor()
from public, anon, authenticated, service_role;
-- Row triggers don't see a TRUNCATE.
revoke truncate on public.workspace_members from anon, authenticated;

-- An Owner removes anyone but the last Owner; an Admin removes editors only.
-- Whoever pays for the plan this workspace runs on stays until it has ended:
-- only they can open the billing portal.
create function public.remove_workspace_member(p_workspace_id bigint, p_user_id uuid)
returns table (user_id uuid, role public.workspace_role, unlinked_editor_id bigint)
language plpgsql
security definer
set search_path to ''
as $$
#variable_conflict use_column
declare
  v_caller public.workspace_role;
  v_role   public.workspace_role;
  v_editor bigint;
  v_pays   boolean;
begin
  if (select auth.uid()) is null then
    raise exception 'must be signed in' using errcode = '42501';
  end if;
  select m.role into v_caller from private.my_memberships() m where m.workspace_id = p_workspace_id;
  if v_caller is null then
    raise exception 'workspace not found' using errcode = 'P0002', hint = 'workspace_not_found';
  end if;
  if v_caller = 'editor' then
    raise exception 'only owners and admins can remove members' using errcode = '42501', hint = 'member_manager_only';
  end if;

  -- The row first, then the owners' lock: the order a plain DELETE takes them in.
  select m.role into v_role
  from public.workspace_members m
  where m.workspace_id = p_workspace_id and m.user_id = p_user_id
  for update;
  if not found then
    raise exception 'member not found' using errcode = 'P0002', hint = 'member_not_found';
  end if;
  perform private.lock_workspace_owners(p_workspace_id);

  -- Read again: the caller may have been removed or demoted meanwhile.
  if not private.has_workspace_role(p_workspace_id, '{owner,admin}') then
    raise exception 'workspace not found' using errcode = 'P0002', hint = 'workspace_not_found';
  end if;
  if v_role <> 'editor' and not private.has_workspace_role(p_workspace_id, '{owner}') then
    raise exception 'only an owner can remove an owner or admin' using errcode = '42501', hint = 'member_owner_only';
  end if;

  select e.id into v_editor
  from public.editors e
  where e.workspace_id = p_workspace_id and e.user_id = p_user_id;
  -- The workspace's own plan, or the one of another workspace that covers it.
  -- Read before the delete, which can end that cover.
  select exists (
    select 1
    from (select b.* from public.workspace_billing b where b.workspace_id = p_workspace_id
          union all
          select e.* from private.effective_billing(p_workspace_id) e) plan
    where plan.dodo_payer_user_id = p_user_id
      and (plan.status in ('active', 'past_due')
           or (plan.status = 'cancelled' and plan.current_period_end > now()))
  ) into v_pays;

  -- The triggers above refuse the last owner and unlink the profile.
  delete from public.workspace_members m
  where m.workspace_id = p_workspace_id and m.user_id = p_user_id;
  -- After the delete, so an only owner isn't told to cancel a plan first and
  -- then refused anyway. The error undoes the delete.
  if v_pays then
    raise exception 'this member pays for the running plan'
      using errcode = '23514', hint = 'active_billing_payer';
  end if;

  return query select p_user_id, v_role, v_editor;
end;
$$;
revoke all on function public.remove_workspace_member(bigint, uuid) from public, anon, service_role;
grant execute on function public.remove_workspace_member(bigint, uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- 3. Billing rows
-- -----------------------------------------------------------------------------
-- Members read get_workspace_billing; the payer's Dodo ids are for the server.
drop policy workspace_billing_select on public.workspace_billing;
revoke select on public.workspace_billing from authenticated;

-- -----------------------------------------------------------------------------
-- 4. Editor-facing scores without ROAS
-- -----------------------------------------------------------------------------
-- A new output column needs a new function; its callers look it up by name.
drop function private.analytics_editor_rollup(bigint, date, date, bigint, public.editor_role, bigint);
create function private.analytics_editor_rollup(p_workspace_id bigint, p_date_from date, p_date_to date, p_product_id bigint, p_role editor_role, p_editor_id bigint)
 RETURNS TABLE(editor_id bigint, display_name text, is_active boolean, ads_count integer, spend numeric, impressions numeric, purchases numeric, purchase_value numeric, editor_roas numeric, target_achievement_pct numeric, cpa numeric, hook_rate_pct numeric, hold_rate_pct numeric, outbound_ctr_pct numeric, lp_atc_rate_pct numeric, outbound_cpc numeric, cpm numeric, total_units integer, qualified_units integer, winning_units integer, win_rate_pct numeric, winning_spend numeric, low_data_spend boolean, low_data_hook boolean, low_data_hold boolean, low_data_tier boolean, is_low_data boolean, completed_briefs integer, avg_revisions numeric, first_pass_approval_rate_pct numeric, avg_response_hours numeric, avg_creation_hours numeric, avg_revision_hours numeric, on_time_delivery_rate_pct numeric, approved_videos integer, creative_score numeric, operations_score numeric, volume_score numeric, overall_score numeric, matrix_quadrant text, tier text, rank integer, craft_score numeric)
 LANGUAGE sql
 STABLE
 SET search_path TO ''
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
           -- The same without its ROAS part: the only creative score an editor
           -- may see. Next to the rates they also see, creative_score gives
           -- away ROAS as a share of its target.
           round(private.safe_ratio(
             coalesce(sc.w_creative_win_rate * sc.win_score, 0)
               + coalesce(sc.w_creative_hook_rate * sc.hook_score, 0)
               + coalesce(sc.w_creative_hold_rate * sc.hold_score, 0)
               + coalesce(sc.w_creative_outbound_ctr * sc.ctr_score, 0),
             (case when sc.win_score is null then 0 else sc.w_creative_win_rate end)
               + (case when sc.hook_score is null then 0 else sc.w_creative_hook_rate end)
               + (case when sc.hold_score is null then 0 else sc.w_creative_hold_rate end)
               + (case when sc.ctr_score is null then 0 else sc.w_creative_outbound_ctr end)
           ), 2) as craft_score,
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
         end,
         t.craft_score
  from t;
$$;
revoke all on function private.analytics_editor_rollup(bigint, date, date, bigint, public.editor_role, bigint)
from public, anon, authenticated, service_role;

create or replace function public.get_workspace_leaderboard(p_workspace_id bigint, p_date_from date, p_date_to date, p_role editor_role DEFAULT NULL::editor_role)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
as $$
declare
  v_user           uuid := (select auth.uid());
  v_role           public.workspace_role;
  v_sees_roas      boolean;
  v_settling_since date;
  v_editors        jsonb;
  v_creatives      jsonb;
  v_listed         bigint[];
  v_currency_ok    bigint[];
begin
  if v_user is null then
    raise exception 'must be signed in' using errcode = '42501';
  end if;
  select m.role into v_role
  from private.my_memberships() m
  where m.workspace_id = p_workspace_id;
  if v_role is null then
    raise exception 'workspace not found' using errcode = 'P0002', hint = 'workspace_not_found';
  end if;
  -- An editor's scores, ranks and top 10 leave ROAS out: with the rates and
  -- the other scores shown here, a score that used it could be solved for it.
  v_sees_roas := v_role in ('owner', 'admin');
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
           c.creative_score,
           r.operations_score,
           r.volume_score,
           private.analytics_overall(
             c.creative_score, r.operations_score, r.volume_score,
             s.creative_weight, s.operations_weight, s.volume_weight) as overall_score,
           coalesce(sub.submitted_videos, 0) as submitted_videos,
           r.approved_videos,
           case when r.currency_ok then r.winning_units end as winning_creatives,
           case when r.currency_ok then r.qualified_units end as qualified_creatives,
           case when r.currency_ok then r.win_rate_pct end as win_rate_pct,
           r.low_data_hook,
           r.low_data_hold,
           (not r.currency_ok or r.low_data_tier) as low_data_qualified
    from r
    cross join lateral (
      select case
        when not r.currency_ok then null
        when v_sees_roas then r.creative_score
        else r.craft_score
      end as creative_score
    ) c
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
           case when v_sees_roas and u.currency_ok then private.capped_score(u.purchase_value, u.expected_purchase_value) end as roas_part,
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

create or replace function public.get_my_editor_performance(p_workspace_id bigint, p_date_from date, p_date_to date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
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
           -- Without ROAS, which the rates above would let the editor solve for.
           'creative_score', case when v_currency_ok then r.craft_score end,
           'operations_score', r.operations_score,
           'volume_score', r.volume_score,
           'overall_score', private.analytics_overall(
             case when v_currency_ok then r.craft_score end, r.operations_score, r.volume_score,
             s.creative_weight, s.operations_weight, s.volume_weight),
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

-- The Owner/Admin payload keeps its keys: craft_score is for editors.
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
            'on_time_delivery_rate_pct', 'craft_score'])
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
