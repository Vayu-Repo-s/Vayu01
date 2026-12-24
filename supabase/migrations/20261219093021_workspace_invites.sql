-- =============================================================================
-- Migration 5: workspace invites (Section 1: admins and editors join a
-- workspace without direct SQL).
--
-- Pilot flow (no SMTP needed):
--   1. Owner/Admin calls create_workspace_invite(email, role, editor_id?)
--      and gets a one-time token, shown once, to send as a link
--      (/invite?token=...) over WhatsApp.
--   2. The invited person signs up / signs in with that email and calls
--      accept_workspace_invite(token): one transaction joins
--      workspace_members and, for an editor invite with editor_id, links
--      editors.user_id to them.
--   3. Owner/Admin can revoke a pending invite (revoke_workspace_invite).
--
-- Security
--   - Only the SHA-256 hex digest of the token is stored (token_hash). The
--     raw token (32 bytes from pgcrypto's CSPRNG, base64url, 43 chars) is
--     returned once by create_workspace_invite and never again; users can't
--     read token_hash (column grants) or write any invite column directly.
--   - Who may invite mirrors the workspace_members policies: an owner may
--     invite admins and editors, an admin editors only. Never 'owner'.
--   - accept_workspace_invite answers every failure (unknown token, wrong or
--     unconfirmed email, expired, revoked, already used) with one error, so
--     a caller learns nothing about the workspace or the invite. It checks
--     the caller's own email before it reads or locks any invite.
--   - RLS: Owner/Admin read their workspace's invites; editors and outsiders
--     see none. All writes go through the SECURITY DEFINER RPCs below.
--   - Actor columns (invited_by, accepted_by, revoked_by) are durable uuid
--     snapshots with no FK to auth.users: deleting an account never fails on
--     or rewrites invite history.
--   - Guards (every writer, service_role included): an invite can't point at
--     an archived or already-linked editor (FOR SHARE until commit); a closed
--     invite (accepted or revoked) never changes; what an invite grants never
--     changes. One pending invite per (workspace, email) and per editor.
-- =============================================================================

create extension if not exists pgcrypto with schema extensions;

-- A normalised invite email: lowercase, trimmed, one @, a dotted domain, no
-- spaces, at most 320 characters. Pure, so CHECKs and the RPC share it.
create function private.is_invite_email(p_email text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_email is not null
     and p_email = lower(btrim(p_email))
     and char_length(p_email) <= 320
     and p_email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$';
$$;

create table public.workspace_invites (
  id           bigint generated always as identity primary key,
  workspace_id bigint not null references public.workspaces (id) on delete cascade,
  email        text   not null check (private.is_invite_email(email)),
  role         public.workspace_role not null check (role in ('admin', 'editor')),
  editor_id    bigint,
  token_hash   text   not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_at   timestamptz not null default clock_timestamp(),
  expires_at   timestamptz not null default (clock_timestamp() + interval '7 days'),
  -- Durable audit snapshots, no FK to auth.users (see the header).
  invited_by   uuid,
  accepted_at  timestamptz,
  accepted_by  uuid,
  revoked_at   timestamptz,
  revoked_by   uuid,
  foreign key (editor_id, workspace_id) references public.editors (id, workspace_id) on delete cascade,
  constraint workspace_invites_editor_role check (editor_id is null or role = 'editor'),
  constraint workspace_invites_expiry_order check (expires_at > created_at),
  constraint workspace_invites_single_outcome check (accepted_at is null or revoked_at is null),
  constraint workspace_invites_accepted_pair check ((accepted_at is null) = (accepted_by is null)),
  constraint workspace_invites_revoked_by_needs_time check (revoked_at is not null or revoked_by is null),
  constraint workspace_invites_accepted_order check (accepted_at is null or accepted_at >= created_at),
  constraint workspace_invites_revoked_order check (revoked_at is null or revoked_at >= created_at)
);

comment on table public.workspace_invites is
  'One-time invites to join a workspace as admin or editor. Only the SHA-256 '
  'of the token is stored. Create, revoke and accept through the RPCs.';

-- Listing per workspace, newest first.
create index workspace_invites_workspace_created_idx
  on public.workspace_invites (workspace_id, created_at desc, id desc);
-- One pending invite per email and per editor profile in a workspace
-- (email is stored normalised, so this is case-insensitive).
create unique index workspace_invites_pending_email_key
  on public.workspace_invites (workspace_id, email)
  where accepted_at is null and revoked_at is null;
create unique index workspace_invites_pending_editor_key
  on public.workspace_invites (editor_id)
  where editor_id is not null and accepted_at is null and revoked_at is null;
-- Covers the composite FK's cascade from editors.
create index workspace_invites_editor_id_idx
  on public.workspace_invites (editor_id, workspace_id)
  where editor_id is not null;

-- =============================================================================
-- Guards
-- =============================================================================

-- New invites start pending and only for an active editor profile nobody has
-- claimed yet (FOR SHARE until the insert commits, like briefs_guard_insert).
create function private.workspace_invites_guard_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_active  boolean;
  v_user_id uuid;
begin
  if new.accepted_at is not null or new.accepted_by is not null
     or new.revoked_at is not null or new.revoked_by is not null then
    raise exception 'a new invite starts pending'
      using errcode = 'check_violation', hint = 'invite_immutable';
  end if;

  if new.editor_id is null or not private.guard_may_check(new.workspace_id) then
    return new;  -- RLS / grants reject an unauthorised write before anything is read
  end if;

  select e.is_active, e.user_id into v_active, v_user_id
  from public.editors e
  where e.id = new.editor_id and e.workspace_id = new.workspace_id
  for share;

  -- A missing row is left to the composite FK (23503).
  if v_active is false then
    raise exception 'editor % is archived and cannot be invited', new.editor_id
      using errcode = 'check_violation', hint = 'editor_archived';
  end if;
  if v_user_id is not null then
    raise exception 'editor % already has a login', new.editor_id
      using errcode = 'check_violation', hint = 'editor_already_linked';
  end if;
  return new;
end;
$$;

create trigger workspace_invites_guard_insert
  before insert on public.workspace_invites
  for each row execute function private.workspace_invites_guard_insert();

-- What an invite grants never changes; it closes once (accepted or revoked)
-- and then never changes again.
create function private.workspace_invites_guard_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.accepted_at is not null or old.revoked_at is not null then
    raise exception 'invite % is closed and can no longer change', old.id
      using errcode = 'object_not_in_prerequisite_state', hint = 'invite_closed';
  end if;
  if (new.id, new.workspace_id, new.email, new.role, new.editor_id, new.token_hash,
      new.created_at, new.expires_at, new.invited_by)
     is distinct from
     (old.id, old.workspace_id, old.email, old.role, old.editor_id, old.token_hash,
      old.created_at, old.expires_at, old.invited_by) then
    raise exception 'an invite''s workspace, email, role, editor, token and expiry never change'
      using errcode = 'check_violation', hint = 'invite_immutable';
  end if;
  return new;
end;
$$;

create trigger workspace_invites_guard_update
  before update on public.workspace_invites
  for each row execute function private.workspace_invites_guard_update();

-- =============================================================================
-- RPC: create an invite (Owner: admin or editor; Admin: editor only)
-- =============================================================================
create function public.create_workspace_invite(
  p_workspace_id bigint,
  p_email        text,
  p_role         public.workspace_role,
  p_editor_id    bigint default null
)
returns table (
  id           bigint,
  workspace_id bigint,
  email        text,
  role         public.workspace_role,
  editor_id    bigint,
  created_at   timestamptz,
  expires_at   timestamptz,
  invited_by   uuid,
  token        text
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_user  uuid := (select auth.uid());
  v_email text := lower(btrim(p_email));
  v_now   timestamptz;
  v_token text;
  v_id    bigint;
  v_is_owner boolean;
begin
  if v_user is null then
    raise exception 'must be signed in' using errcode = '42501';
  end if;

  -- Authorise against the workspace before anything is read or written.
  if not coalesce(private.has_workspace_role(p_workspace_id, '{owner,admin}'), false) then
    raise exception 'workspace % not found', p_workspace_id
      using errcode = 'P0002', hint = 'workspace_not_found';
  end if;
  if p_role is null or p_role = 'owner' then
    raise exception 'an invite is for an admin or an editor'
      using errcode = '22023', hint = 'invalid_invite_role';
  end if;
  v_is_owner := coalesce(private.has_workspace_role(p_workspace_id, '{owner}'), false);
  if p_role = 'admin' and not v_is_owner then
    raise exception 'only an owner can invite an admin'
      using errcode = '42501', hint = 'invite_owner_only';
  end if;
  if not private.is_invite_email(v_email) then
    raise exception 'a valid email is required'
      using errcode = '22023', hint = 'invalid_email';
  end if;
  if p_editor_id is not null and p_role <> 'editor' then
    raise exception 'only an editor invite can name an editor profile'
      using errcode = '22023', hint = 'invite_editor_role';
  end if;

  v_now := clock_timestamp();

  -- An expired pending invite for the same email or editor would block the
  -- new one; close it (revoked by this caller) so a fresh link can be sent.
  -- The same hierarchy as revoke_workspace_invite: an admin may only close
  -- editor invites, so an expired admin invite in the way is the owner's to
  -- close, and the admin is refused without touching it.
  if not v_is_owner and exists (
    select 1
      from public.workspace_invites i
     where i.workspace_id = p_workspace_id
       and i.accepted_at is null
       and i.revoked_at is null
       and i.expires_at <= v_now
       and i.role <> 'editor'
       and (i.email = v_email or (p_editor_id is not null and i.editor_id = p_editor_id))
  ) then
    raise exception 'an expired admin invite for this email must be closed by the owner'
      using errcode = '42501', hint = 'invite_owner_only';
  end if;

  update public.workspace_invites i
     set revoked_at = greatest(v_now, i.created_at),
         revoked_by = v_user
   where i.workspace_id = p_workspace_id
     and i.accepted_at is null
     and i.revoked_at is null
     and i.expires_at <= v_now
     and (v_is_owner or i.role = 'editor')
     and (i.email = v_email or (p_editor_id is not null and i.editor_id = p_editor_id));

  -- 32 bytes from the CSPRNG, base64url without padding: 43 characters.
  v_token := translate(encode(extensions.gen_random_bytes(32), 'base64'), '+/=', '-_');

  insert into public.workspace_invites
    (workspace_id, email, role, editor_id, token_hash, created_at, expires_at, invited_by)
  values
    (p_workspace_id, v_email, p_role, p_editor_id,
     encode(extensions.digest(v_token, 'sha256'), 'hex'),
     v_now, v_now + interval '7 days', v_user)
  returning public.workspace_invites.id into v_id;

  return query
    select i.id, i.workspace_id, i.email, i.role, i.editor_id, i.created_at, i.expires_at, i.invited_by, v_token
    from public.workspace_invites i
    where i.id = v_id;
end;
$$;

-- =============================================================================
-- RPC: revoke a pending invite (Owner: any; Admin: editor invites only)
-- =============================================================================
create function public.revoke_workspace_invite(
  p_workspace_id bigint,
  p_invite_id    bigint
)
returns table (
  id           bigint,
  workspace_id bigint,
  email        text,
  role         public.workspace_role,
  editor_id    bigint,
  created_at   timestamptz,
  expires_at   timestamptz,
  invited_by   uuid,
  accepted_at  timestamptz,
  accepted_by  uuid,
  revoked_at   timestamptz,
  revoked_by   uuid
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_user     uuid := (select auth.uid());
  v_is_owner boolean;
  v_invite   public.workspace_invites;
begin
  if v_user is null then
    raise exception 'must be signed in' using errcode = '42501';
  end if;

  -- 1. Authorise against the workspace before any invite is read or locked.
  if not coalesce(private.has_workspace_role(p_workspace_id, '{owner,admin}'), false) then
    raise exception 'invite % not found', p_invite_id
      using errcode = 'P0002', hint = 'invite_not_found';
  end if;
  v_is_owner := private.has_workspace_role(p_workspace_id, '{owner}');

  -- 2. Lock only an invite this caller may revoke.
  select i.* into v_invite
  from public.workspace_invites i
  where i.id = p_invite_id
    and i.workspace_id = p_workspace_id
    and (v_is_owner or i.role = 'editor')
  for update;
  if not found then
    if exists (
      select 1 from public.workspace_invites i
      where i.id = p_invite_id and i.workspace_id = p_workspace_id
    ) then
      raise exception 'only an owner can revoke an admin invite'
        using errcode = '42501', hint = 'invite_owner_only';
    end if;
    raise exception 'invite % not found', p_invite_id
      using errcode = 'P0002', hint = 'invite_not_found';
  end if;

  -- 3. Only a pending invite can be revoked (an expired one may be).
  if v_invite.accepted_at is not null or v_invite.revoked_at is not null then
    raise exception 'invite % is already accepted or revoked', p_invite_id
      using errcode = 'object_not_in_prerequisite_state', hint = 'invite_closed';
  end if;

  update public.workspace_invites i
     set revoked_at = greatest(clock_timestamp(), i.created_at),
         revoked_by = v_user
   where i.id = v_invite.id;

  return query
    select i.id, i.workspace_id, i.email, i.role, i.editor_id, i.created_at, i.expires_at,
           i.invited_by, i.accepted_at, i.accepted_by, i.revoked_at, i.revoked_by
    from public.workspace_invites i
    where i.id = v_invite.id;
end;
$$;

-- =============================================================================
-- RPC: accept an invite with its one-time token
-- =============================================================================
create function public.accept_workspace_invite(p_token text)
returns table (
  workspace_id bigint,
  role         public.workspace_role,
  editor_id    bigint
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_user      uuid := (select auth.uid());
  v_email     text;
  v_confirmed timestamptz;
  v_invite    public.workspace_invites;
  v_editor    public.editors;
  v_now       timestamptz;
  v_role      public.workspace_role;
begin
  if v_user is null then
    raise exception 'must be signed in' using errcode = '42501';
  end if;

  -- The caller's own, confirmed email first: a wrong account never reads or
  -- locks an invite. Every failure below raises this same error.
  select lower(btrim(u.email)), u.email_confirmed_at into v_email, v_confirmed
  from auth.users u
  where u.id = v_user;

  if p_token is null or p_token !~ '^[A-Za-z0-9_-]{43}$'
     or v_email is null or v_confirmed is null then
    raise exception 'invite is invalid, expired, already used or for another account'
      using errcode = 'P0002', hint = 'invite_invalid';
  end if;

  select i.* into v_invite
  from public.workspace_invites i
  where i.token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex')
    and i.email = v_email
  for update;

  v_now := clock_timestamp();
  if not found
     or v_invite.accepted_at is not null
     or v_invite.revoked_at is not null
     or v_invite.expires_at <= v_now then
    raise exception 'invite is invalid, expired, already used or for another account'
      using errcode = 'P0002', hint = 'invite_invalid';
  end if;

  -- Join, or keep the stronger role if already a member (owner < admin <
  -- editor in enum order, so least() keeps the stronger one; never demotes).
  insert into public.workspace_members as m (workspace_id, user_id, role)
  values (v_invite.workspace_id, v_user, v_invite.role)
  on conflict (workspace_id, user_id)
    do update set role = least(m.role, excluded.role)
  returning m.role into v_role;

  if v_invite.editor_id is not null then
    select e.* into v_editor
    from public.editors e
    where e.id = v_invite.editor_id and e.workspace_id = v_invite.workspace_id
    for update;

    if not found or not v_editor.is_active
       or (v_editor.user_id is not null and v_editor.user_id <> v_user) then
      raise exception 'the editor profile on this invite is archived or already linked'
        using errcode = 'object_not_in_prerequisite_state', hint = 'invite_editor_unavailable';
    end if;

    if v_editor.user_id is null then
      if exists (
        select 1 from public.editors e
        where e.workspace_id = v_invite.workspace_id and e.user_id = v_user
      ) then
        raise exception 'you already have an editor profile in this workspace'
          using errcode = 'object_not_in_prerequisite_state', hint = 'editor_profile_exists';
      end if;
      update public.editors e set user_id = v_user where e.id = v_editor.id;
    end if;
  end if;

  update public.workspace_invites i
     set accepted_at = greatest(v_now, i.created_at),
         accepted_by = v_user
   where i.id = v_invite.id;

  return query select v_invite.workspace_id, v_role, v_invite.editor_id;
end;
$$;

-- =============================================================================
-- Privileges & RLS
-- =============================================================================
revoke all on function
  private.workspace_invites_guard_insert(),
  private.workspace_invites_guard_update()
from public, anon, authenticated;

-- CHECK constraints call is_invite_email as the writing role: it is pure.
revoke all on function private.is_invite_email(text) from public, anon, authenticated;
grant execute on function private.is_invite_email(text) to authenticated, service_role;

revoke all on function public.create_workspace_invite(bigint, text, public.workspace_role, bigint) from public, anon;
grant execute on function public.create_workspace_invite(bigint, text, public.workspace_role, bigint)
  to authenticated;

revoke all on function public.revoke_workspace_invite(bigint, bigint) from public, anon;
grant execute on function public.revoke_workspace_invite(bigint, bigint) to authenticated;

revoke all on function public.accept_workspace_invite(text) from public, anon;
grant execute on function public.accept_workspace_invite(text) to authenticated;

-- Users read every column but token_hash and write nothing directly.
revoke all on public.workspace_invites from anon, authenticated;
grant select (id, workspace_id, email, role, editor_id, created_at, expires_at,
              invited_by, accepted_at, accepted_by, revoked_at, revoked_by)
  on public.workspace_invites to authenticated;
grant all on public.workspace_invites to service_role;

alter table public.workspace_invites enable row level security;

create policy workspace_invites_select on public.workspace_invites
  for select to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));
