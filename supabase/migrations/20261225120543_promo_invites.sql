-- Migration 30: promo invites. A link that gives a new user a longer free
-- period (365 days unless the invite says otherwise) instead of the 3-day trial.
-- No card, and nothing at the payment provider.
--
-- 1. private.promo_invites: the invites. Only the SHA-256 of a code is stored,
--    so a code is shown once, when it is made.
-- 2. private.promo_invite_redemptions: one per user, for good. No foreign key to
--    the user or the workspace, like private.user_trial_claims: deleting the
--    workspace never gives the free period back.
-- 3. private.promo_code_attempts: wrong codes per visitor (a keyed hash of the
--    address, never the address), to slow down guessing.
-- 4. workspace_billing.trial_source: 'promo' or 'standard'. get_workspace_billing
--    returns it to Owner/Admin; an editor gets NULL, as for every billing field.
-- 5. service_role RPCs: create_promo_invite, list_promo_invites,
--    revoke_promo_invite, preview_promo_invite.
-- 6. create_self_serve_workspace takes an optional promo code. A code that can't
--    be used raises an error: it never falls back to the 3-day trial.

-- -----------------------------------------------------------------------------
-- Tables
-- -----------------------------------------------------------------------------
create table private.promo_invites (
  id          bigint generated always as identity primary key,
  code_hash   text not null unique check (code_hash ~ '^[0-9a-f]{64}$'),
  -- The first characters, to recognise an invite in a list.
  code_prefix text not null check (char_length(code_prefix) between 1 and 4),
  -- A note for whoever made it. Never returned to the app.
  label       text check (char_length(label) between 1 and 200),
  free_days   integer not null default 365 check (free_days between 1 and 3650),
  max_uses    integer not null default 1 check (max_uses between 1 and 10000),
  uses_count  integer not null default 0,
  expires_at  timestamptz,
  revoked_at  timestamptz,
  created_at  timestamptz not null default now(),
  constraint promo_invites_uses_within_limit check (uses_count >= 0 and uses_count <= max_uses)
);

create table private.promo_invite_redemptions (
  id           bigint generated always as identity primary key,
  invite_id    bigint not null references private.promo_invites (id) on delete cascade,
  user_id      uuid not null unique,
  workspace_id bigint,
  free_days    integer not null,
  redeemed_at  timestamptz not null default now()
);

create index promo_invite_redemptions_invite_idx on private.promo_invite_redemptions (invite_id);

create table private.promo_code_attempts (
  id           bigint generated always as identity primary key,
  client_key   text not null check (char_length(client_key) between 1 and 128),
  attempted_at timestamptz not null default clock_timestamp()
);

create index promo_code_attempts_client_idx on private.promo_code_attempts (client_key, attempted_at);
create index promo_code_attempts_time_idx on private.promo_code_attempts (attempted_at);

comment on table private.promo_invites is
  'Invites that give a new user a longer free period. Codes are stored hashed.';
comment on table private.promo_invite_redemptions is
  'One promo per user, for good. No foreign key to the user or workspace: '
  'deleting the workspace never gives the free period back.';
comment on table private.promo_code_attempts is
  'Wrong promo codes per visitor in the last 15 minutes. client_key is a keyed hash.';

alter table private.promo_invites enable row level security;
alter table private.promo_invite_redemptions enable row level security;
alter table private.promo_code_attempts enable row level security;
revoke all on private.promo_invites, private.promo_invite_redemptions, private.promo_code_attempts
  from public, anon, authenticated, service_role;

alter table public.workspace_billing
  add column trial_source text not null default 'standard'
    constraint workspace_billing_trial_source_check check (trial_source in ('standard', 'promo'));

comment on column public.workspace_billing.trial_source is
  'Where the free period comes from: the 3-day trial or a promo invite.';

-- -----------------------------------------------------------------------------
-- Helpers
-- -----------------------------------------------------------------------------
-- Case and surrounding spaces don't count (src/lib/promo/code.ts does the same).
create function private.normalize_promo_code(p_code text)
returns text
language sql
immutable
set search_path = ''
as $$
  select lower(btrim(p_code, E' \t\r\n'));
$$;

create function private.promo_code_hash(p_code text)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(extensions.digest(private.normalize_promo_code(p_code), 'sha256'), 'hex');
$$;

