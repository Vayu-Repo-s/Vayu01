-- =============================================================================
-- Migration 8: locked onboarding (one-time setup key) and a reusable
-- workspace join code for editor / intern self-onboarding.
--
-- 1. Locked onboarding
--    The app checks OWNER_SETUP_KEY (server env, constant-time) and then
--    calls create_initial_workspace through the secret-key client. That RPC
--    is service_role only; create_workspace() (Migration 1, callable by any
--    signed-in user) is dropped, so no client can create a workspace
--    directly any more.
--    The lock is private.instance_setup, a single row. create_initial_workspace
--    takes it FOR UPDATE, so two concurrent calls run one after the other; the
--    second sees completed_at set and is refused (55000 / onboarding_closed).
--    Once set, completed_at never clears: deleting the workspace later does
--    not reopen onboarding. Any existing workspace also closes it (backfill).
--    is_onboarding_open() tells a signed-in user only whether setup is open.
--
-- 2. Workspace join code (one per workspace, reusable)
--    An Owner/Admin rotates the code (rotate_workspace_join_code): 12
--    characters from Crockford base32 (no I, L, O, U), 60 random bits from
--    pgcrypto's CSPRNG, shown once as XXXX-XXXX-XXXX. Only the SHA-256 hex
--    digest of the normalised code is stored; users can't read code_hash
--    (column grants) or write the table directly. disable_workspace_join_code
--    turns it off at once.
--    join_workspace_with_code lets any signed-in user join as an editor
--    (level editor or intern): one transaction adds the membership and the
--    editors row. Input is normalised: ASCII spaces and hyphens removed,
--    ASCII letters upper-cased, and O → 0, I / L → 1 (Crockford). Unknown, malformed and
--    disabled codes all get one answer ('invalid'). Failed attempts are
--    recorded and a user is held off after 5 failures in 15 minutes. The
--    function returns its outcome as a row instead of raising, so a failed
--    attempt's record commits.
-- =============================================================================

create extension if not exists pgcrypto with schema extensions;

-- =============================================================================
-- 1. Locked onboarding
-- =============================================================================

create table private.instance_setup (
  id           boolean primary key default true check (id),
  completed_at timestamptz,
  -- Durable snapshots, no FKs: deleting the account or the workspace never
  -- clears the lock.
  completed_by uuid,
  workspace_id bigint,
  constraint instance_setup_completed_pair check ((completed_at is null) = (workspace_id is null))
);

comment on table private.instance_setup is
  'Single row. completed_at is set by create_initial_workspace and never '
  'cleared, so the one-time owner setup can only happen once.';

-- Backfill: a database that already has a workspace is already set up.
insert into private.instance_setup (id, completed_at, workspace_id)
select true, w.created_at, w.id
from (select true as id) one
left join lateral (
  select ws.id, ws.created_at from public.workspaces ws order by ws.id limit 1
) w on true;

-- Guard: the lock row only moves from open to closed, once.
create function private.instance_setup_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'the setup lock row can''t be deleted'
      using errcode = 'check_violation', hint = 'setup_lock_immutable';
  end if;
  if old.completed_at is not null then
    raise exception 'one-time setup is already complete'
      using errcode = 'check_violation', hint = 'setup_lock_immutable';
  end if;
  return new;
end;
$$;

create trigger instance_setup_guard
  before update or delete on private.instance_setup
  for each row execute function private.instance_setup_guard();

-- Whether the one-time owner setup may still run. Reveals one bit only.
create function public.is_onboarding_open()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select not exists (select 1 from private.instance_setup s where s.completed_at is not null)
     and not exists (select 1 from public.workspaces);
$$;

-- The one-time owner setup. service_role only: the app calls it after it
-- checked OWNER_SETUP_KEY. Creates the workspace and its owner membership
-- (a trigger adds the default settings) and closes onboarding for good.
create function public.create_initial_workspace(p_owner uuid, p_name text)
returns bigint
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_name  text := btrim(p_name);
  v_setup private.instance_setup;
  v_id    bigint;
