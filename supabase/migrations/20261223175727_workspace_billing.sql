-- =============================================================================
-- Migration 25: Workspace billing (Dodo Payments) and self-serve trials
-- =============================================================================
-- One flat plan with a 3-day trial. Whether billing is on at all is decided by
-- the server (BILLING_ENABLED), not here: with it off nothing in the app calls
-- these functions and this table stays empty.
--
-- 1. public.workspace_billing, at most one row per workspace.
--    - NO ROW means "never billed": full access. Workspaces made before
--      billing was on have none, so turning it on never locks an existing
--      workspace. Only a self-serve workspace gets one.
--    - Owners/Admins read it; editors never do. No client writes it: the
--      server does, through the service_role RPCs below.
-- 2. The plan covers the ACCOUNT, because it promises unlimited workspaces: a
--    live trial or subscription on one workspace also covers the other
--    workspaces with the same billing_owner_id, as long as that person is
--    still an owner of both.
-- 3. private.user_trial_claims: one free trial per user, for good. No foreign
--    keys, so deleting the workspace never gives the trial back.
-- 4. private.billing_webhook_events: provider event ids already handled. The
--    id is stored in the same transaction as the change, so a failed attempt
--    can be retried and a repeated one does nothing.
-- 5. private.billing_checkout_nonces: checkouts this app started. Without one,
--    nobody can attach a subscription to a workspace they only know the id of.
-- 6. private.billing_ended_subscriptions: subscriptions that are over, so a
--    start delivered after the end is never taken on.
-- =============================================================================

create table public.workspace_billing (
  workspace_id         bigint primary key references public.workspaces (id) on delete cascade,
  -- Whose account the plan covers. Kept when that person leaves; cleared when
  -- their account is deleted (the row then only covers its own workspace).
  billing_owner_id     uuid references auth.users (id) on delete set null,
  status               text not null
    check (status in ('trialing', 'active', 'past_due', 'cancelled', 'expired')),
  trial_started_at     timestamptz,
  trial_ends_at        timestamptz,
  dodo_customer_id     text,
  -- Who started the checkout dodo_customer_id comes from: only they reuse it.
  dodo_payer_user_id   uuid references auth.users (id) on delete set null,
  dodo_subscription_id text unique,
  dodo_product_id      text,
  current_period_end   timestamptz,
  cancel_at_period_end boolean not null default false,
  -- Provider time of the last event applied: an older one is ignored.
  dodo_event_at        timestamptz,
  updated_at           timestamptz not null default now(),
  constraint workspace_billing_trial_pair check (
    (trial_started_at is null) = (trial_ends_at is null) and trial_ends_at > trial_started_at),
  constraint workspace_billing_trialing_has_trial check (status <> 'trialing' or trial_ends_at is not null)
);

comment on table public.workspace_billing is
  'Plan state of a self-serve workspace. No row: never billed, full access. '
  'Owner/Admin read only; written by service_role RPCs.';

create index workspace_billing_owner_idx on public.workspace_billing (billing_owner_id);
create index workspace_billing_payer_idx on public.workspace_billing (dodo_payer_user_id);

create trigger workspace_billing_set_updated_at
  before update on public.workspace_billing
  for each row execute function private.set_updated_at();

create table private.user_trial_claims (
  user_id      uuid primary key,
  workspace_id bigint,
  claimed_at   timestamptz not null default now()
);

comment on table private.user_trial_claims is
  'One free trial per user, for good. No foreign keys: deleting the workspace '
  'never gives the trial back.';

create table private.billing_webhook_events (
  event_id    text primary key,
  event_type  text not null,
  received_at timestamptz not null default now()
);

comment on table private.billing_webhook_events is
  'Billing provider events already handled (idempotency).';

create table private.billing_checkout_nonces (
  nonce_hash   text primary key,
  workspace_id bigint not null references public.workspaces (id) on delete cascade,
  user_id      uuid references auth.users (id) on delete set null,
  created_at   timestamptz not null default now(),
  consumed_at  timestamptz
);

comment on table private.billing_checkout_nonces is
  'Checkouts started by this app. Single use, 7 days, only the SHA-256 is kept.';

create index billing_checkout_nonces_workspace_idx on private.billing_checkout_nonces (workspace_id);
create index billing_checkout_nonces_user_idx on private.billing_checkout_nonces (user_id);

create table private.billing_ended_subscriptions (
  subscription_id text primary key,
  recorded_at     timestamptz not null default now()
);