-- The one rule for whether an invite can still be used.
create function private.promo_invite_status(p_invite private.promo_invites)
returns text
language sql
stable
set search_path = ''
as $$
  select case
    when p_invite.revoked_at is not null then 'revoked'
    when p_invite.expires_at <= now() then 'expired'
    when p_invite.uses_count >= p_invite.max_uses then 'exhausted'
    else 'ok'
  end;
$$;

revoke all on function private.normalize_promo_code(text) from public, anon, authenticated;
revoke all on function private.promo_code_hash(text) from public, anon, authenticated;
revoke all on function private.promo_invite_status(private.promo_invites) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- Making, listing and revoking invites (operators)
-- -----------------------------------------------------------------------------
create function public.create_promo_invite(
  p_code       text default null,
  p_label      text default null,
  p_free_days  integer default 365,
  p_max_uses   integer default 1,
  p_expires_at timestamptz default null
)
returns table (id bigint, code text, free_days integer, max_uses integer, expires_at timestamptz)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_code  text := private.normalize_promo_code(p_code);
  v_label text := nullif(btrim(p_label), '');
begin
  if v_code is null then
    v_code := encode(extensions.gen_random_bytes(16), 'hex');
  elsif char_length(v_code) not between 8 and 64 or v_code !~ '^[a-z0-9]+(-[a-z0-9]+)*$' then
    raise exception 'a custom code is 8 to 64 letters, digits and single hyphens'
      using errcode = '22023', hint = 'invalid_promo_code';
  end if;
  if p_free_days is null or p_free_days not between 1 and 3650
     or p_max_uses is null or p_max_uses not between 1 and 10000
     or char_length(v_label) > 200
     or p_expires_at <= now() then
    raise exception 'free days are 1 to 3650, uses 1 to 10000, a label at most 200 characters and an expiry in the future'
      using errcode = '22023', hint = 'invalid_promo_invite';
  end if;

  return query
    insert into private.promo_invites as i (code_hash, code_prefix, label, free_days, max_uses, expires_at)
    values (private.promo_code_hash(v_code), left(v_code, 4), v_label, p_free_days, p_max_uses, p_expires_at)
    on conflict (code_hash) do nothing
    returning i.id, v_code, i.free_days, i.max_uses, i.expires_at;
  if not found then
    raise exception 'this code already exists' using errcode = '23505', hint = 'promo_code_taken';
  end if;
end;
$$;