begin
  if v_name is null or char_length(v_name) not between 1 and 120 then
    raise exception 'a workspace name is 1 to 120 characters'
      using errcode = '22023', hint = 'invalid_workspace_name';
  end if;
  if p_owner is null or not exists (select 1 from auth.users u where u.id = p_owner) then
    raise exception 'owner account not found'
      using errcode = '22023', hint = 'owner_not_found';
  end if;

  -- The lock: concurrent calls queue here, and each re-reads the row.
  select s.* into v_setup from private.instance_setup s where s.id for update;
  if not found or v_setup.completed_at is not null
     or exists (select 1 from public.workspaces) then
    raise exception 'onboarding is closed'
      using errcode = 'object_not_in_prerequisite_state', hint = 'onboarding_closed';
  end if;

  insert into public.workspaces (name, created_by)
  values (v_name, p_owner)
  returning id into v_id;

  insert into public.workspace_members (workspace_id, user_id, role)
  values (v_id, p_owner, 'owner');

  update private.instance_setup s
     set completed_at = clock_timestamp(),
         completed_by = p_owner,
         workspace_id = v_id
   where s.id;

  return v_id;
end;
$$;

-- No more self-service workspaces: the only way in is the setup above.
drop function public.create_workspace(text);

-- =============================================================================
-- 2. Workspace join code
-- =============================================================================

-- Crockford base32 normalisation: drop ASCII whitespace and hyphens,
-- upper-case ASCII letters only (upper() could turn a non-ASCII letter such
-- as a dotless i into an ASCII one), read O as 0 and I / L as 1. Pure, and
-- the same steps as normalizeJoinCode in src/lib/validation/join-code.ts.
create function private.normalize_join_code(p_code text)
returns text
language sql
immutable
set search_path = ''
as $$
  select translate(
    regexp_replace(p_code, '[ \t\n\r\f\v-]', '', 'g'),
    'abcdefghijklmnopqrstuvwxyzOIL',
    'ABCDEFGH1JK1MN0PQRSTUVWXYZ011'
  );
$$;