comment on table private.billing_ended_subscriptions is
  'Provider subscriptions that were cancelled, failed or expired: never attached to a workspace again.';

-- -----------------------------------------------------------------------------
-- Does this row give access right now? A running trial always does, whatever
-- happens to a subscription bought during it. past_due and cancelled count
-- until the end of the grace or paid period.
-- -----------------------------------------------------------------------------
create function private.billing_is_live(p_row public.workspace_billing)
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce(
    p_row.trial_ends_at > now()
    or p_row.status = 'active'
    or (p_row.status in ('past_due', 'cancelled') and p_row.current_period_end > now()),
    false);
$$;

-- -----------------------------------------------------------------------------
-- The row that decides a workspace's access: its own, or another workspace's
-- of the same account. No row when the workspace is never billed.
-- -----------------------------------------------------------------------------
create function private.effective_billing(p_workspace_id bigint)
returns setof public.workspace_billing
language sql
stable
security definer
set search_path = ''
as $$
  select b.*
  from public.workspace_billing own
  join public.workspace_billing b
    on b.workspace_id = own.workspace_id
    or (b.billing_owner_id = own.billing_owner_id
        and 2 = (select count(*)
                 from public.workspace_members m
                 where m.user_id = own.billing_owner_id
                   and m.role = 'owner'
                   and m.workspace_id in (own.workspace_id, b.workspace_id)))
  where own.workspace_id = p_workspace_id
  order by private.billing_is_live(b) desc,
           (b.status in ('active', 'past_due')) desc,
           (b.workspace_id = own.workspace_id) desc,
           b.updated_at desc,
           b.workspace_id
  limit 1;
$$;

-- -----------------------------------------------------------------------------
-- Member RPC: a workspace's billing state. An editor gets `access` only; every
-- other column is NULL for them. Somebody else's workspace doesn't exist.
-- -----------------------------------------------------------------------------
create function public.get_workspace_billing(p_workspace_id bigint)
returns table (
  access                     text,
  can_manage                 boolean,
  billed                     boolean,
  status                     text,
  trial_ends_at              timestamptz,
  current_period_end         timestamptz,
  cancel_at_period_end       boolean,
  has_portal                 boolean,
  billed_in_other_workspace  boolean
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
  from public.workspace_members m
  where m.workspace_id = p_workspace_id and m.user_id = (select auth.uid());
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
-- Server RPC: create a workspace while billing is on. service_role only, because
-- the database doesn't know whether billing is on.
--   - first time:  a 3-day trial;
--   - later, while the account's trial or plan is live: the workspace is
--     covered by it (its own row starts 'expired');
--   - later, with a billed workspace that isn't live: refused (PT402
--     billing_required), subscribe there first;
--   - later, with no billed workspace left: created 'expired', paused until
--     somebody subscribes.
-- -----------------------------------------------------------------------------
create function public.create_self_serve_workspace(p_user_id uuid, p_name text)
returns table (workspace_id bigint, trial_ends_at timestamptz, access text)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_name  text := btrim(p_name);
  v_now   timestamptz := now();
  v_first boolean;
  v_id    bigint;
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

  -- Claim the trial. The claim row also serialises one user's calls: a second
  -- insert waits for the first, then finds the row taken.
  insert into private.user_trial_claims (user_id, claimed_at)
  values (p_user_id, v_now)
  on conflict (user_id) do nothing;
  v_first := found;
  perform 1 from private.user_trial_claims c where c.user_id = p_user_id for update;

  if not v_first
     and exists (select 1
                 from public.workspace_billing b
                 join public.workspace_members m
                   on m.workspace_id = b.workspace_id and m.user_id = p_user_id and m.role = 'owner'
                 where b.billing_owner_id = p_user_id)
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

  if v_first then
    insert into public.workspace_billing (workspace_id, billing_owner_id, status, trial_started_at, trial_ends_at)
    values (v_id, p_user_id, 'trialing', v_now, v_now + interval '72 hours');
    update private.user_trial_claims c set workspace_id = v_id where c.user_id = p_user_id;
  else
    insert into public.workspace_billing (workspace_id, billing_owner_id, status)
    values (v_id, p_user_id, 'expired');
  end if;

  return query
    select v_id, e.trial_ends_at,
           case when private.billing_is_live(e) then 'full' else 'paused' end
    from private.effective_billing(v_id) e;
end;
$$;