create function public.list_promo_invites()
returns table (
  id bigint, code_prefix text, label text, status text, free_days integer, uses_count integer,
  max_uses integer, expires_at timestamptz, revoked_at timestamptz, created_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select i.id, i.code_prefix, i.label, private.promo_invite_status(i), i.free_days, i.uses_count,
         i.max_uses, i.expires_at, i.revoked_at, i.created_at
  from private.promo_invites i
  order by i.id desc;
$$;

-- Stops new uses. Free periods already given stay. True when it was still open.
create function public.revoke_promo_invite(p_invite_id bigint)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  update private.promo_invites i set revoked_at = now()
  where i.id = p_invite_id and i.revoked_at is null;
  if found then
    return true;
  end if;
  if not exists (select 1 from private.promo_invites i where i.id = p_invite_id) then
    raise exception 'promo invite not found' using errcode = 'P0002', hint = 'promo_invite_not_found';
  end if;
  return false;
end;
$$;

-- -----------------------------------------------------------------------------
-- What a code gives, without using it. reason: ok, invalid, expired, exhausted,
-- revoked, or throttled: with p_client_key, a visitor who sent 10 unknown codes
-- in 15 minutes gets no more answers, not even for a real code.
-- -----------------------------------------------------------------------------
create function public.preview_promo_invite(p_code text, p_client_key text default null)
returns table (valid boolean, free_days integer, reason text)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  c_window constant interval := interval '15 minutes';
  c_limit  constant integer := 10;
  v_invite private.promo_invites;
begin
  if p_client_key is not null then
    -- One visitor's lookups take turns, so parallel guesses are all counted.
    perform pg_advisory_xact_lock(hashtextextended('promo_code:' || p_client_key, 0));
    if (select count(*) from private.promo_code_attempts a
        where a.client_key = p_client_key and a.attempted_at > clock_timestamp() - c_window) >= c_limit then
      return query select false, null::integer, 'throttled';
      return;
    end if;
  end if;

  select i.* into v_invite from private.promo_invites i where i.code_hash = private.promo_code_hash(p_code);
  if not found then
    if p_client_key is not null then
      delete from private.promo_code_attempts a
      where a.id in (select o.id from private.promo_code_attempts o
                     where o.attempted_at <= clock_timestamp() - c_window
                     limit 500
                     for update skip locked);
      insert into private.promo_code_attempts (client_key) values (p_client_key);
    end if;
    return query select false, null::integer, 'invalid';
    return;
  end if;

  reason    := private.promo_invite_status(v_invite);
  valid     := reason = 'ok';
  free_days := case when valid then v_invite.free_days end;
  return next;
end;
$$;

-- -----------------------------------------------------------------------------
-- Self-serve creation, now with an optional promo code. Without one nothing
-- changes. Dropped and made again: two overloads would be ambiguous.
-- -----------------------------------------------------------------------------
drop function public.create_self_serve_workspace(uuid, text);

create function public.create_self_serve_workspace(p_user_id uuid, p_name text, p_promo_code text default null)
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

  -- Claim the trial. The claim row also serialises one user's calls: a second
  -- insert waits for the first, then finds the row taken.
  insert into private.user_trial_claims (user_id, claimed_at)
  values (p_user_id, v_now)
  on conflict (user_id) do nothing;
  v_first := found;
  perform 1 from private.user_trial_claims c where c.user_id = p_user_id for update;

  if p_promo_code is not null then
    -- For new accounts only. An error here also undoes the claim above.
    if not v_first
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
  elsif not v_first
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
    insert into public.workspace_billing
      (workspace_id, billing_owner_id, status, trial_started_at, trial_ends_at, trial_source)
    values (
      v_id, p_user_id, 'trialing', v_now,
      v_now + case when v_invite.id is null then interval '72 hours' else make_interval(days => v_invite.free_days) end,
      case when v_invite.id is null then 'standard' else 'promo' end);
    update private.user_trial_claims c set workspace_id = v_id where c.user_id = p_user_id;
  else
    insert into public.workspace_billing (workspace_id, billing_owner_id, status)
    values (v_id, p_user_id, 'expired');
  end if;

  if v_invite.id is not null then
    update private.promo_invites i set uses_count = i.uses_count + 1 where i.id = v_invite.id;
    insert into private.promo_invite_redemptions (invite_id, user_id, workspace_id, free_days)
    values (v_invite.id, p_user_id, v_id, v_invite.free_days);
  end if;

  return query
    select v_id, e.trial_ends_at,
           case when private.billing_is_live(e) then 'full' else 'paused' end
    from private.effective_billing(v_id) e;
end;
$$;

-- -----------------------------------------------------------------------------
-- Member RPC: as in Migration 27, plus trial_source for Owner/Admin.
-- -----------------------------------------------------------------------------
drop function public.get_workspace_billing(bigint);

create function public.get_workspace_billing(p_workspace_id bigint)
returns table (
  access text, can_manage boolean, billed boolean, status text, trial_ends_at timestamptz,
  current_period_end timestamptz, cancel_at_period_end boolean, has_portal boolean,
  billed_in_other_workspace boolean, trial_source text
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
      trial_source       := v_row.trial_source;
    end if;
  end if;
  return next;
end;
$$;

-- -----------------------------------------------------------------------------
-- Grants
-- -----------------------------------------------------------------------------
revoke all on function public.get_workspace_billing(bigint) from public, anon;
grant execute on function public.get_workspace_billing(bigint) to authenticated;

revoke all on function public.create_self_serve_workspace(uuid, text, text) from public, anon, authenticated;
revoke all on function public.create_promo_invite(text, text, integer, integer, timestamptz) from public, anon, authenticated;
revoke all on function public.list_promo_invites() from public, anon, authenticated;
revoke all on function public.revoke_promo_invite(bigint) from public, anon, authenticated;
revoke all on function public.preview_promo_invite(text, text) from public, anon, authenticated;
grant execute on function public.create_self_serve_workspace(uuid, text, text) to service_role;
grant execute on function public.create_promo_invite(text, text, integer, integer, timestamptz) to service_role;
grant execute on function public.list_promo_invites() to service_role;
grant execute on function public.revoke_promo_invite(bigint) to service_role;
grant execute on function public.preview_promo_invite(text, text) to service_role;
