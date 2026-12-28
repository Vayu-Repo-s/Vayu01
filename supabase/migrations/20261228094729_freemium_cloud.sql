-- Free workspaces have no trial. Only a promo or a live paid period grants Cloud.
revoke execute on function public.set_meta_token(bigint, text, timestamptz) from public, anon, authenticated;

update public.workspace_billing
set status = case when status = 'trialing' then 'expired' else status end,
    trial_started_at = null, trial_ends_at = null
where trial_source = 'standard' and trial_ends_at is not null;

-- Remember first creation independently of trial claims, including after
-- workspace deletion. Deleting the account clears this marker.
create table private.workspace_creators (
  user_id uuid primary key references auth.users(id) on delete cascade
);
alter table private.workspace_creators enable row level security;
revoke all on private.workspace_creators from public, anon, authenticated, service_role;
insert into private.workspace_creators
select distinct created_by from public.workspaces where created_by is not null;

-- Legacy workspaces without a billing row must also be able to check out.
insert into public.workspace_billing (workspace_id, billing_owner_id, status)
select w.id, m.user_id, 'expired'
from public.workspaces w
cross join lateral (
  select user_id from public.workspace_members
  where workspace_id = w.id and role = 'owner'
  order by (user_id = w.created_by) desc, user_id limit 1
) m
on conflict (workspace_id) do nothing;

create or replace function private.billing_is_live(p_row public.workspace_billing)
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce(
    (p_row.trial_source = 'promo' and p_row.trial_ends_at > now())
    or p_row.status = 'active'
    or (p_row.status in ('past_due', 'cancelled') and p_row.current_period_end > now()),
    false);
$$;

create or replace function public.create_self_serve_workspace(p_user_id uuid, p_name text, p_promo_code text default null)
returns table (workspace_id bigint, trial_ends_at timestamptz, access text)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_name   text := btrim(p_name);
  v_now    timestamptz := now();
  v_first  boolean;
  v_id     bigint;
  v_invite private.promo_invites;
  v_status text;
begin
  if v_name is null or char_length(v_name) not between 1 and 120 then
    raise exception 'a workspace name is 1 to 120 characters'
      using errcode = '22023', hint = 'invalid_workspace_name';
  end if;
  if not exists (select 1 from auth.users u
                 where u.id = p_user_id and u.email is not null and u.email_confirmed_at is not null) then
    raise exception 'a confirmed email is required'
      using errcode = '42501', hint = 'email_unconfirmed';
  end if;

  -- Serialize creation even for accounts with no billing or membership rows.
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 33));
  insert into private.workspace_creators values (p_user_id) on conflict do nothing;
  v_first := found;

  if p_promo_code is not null then
    if not v_first
       or exists (select 1 from public.workspace_members where user_id = p_user_id and role = 'owner')
       or exists (select 1 from private.user_trial_claims where user_id = p_user_id)
       or exists (select 1 from private.promo_invite_redemptions r where r.user_id = p_user_id)
       or exists (select 1 from public.workspace_billing b where b.billing_owner_id = p_user_id) then
      raise exception 'this account already had its free period or a plan'
        using errcode = 'PT409', hint = 'promo_already_claimed';
    end if;
    -- The lock makes concurrent users of one invite take turns at the limit.
    select i.* into v_invite
    from private.promo_invites i
    where i.code_hash = private.promo_code_hash(p_promo_code)
    for update;
    v_status := case when found then private.promo_invite_status(v_invite) else 'invalid' end;
    if v_status <> 'ok' then
      raise exception 'this promo code can''t be used'
        using errcode = 'PT409', hint = 'promo_' || v_status;
    end if;
  elsif exists (select 1 from public.workspace_members where user_id = p_user_id and role = 'owner')
     and not exists (select 1
                     from public.workspace_billing b
                     join public.workspace_members m
                       on m.workspace_id = b.workspace_id and m.user_id = p_user_id and m.role = 'owner'
                     where b.billing_owner_id = p_user_id and private.billing_is_live(b)) then
    raise exception 'subscribe before adding another workspace'
      using errcode = 'PT402', hint = 'billing_required';
  end if;

  insert into public.workspaces (name, created_by)
  values (v_name, p_user_id)
  returning id into v_id;

  insert into public.workspace_members (workspace_id, user_id, role)
  values (v_id, p_user_id, 'owner');

  if v_invite.id is not null then
    insert into public.workspace_billing
      (workspace_id, billing_owner_id, status, trial_started_at, trial_ends_at, trial_source)
    values (v_id, p_user_id, 'trialing', v_now, v_now + make_interval(days => v_invite.free_days), 'promo');
    insert into private.user_trial_claims (user_id, workspace_id, claimed_at) values (p_user_id, v_id, v_now);
    update private.promo_invites i set uses_count = i.uses_count + 1 where i.id = v_invite.id;
    insert into private.promo_invite_redemptions (invite_id, user_id, workspace_id, free_days)
    values (v_invite.id, p_user_id, v_id, v_invite.free_days);
  else
    insert into public.workspace_billing (workspace_id, billing_owner_id, status)
    values (v_id, p_user_id, 'expired');
  end if;

  return query select v_id, e.trial_ends_at, 'full'::text from private.effective_billing(v_id) e;
end;
$$;

-- Keep the previous RPC intact for strict clients during the rolling deployment.
create function public.get_workspace_billing_v2(p_workspace_id bigint)
returns table (
  access text, can_manage boolean, billed boolean, status text, trial_ends_at timestamptz,
  current_period_end timestamptz, cancel_at_period_end boolean, has_portal boolean,
  billed_in_other_workspace boolean, trial_source text, has_cloud boolean
)
language plpgsql
stable
security definer
set search_path = ''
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
  v_live   := v_billed and private.billing_is_live(v_row);
  access   := 'full';

  if v_role in ('owner', 'admin') then
    can_manage := true;
    has_cloud := v_live;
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
      trial_source       := nullif(v_row.trial_source, 'standard');
    end if;
  end if;
  return next;
end;
$$;
revoke all on function public.get_workspace_billing_v2(bigint) from public, anon, authenticated, service_role;
grant execute on function public.get_workspace_billing_v2(bigint) to authenticated;