-- -----------------------------------------------------------------------------
-- Server RPC: remember that this owner starts a checkout for this workspace, and
-- return the one-time nonce to send along as metadata. service_role only, called
-- after the route checked the caller; the role is checked again here.
-- -----------------------------------------------------------------------------
create function public.create_billing_checkout_nonce(p_workspace_id bigint, p_user_id uuid)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_nonce text := translate(encode(extensions.gen_random_bytes(32), 'base64'), '+/=', '-_');
begin
  if not exists (select 1
                 from public.workspace_members m
                 join public.workspace_billing b on b.workspace_id = m.workspace_id
                 where m.workspace_id = p_workspace_id and m.user_id = p_user_id
                   and m.role = 'owner') then
    raise exception 'no billed workspace this user owns'
      using errcode = '42501', hint = 'billing_checkout_forbidden';
  end if;

  -- Abandoned checkouts: long expired, so no event can use them any more.
  delete from private.billing_checkout_nonces n
  where n.workspace_id = p_workspace_id and n.consumed_at is null
    and n.created_at < now() - interval '90 days';

  insert into private.billing_checkout_nonces (nonce_hash, workspace_id, user_id)
  values (encode(extensions.digest(v_nonce, 'sha256'), 'hex'), p_workspace_id, p_user_id);
  return v_nonce;
end;
$$;

-- -----------------------------------------------------------------------------
-- Server RPC: apply one verified subscription event. Exactly once per event
-- id. Driven by the subscription's status, not the event's name, because the
-- provider doesn't promise an order.
--
-- The signature proves the event is the provider's, not that WE started the
-- checkout: a payment link lets its visitor choose the metadata. So a new
-- subscription is taken on only with an unused nonce of that same workspace.
-- Later events find it by subscription id and need no nonce.
--
-- Returns what happened:
--   applied | duplicate | stale | ignored
--   unknown_workspace      no billing row for it (none is ever created here)
--   wrong_product          a subscription to something else
--   invalid_nonce          not a checkout this app started for the workspace
--   duplicate_subscription a second live subscription for one workspace
-- The last four may be money without access: the server reports them. They
-- change nothing and don't use up the event id or the nonce, so the event can
-- be replayed once the cause is fixed.
-- -----------------------------------------------------------------------------
create function public.apply_billing_event(
  p_event_id             text,
  p_event_type           text,
  p_event_at             timestamptz,
  p_expected_product_id  text,
  p_subscription_id      text,
  p_customer_id          text,
  p_product_id           text,
  p_status               text,
  p_cancel_at_period_end boolean,
  p_workspace_id         bigint default null,
  p_next_billing_at      timestamptz default null,
  p_past_due_ends_at     timestamptz default null,
  p_checkout_nonce       text default null
)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_row     public.workspace_billing;
  v_status  text;
  v_end     timestamptz;
  v_ended   boolean := p_status in ('cancelled', 'failed', 'expired');
  v_nonce   private.billing_checkout_nonces;
  v_payer   uuid;
  v_outcome text;