-- A normalised code: exactly 12 Crockford base32 characters.
create function private.is_join_code(p_code text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_code is not null and p_code ~ '^[0-9A-HJKMNP-TV-Z]{12}$';
$$;

create function private.join_code_hash(p_code text)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(extensions.digest(p_code, 'sha256'), 'hex');
$$;

create table public.workspace_join_codes (
  workspace_id bigint primary key references public.workspaces (id) on delete cascade,
  code_hash    text   not null unique check (code_hash ~ '^[0-9a-f]{64}$'),
  enabled      boolean not null default true,
  rotated_at   timestamptz not null default clock_timestamp(),
  -- Durable audit snapshots, no FK to auth.users.
  rotated_by   uuid,
  disabled_at  timestamptz,
  disabled_by  uuid,
  constraint workspace_join_codes_enabled_state check (enabled = (disabled_at is null)),
  constraint workspace_join_codes_disabled_by_needs_time check (disabled_at is not null or disabled_by is null),
  constraint workspace_join_codes_disabled_order check (disabled_at is null or disabled_at >= rotated_at)
);

comment on table public.workspace_join_codes is
  'One reusable join code per workspace for editor / intern self-onboarding. '
  'Only the SHA-256 of the normalised code is stored. Rotate, disable and '
  'join through the RPCs.';

-- Failed join attempts, per user, for the throttle in join_workspace_with_code.
create table private.join_code_attempts (
  id           bigint generated always as identity primary key,
  user_id      uuid not null references auth.users (id) on delete cascade,
  attempted_at timestamptz not null default clock_timestamp()
);

create index join_code_attempts_user_time_idx
  on private.join_code_attempts (user_id, attempted_at);

-- -----------------------------------------------------------------------------
-- RPC: rotate (Owner/Admin). Makes a new code, enables it, returns it once.
-- -----------------------------------------------------------------------------
create function public.rotate_workspace_join_code(p_workspace_id bigint)
returns table (
  code       text,
  enabled    boolean,
  rotated_at timestamptz
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_user     uuid := (select auth.uid());
  v_alphabet constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  v_bytes    bytea;
  v_code     text := '';
  v_now      timestamptz;
begin
  if v_user is null then
    raise exception 'must be signed in' using errcode = '42501';
  end if;
  if not coalesce(private.has_workspace_role(p_workspace_id, '{owner,admin}'), false) then
    raise exception 'workspace % not found', p_workspace_id
      using errcode = 'P0002', hint = 'workspace_not_found';
  end if;

  -- 12 random bytes, 5 bits each (256 is a multiple of 32, so no bias).
  v_bytes := extensions.gen_random_bytes(12);
  for i in 0..11 loop
    v_code := v_code || substr(v_alphabet, (get_byte(v_bytes, i) & 31) + 1, 1);
  end loop;

  v_now := clock_timestamp();
  insert into public.workspace_join_codes as j
    (workspace_id, code_hash, enabled, rotated_at, rotated_by, disabled_at, disabled_by)
  values
    (p_workspace_id, private.join_code_hash(v_code), true, v_now, v_user, null, null)
  on conflict (workspace_id) do update
    set code_hash   = excluded.code_hash,
        enabled     = true,
        rotated_at  = excluded.rotated_at,
        rotated_by  = excluded.rotated_by,
        disabled_at = null,
        disabled_by = null;

  return query select
    substr(v_code, 1, 4) || '-' || substr(v_code, 5, 4) || '-' || substr(v_code, 9, 4),
    true,
    v_now;
end;
$$;

-- -----------------------------------------------------------------------------
-- RPC: disable (Owner/Admin). Idempotent; returns the code's state.
-- -----------------------------------------------------------------------------
create function public.disable_workspace_join_code(p_workspace_id bigint)
returns table (
  enabled     boolean,
  rotated_at  timestamptz,
  disabled_at timestamptz
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_user uuid := (select auth.uid());
begin
  if v_user is null then
    raise exception 'must be signed in' using errcode = '42501';
  end if;
  if not coalesce(private.has_workspace_role(p_workspace_id, '{owner,admin}'), false) then
    raise exception 'workspace % not found', p_workspace_id
      using errcode = 'P0002', hint = 'workspace_not_found';
  end if;

  update public.workspace_join_codes j
     set enabled     = false,
         disabled_at = greatest(clock_timestamp(), j.rotated_at),
         disabled_by = v_user
   where j.workspace_id = p_workspace_id
     and j.enabled;

  return query
    select coalesce(j.enabled, false), j.rotated_at, j.disabled_at
    from (select 1) one
    left join public.workspace_join_codes j on j.workspace_id = p_workspace_id;
end;
$$;

-- -----------------------------------------------------------------------------
-- RPC: join with a code (any signed-in user).
--   outcome: joined | invalid | throttled | already_member | editor_profile_exists
--   Only 'joined' fills workspace_id, role, editor_id and level; only
--   'throttled' fills retry_after_seconds.
-- -----------------------------------------------------------------------------
create function public.join_workspace_with_code(
  p_code         text,
  p_display_name text,
  p_level        public.editor_level
)
returns table (
  outcome             text,
  workspace_id        bigint,
  role                public.workspace_role,
  editor_id           bigint,
  level               public.editor_level,
  retry_after_seconds integer
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_user        uuid := (select auth.uid());
  v_name        text := btrim(p_display_name);
  v_code        text;
  v_window      constant interval := interval '15 minutes';
  v_max_fails   constant integer := 5;
  v_now         timestamptz;
  v_fails       integer;
  v_oldest      timestamptz;
  v_workspace   bigint;
  v_editor      bigint;
begin
  if v_user is null then
    raise exception 'must be signed in' using errcode = '42501';
  end if;
  if v_name is null or char_length(v_name) not between 1 and 120 then
    raise exception 'display name is 1 to 120 characters'
      using errcode = '22023', hint = 'invalid_display_name';
  end if;
  if p_level is null then
    raise exception 'level is editor or intern'
      using errcode = '22023', hint = 'invalid_level';
  end if;

  -- One join attempt per user at a time, so the throttle count is exact.
  perform pg_advisory_xact_lock(hashtextextended('join_workspace_with_code:' || v_user::text, 0));

  v_now := clock_timestamp();
  delete from private.join_code_attempts a
   where a.user_id = v_user and a.attempted_at <= v_now - v_window;

  select count(*), min(a.attempted_at) into v_fails, v_oldest
  from private.join_code_attempts a
  where a.user_id = v_user;

  if v_fails >= v_max_fails then
    return query select 'throttled'::text, null::bigint, null::public.workspace_role, null::bigint,
      null::public.editor_level,
      greatest(1, ceil(extract(epoch from (v_oldest + v_window - v_now))))::integer;
    return;
  end if;

  v_code := private.normalize_join_code(p_code);
  if private.is_join_code(v_code) then
    -- FOR SHARE: a concurrent disable or rotate waits for this join.
    select j.workspace_id into v_workspace
    from public.workspace_join_codes j
    where j.code_hash = private.join_code_hash(v_code)
      and j.enabled
    for share;
  end if;

  if v_workspace is null then
    insert into private.join_code_attempts (user_id, attempted_at) values (v_user, v_now);
    return query select 'invalid'::text, null::bigint, null::public.workspace_role, null::bigint,
      null::public.editor_level, null::integer;
    return;
  end if;

  if exists (
    select 1 from public.workspace_members m
    where m.workspace_id = v_workspace and m.user_id = v_user
  ) then
    return query select 'already_member'::text, null::bigint, null::public.workspace_role, null::bigint,
      null::public.editor_level, null::integer;
    return;
  end if;

  if exists (
    select 1 from public.editors e
    where e.workspace_id = v_workspace and e.user_id = v_user
  ) then
    return query select 'editor_profile_exists'::text, null::bigint, null::public.workspace_role, null::bigint,
      null::public.editor_level, null::integer;
    return;
  end if;

  insert into public.workspace_members (workspace_id, user_id, role)
  values (v_workspace, v_user, 'editor');

  insert into public.editors (workspace_id, user_id, display_name, level, is_active)
  values (v_workspace, v_user, v_name, p_level, true)
  returning id into v_editor;

  -- A successful join clears the user's failure count.
  delete from private.join_code_attempts a where a.user_id = v_user;

  return query select 'joined'::text, v_workspace, 'editor'::public.workspace_role, v_editor,
    p_level, null::integer;
end;
$$;

-- =============================================================================
-- Privileges & RLS
-- =============================================================================

-- Private tables: nobody but the definer functions (and service_role).
revoke all on private.instance_setup, private.join_code_attempts from public, anon, authenticated;
alter table private.instance_setup enable row level security;
alter table private.join_code_attempts enable row level security;

revoke all on function private.instance_setup_guard() from public, anon, authenticated;
revoke all on function
  private.normalize_join_code(text),
  private.is_join_code(text),
  private.join_code_hash(text)
from public, anon, authenticated;

revoke all on function public.is_onboarding_open() from public, anon;
grant execute on function public.is_onboarding_open() to authenticated, service_role;

revoke all on function public.create_initial_workspace(uuid, text) from public, anon, authenticated;
grant execute on function public.create_initial_workspace(uuid, text) to service_role;

revoke all on function public.rotate_workspace_join_code(bigint) from public, anon;
grant execute on function public.rotate_workspace_join_code(bigint) to authenticated;

revoke all on function public.disable_workspace_join_code(bigint) from public, anon;
grant execute on function public.disable_workspace_join_code(bigint) to authenticated;

revoke all on function public.join_workspace_with_code(text, text, public.editor_level) from public, anon;
grant execute on function public.join_workspace_with_code(text, text, public.editor_level) to authenticated;

-- Users read every column but code_hash and write nothing directly.
revoke all on public.workspace_join_codes from anon, authenticated;
grant select (workspace_id, enabled, rotated_at, rotated_by, disabled_at, disabled_by)
  on public.workspace_join_codes to authenticated;
grant all on public.workspace_join_codes to service_role;

alter table public.workspace_join_codes enable row level security;

create policy workspace_join_codes_select on public.workspace_join_codes
  for select to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));
