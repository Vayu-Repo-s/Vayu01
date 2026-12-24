-- =============================================================================
-- Migration 14: invite-only creation of further workspaces, and tenant
-- hardening for logins that belong to several workspaces.
--
-- 1. Workspace creation grants
--    One brand per workspace; one login may own or join many. The first
--    workspace still comes from OWNER_SETUP_KEY (Migration 8, unchanged).
--    Every further one needs a grant that the operator (whoever holds the
--    project's secret key; no workspace role) issues for one email address:
--      issue_workspace_creation_grant   service_role only, token shown once
--      list_workspace_creation_grants   service_role only, never the token
--      revoke_workspace_creation_grant  service_role only
--      redeem_workspace_creation_grant  the signed-in, confirmed owner of
--                                       that email
--    One grant makes one workspace, so the operator controls how many exist;
--    an email may hold several pending grants, one per workspace.
--    - Only the SHA-256 of the 32-byte token is stored.
--    - The table is in the private schema, which the API doesn't expose, and
--      no API role (service_role included) has a privilege on it.
--    - Redeeming locks the grant FOR UPDATE and, in one transaction, creates
--      the workspace, its owner membership and its default settings
--      (workspaces_create_settings trigger), then closes the grant. Of two
--      concurrent calls the second sees it closed.
--    - Every unusable token gets one answer (P0002 workspace_grant_invalid).
--    - While the OWNER_SETUP_KEY setup is still open no grant can be issued
--      or redeemed, so a grant can never use up the one-time setup.
--
-- 2. Tenant hardening
--    - A signed-in user can no longer write a membership row for somebody
--      else (or move one to another user or workspace) through the API: with
--      many brands, an owner could have added any known user id to their own
--      workspace without that person accepting. Memberships now come only
--      from the invite, join-code and workspace-creation RPCs. Owners/Admins
--      keep changing roles and removing members under the existing policies.
--    - workspace_id never changes on the client-writable tables, so a manager
--      of two workspaces can't move a row from one brand to the other.
-- =============================================================================

-- =============================================================================
-- 1. Workspace creation grants
-- =============================================================================

create table private.workspace_creation_grants (
  id           bigint generated always as identity primary key,
  email        text not null check (private.is_invite_email(email)),
  token_hash   text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_at   timestamptz not null default clock_timestamp(),
  expires_at   timestamptz not null,
  -- Durable snapshots, no FKs: deleting the account or the workspace never
  -- makes a used grant usable again.
  redeemed_at  timestamptz,
  redeemed_by  uuid,
  workspace_id bigint,
  revoked_at   timestamptz,
  constraint workspace_creation_grants_expiry_order check (expires_at > created_at),
  constraint workspace_creation_grants_single_outcome check (redeemed_at is null or revoked_at is null),
  constraint workspace_creation_grants_redeemed_all check (
    (redeemed_at is null) = (redeemed_by is null) and (redeemed_at is null) = (workspace_id is null))
);

comment on table private.workspace_creation_grants is
  'Operator-issued, single-use grants to create one workspace. Only the '
  'SHA-256 of the token is stored. Issue, list, revoke and redeem through '
  'the RPCs.';

-- What a grant allows never changes; it closes once and stays closed.
create function private.workspace_creation_grants_guard_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.redeemed_at is not null or old.revoked_at is not null then
    raise exception 'grant % is closed and can no longer change', old.id
      using errcode = 'object_not_in_prerequisite_state', hint = 'workspace_grant_closed';
  end if;
  if (new.id, new.email, new.token_hash, new.created_at, new.expires_at)
     is distinct from
     (old.id, old.email, old.token_hash, old.created_at, old.expires_at) then
    raise exception 'a grant''s email, token and expiry never change'
      using errcode = 'check_violation', hint = 'workspace_grant_immutable';
  end if;
  return new;
end;
$$;

create trigger workspace_creation_grants_guard_update
  before update on private.workspace_creation_grants
  for each row execute function private.workspace_creation_grants_guard_update();

-- -----------------------------------------------------------------------------
-- Operator RPC: issue a grant. Returns the token once.
-- -----------------------------------------------------------------------------
create function public.issue_workspace_creation_grant(
  p_email            text,
  p_expires_in_hours integer default 168
)
returns table (
  id         bigint,
  email      text,
  created_at timestamptz,
  expires_at timestamptz,
  token      text
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_email text := lower(btrim(p_email));
  v_now   timestamptz := clock_timestamp();
  v_token text;
begin
  if not private.is_invite_email(v_email) then
    raise exception 'a valid email is required'
      using errcode = '22023', hint = 'invalid_email';
  end if;
  if p_expires_in_hours is null or p_expires_in_hours not between 1 and 720 then
    raise exception 'a grant lasts 1 to 720 hours'
      using errcode = '22023', hint = 'invalid_expiry';
  end if;
  if public.is_onboarding_open() then
    raise exception 'create the first workspace with the owner setup key first'
      using errcode = 'object_not_in_prerequisite_state', hint = 'initial_setup_open';
  end if;

  -- 32 bytes from the CSPRNG, base64url without padding: 43 characters.
  v_token := translate(encode(extensions.gen_random_bytes(32), 'base64'), '+/=', '-_');

  return query
    insert into private.workspace_creation_grants as g (email, token_hash, created_at, expires_at)
    values (v_email, encode(extensions.digest(v_token, 'sha256'), 'hex'),
            v_now, v_now + make_interval(hours => p_expires_in_hours))
    returning g.id, g.email, g.created_at, g.expires_at, v_token;
end;
$$;

-- -----------------------------------------------------------------------------
-- Operator RPC: list grants, newest first. Never the token or its hash.
-- -----------------------------------------------------------------------------
create function public.list_workspace_creation_grants()
returns table (
  id           bigint,
  email        text,
  status       text,
  created_at   timestamptz,
  expires_at   timestamptz,
  redeemed_at  timestamptz,
  workspace_id bigint,
  revoked_at   timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select g.id, g.email,
         case when g.redeemed_at is not null then 'redeemed'
              when g.revoked_at is not null then 'revoked'
              when g.expires_at <= now() then 'expired'
              else 'pending' end,
         g.created_at, g.expires_at, g.redeemed_at, g.workspace_id, g.revoked_at
  from private.workspace_creation_grants g
  order by g.id desc;
$$;

-- -----------------------------------------------------------------------------
-- Operator RPC: revoke a grant that hasn't been used (an expired one may be).
-- -----------------------------------------------------------------------------
create function public.revoke_workspace_creation_grant(p_grant_id bigint)
returns timestamptz
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_grant   private.workspace_creation_grants;
  v_revoked timestamptz;
begin
  -- Waits for a redemption in progress, then sees its outcome.
  select g.* into v_grant
  from private.workspace_creation_grants g
  where g.id = p_grant_id
  for update;
  if not found then
    raise exception 'grant % not found', p_grant_id
      using errcode = 'P0002', hint = 'workspace_grant_not_found';
  end if;
  if v_grant.redeemed_at is not null or v_grant.revoked_at is not null then
    raise exception 'grant % is already redeemed or revoked', p_grant_id
      using errcode = 'object_not_in_prerequisite_state', hint = 'workspace_grant_closed';
  end if;

  update private.workspace_creation_grants g
     set revoked_at = clock_timestamp()
   where g.id = v_grant.id
  returning g.revoked_at into v_revoked;
  return v_revoked;
end;
$$;

-- -----------------------------------------------------------------------------
-- RPC: redeem a grant (the signed-in, confirmed owner of its email).
-- Returns the new workspace's id; the caller is its owner.
-- -----------------------------------------------------------------------------
create function public.redeem_workspace_creation_grant(p_token text, p_name text)
returns bigint
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user      uuid := (select auth.uid());
  v_name      text := btrim(p_name);
  v_email     text;
  v_confirmed timestamptz;
  v_grant     private.workspace_creation_grants;
  v_id        bigint;
begin
  if v_user is null then
    raise exception 'must be signed in' using errcode = '42501';
  end if;
  if v_name is null or char_length(v_name) not between 1 and 120 then
    raise exception 'a workspace name is 1 to 120 characters'
      using errcode = '22023', hint = 'invalid_workspace_name';
  end if;

  -- The caller's own, confirmed email first: a wrong account never reads or
  -- locks a grant. Every failure below raises this same error.
  select lower(btrim(u.email)), u.email_confirmed_at into v_email, v_confirmed
  from auth.users u
  where u.id = v_user;

  if p_token is null or p_token !~ '^[A-Za-z0-9_-]{43}$'
     or v_email is null or v_confirmed is null
     or public.is_onboarding_open() then
    raise exception 'grant is invalid, expired, already used or for another account'
      using errcode = 'P0002', hint = 'workspace_grant_invalid';
  end if;

  select g.* into v_grant
  from private.workspace_creation_grants g
  where g.token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex')
    and g.email = v_email
  for update;

  if not found
     or v_grant.redeemed_at is not null
     or v_grant.revoked_at is not null
     or v_grant.expires_at <= clock_timestamp() then
    raise exception 'grant is invalid, expired, already used or for another account'
      using errcode = 'P0002', hint = 'workspace_grant_invalid';
  end if;

  insert into public.workspaces (name, created_by)
  values (v_name, v_user)
  returning id into v_id;

  insert into public.workspace_members (workspace_id, user_id, role)
  values (v_id, v_user, 'owner');

  update private.workspace_creation_grants g
     set redeemed_at  = clock_timestamp(),
         redeemed_by  = v_user,
         workspace_id = v_id
   where g.id = v_grant.id;

  return v_id;
end;
$$;

-- Privileges. Supabase's default privileges grant new functions and tables to
-- the API roles, so everything is revoked first.
revoke all on private.workspace_creation_grants from public, anon, authenticated, service_role;
alter table private.workspace_creation_grants enable row level security;

revoke all on function private.workspace_creation_grants_guard_update() from public, anon, authenticated;

revoke all on function
  public.issue_workspace_creation_grant(text, integer),
  public.list_workspace_creation_grants(),
  public.revoke_workspace_creation_grant(bigint)
from public, anon, authenticated;
grant execute on function
  public.issue_workspace_creation_grant(text, integer),
  public.list_workspace_creation_grants(),
  public.revoke_workspace_creation_grant(bigint)
to service_role;

revoke all on function public.redeem_workspace_creation_grant(text, text) from public, anon;
grant execute on function public.redeem_workspace_creation_grant(text, text) to authenticated;

-- =============================================================================
-- 2. Tenant hardening
-- =============================================================================

-- Users change only the role of an existing membership (RLS decides whose).
revoke insert, update on public.workspace_members from anon, authenticated;
grant update (role) on public.workspace_members to authenticated;

create function private.guard_workspace_id_immutable()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'a row can''t move to another workspace'
    using errcode = 'check_violation', hint = 'workspace_immutable';
end;
$$;

revoke all on function private.guard_workspace_id_immutable() from public, anon, authenticated;

create trigger editors_guard_workspace_id
  before update on public.editors
  for each row when (new.workspace_id is distinct from old.workspace_id)
  execute function private.guard_workspace_id_immutable();

create trigger products_guard_workspace_id
  before update on public.products
  for each row when (new.workspace_id is distinct from old.workspace_id)
  execute function private.guard_workspace_id_immutable();

create trigger workspace_settings_guard_workspace_id
  before update on public.workspace_settings
  for each row when (new.workspace_id is distinct from old.workspace_id)
  execute function private.guard_workspace_id_immutable();