begin
  if p_event_id is null or p_event_type is null or p_event_at is null
     or p_subscription_id is null or p_customer_id is null or p_status is null then
    raise exception 'incomplete billing event' using errcode = '22023', hint = 'invalid_billing_event';
  end if;

  -- One event at a time per subscription, also before any row knows it: a
  -- repeated delivery, or an end and a late start arriving together.
  perform pg_advisory_xact_lock(hashtextextended('billing_subscription:' || p_subscription_id, 0));
  if exists (select 1 from private.billing_webhook_events e where e.event_id = p_event_id) then
    return 'duplicate';
  end if;

  <<work>>
  begin
    case p_status
      when 'active' then
        v_status := 'active';
        v_end    := p_next_billing_at;
      when 'past_due' then
        -- Grace period: access until it ends.
        v_status := 'past_due';
        v_end    := p_past_due_ends_at;
      when 'on_hold', 'paused' then
        -- No access, but the customer can fix it in the portal.
        v_status := 'past_due';
        v_end    := least(p_event_at, now());
      when 'cancelled' then
        v_status := 'cancelled';
        v_end    := case when p_cancel_at_period_end then p_next_billing_at
                         else least(p_event_at, now()) end;
      when 'failed', 'expired' then
        v_status := 'expired';
        v_end    := least(p_event_at, now());
      else
        v_outcome := 'ignored';  -- pending, or a status added later
        exit work;
    end case;

    select b.* into v_row
    from public.workspace_billing b
    where b.dodo_subscription_id = p_subscription_id
    for update;

    if found then
      -- Only this subscription's own events are in order with each other.
      if p_event_at < v_row.dodo_event_at then
        v_outcome := 'stale';
        exit work;
      end if;
      v_payer := v_row.dodo_payer_user_id;
    else
      -- A subscription no workspace has. Only one that gives access is taken
      -- on, so a failed first payment never touches a trial; and never one that
      -- has ended, whose start may arrive after its end.
      if p_status not in ('active', 'past_due')
         or exists (select 1 from private.billing_ended_subscriptions s
                    where s.subscription_id = p_subscription_id) then
        v_outcome := 'ignored';
        exit work;
      end if;
      if p_product_id is distinct from p_expected_product_id then
        v_outcome := 'wrong_product';
        exit work;
      end if;
      select b.* into v_row
      from public.workspace_billing b
      where b.workspace_id = p_workspace_id
      for update;
      if not found then
        v_outcome := 'unknown_workspace';
        exit work;
      end if;
      -- The age is measured at the event's own time, so a late replay still works.
      select n.* into v_nonce
      from private.billing_checkout_nonces n
      where n.nonce_hash = encode(extensions.digest(p_checkout_nonce, 'sha256'), 'hex')
        and n.workspace_id = p_workspace_id
        and n.consumed_at is null
        and p_event_at < n.created_at + interval '7 days'
      for update;
      if not found then
        v_outcome := 'invalid_nonce';
        exit work;
      end if;
      if v_row.dodo_subscription_id is not null
         and v_row.status in ('active', 'past_due') and private.billing_is_live(v_row) then
        v_outcome := 'duplicate_subscription';
        exit work;
      end if;
      update private.billing_checkout_nonces n set consumed_at = now() where n.nonce_hash = v_nonce.nonce_hash;
      v_payer := v_nonce.user_id;
    end if;

    update public.workspace_billing b
       set status               = v_status,
           dodo_customer_id     = p_customer_id,
           dodo_payer_user_id   = v_payer,
           dodo_subscription_id = p_subscription_id,
           dodo_product_id      = p_product_id,
           current_period_end   = v_end,
           cancel_at_period_end = v_status in ('active', 'past_due') and p_cancel_at_period_end,
           dodo_event_at        = p_event_at
     where b.workspace_id = v_row.workspace_id;
    v_outcome := 'applied';
  end;

  if v_ended and v_outcome in ('applied', 'ignored') then
    insert into private.billing_ended_subscriptions (subscription_id)
    values (p_subscription_id)
    on conflict (subscription_id) do nothing;
  end if;
  if v_outcome in ('applied', 'stale', 'ignored') then
    insert into private.billing_webhook_events (event_id, event_type)
    values (p_event_id, p_event_type);
  end if;
  return v_outcome;
end;
$$;

-- -----------------------------------------------------------------------------
-- Privileges. Supabase's default privileges grant new objects to the API
-- roles, so everything is revoked first.
-- -----------------------------------------------------------------------------
alter table public.workspace_billing enable row level security;
alter table public.workspace_billing force row level security;
revoke all on public.workspace_billing from public, anon, authenticated;
grant select on public.workspace_billing to authenticated;

create policy workspace_billing_select on public.workspace_billing
  for select to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));

alter table private.user_trial_claims enable row level security;
alter table private.billing_webhook_events enable row level security;
alter table private.billing_checkout_nonces enable row level security;
alter table private.billing_ended_subscriptions enable row level security;
revoke all on private.user_trial_claims, private.billing_webhook_events,
  private.billing_checkout_nonces, private.billing_ended_subscriptions
  from public, anon, authenticated, service_role;
grant select on private.user_trial_claims, private.billing_webhook_events to service_role;

revoke all on function
  private.billing_is_live(public.workspace_billing),
  private.effective_billing(bigint)
from public, anon, authenticated;

revoke all on function public.get_workspace_billing(bigint) from public, anon;
grant execute on function public.get_workspace_billing(bigint) to authenticated;

revoke all on function
  public.create_self_serve_workspace(uuid, text),
  public.create_billing_checkout_nonce(bigint, uuid),
  public.apply_billing_event(text, text, timestamptz, text, text, text, text, text, boolean, bigint, timestamptz, timestamptz, text)
from public, anon, authenticated;
grant execute on function
  public.create_self_serve_workspace(uuid, text),
  public.create_billing_checkout_nonce(bigint, uuid),
  public.apply_billing_event(text, text, timestamptz, text, text, text, text, text, boolean, bigint, timestamptz, timestamptz, text)
to service_role;
