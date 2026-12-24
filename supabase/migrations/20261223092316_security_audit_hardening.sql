-- Security audit fixes.
--   1. editors.notes: only Owners and Admins can read it, through
--      get_editor_notes(). `authenticated` loses SELECT on the column, so an
--      editor's own session can't read it through PostgREST, not even on their
--      own row (editors_select RLS shows them that row).
--   2. set_meta_token: the caller is authorised before the connection row is
--      locked, and a missing connection answers like another tenant's.
--   3. claim_avatar_upload(): a per-user limit on avatar uploads.

-- =============================================================================
-- 1. editors.notes
-- =============================================================================

-- Revoking the table privilege also revokes any column-level SELECT.
revoke select on public.editors from authenticated;
-- A column added later must be granted here on purpose.
grant select (
  id, workspace_id, user_id, display_name, is_active, created_at, updated_at,
  level, avatar_url, weekly_output_target
) on public.editors to authenticated;

comment on column public.editors.notes is
  'Private Owner/Admin note about the editor (<= 500 characters). `authenticated` can''t select it; '
  'Owners and Admins read it with get_editor_notes(). Editors never see it, not even their own.';

-- One jsonb object (editor id -> note), so PostgREST's row cap can't cut it.
create function public.get_editor_notes(p_workspace_id bigint, p_editor_ids bigint[] default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if (select auth.uid()) is null
     or private.has_workspace_role(p_workspace_id, '{owner,admin}') is not true
  then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  return coalesce(
    (
      select jsonb_object_agg(e.id::text, e.notes)
      from public.editors e
      where e.workspace_id = p_workspace_id
        and e.notes is not null
        and (p_editor_ids is null or e.id = any (p_editor_ids))
    ),
    '{}'::jsonb
  );
end;
$$;

comment on function public.get_editor_notes(bigint, bigint[]) is
  'Owner/Admin only: {"<editor id>": "<note>"} for the editors of a workspace that have a note.';

revoke all on function public.get_editor_notes(bigint, bigint[]) from public, anon;
grant execute on function public.get_editor_notes(bigint, bigint[]) to authenticated;

-- =============================================================================
-- 2. set_meta_token
-- =============================================================================
create or replace function public.set_meta_token(
  p_connection_id bigint,
  p_token text,
  p_expires_at timestamptz default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user         uuid := (select auth.uid());
  v_workspace_id bigint;
  v_conn         public.meta_connections%rowtype;
  v_secret_id    uuid;
begin
  if p_token is null or char_length(p_token) < 20 then
    raise exception 'token looks invalid' using errcode = '22023';
  end if;

  -- No lock yet: a caller without rights must not be able to block a sync.
  select c.workspace_id into v_workspace_id
  from public.meta_connections c
  where c.id = p_connection_id;

  -- A missing connection has no workspace, so it fails the same check as
  -- another tenant's: the answer never says whether the id exists.
  if v_user is not null
     and private.has_workspace_role(v_workspace_id, '{owner,admin}') is not true
  then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  select * into v_conn
  from public.meta_connections c
  where c.id = p_connection_id and c.workspace_id = v_workspace_id
  for update;
  if not found then
    if v_user is not null then -- deleted since the check
      raise exception 'not allowed' using errcode = '42501';
    end if;
    raise exception 'connection not found' using errcode = 'P0002';
  end if;

  if v_conn.access_token_secret_id is null then
    v_secret_id := vault.create_secret(
      p_token,
      'meta_connection_' || v_conn.id,
      'Meta access token for meta_connections.id = ' || v_conn.id
    );
  else
    v_secret_id := v_conn.access_token_secret_id;
    perform vault.update_secret(v_secret_id, p_token);
  end if;

  update public.meta_connections
  set access_token_secret_id = v_secret_id,
      token_expires_at = p_expires_at,
      last_sync_error = null
  where id = v_conn.id;
end;
$$;

-- =============================================================================
-- 3. Avatar upload limit: 20 uploads per 10 minutes and user
-- =============================================================================
create table private.avatar_upload_attempts (
  id           bigint generated always as identity primary key,
  user_id      uuid not null references auth.users (id) on delete cascade,
  attempted_at timestamptz not null default clock_timestamp()
);

create index avatar_upload_attempts_user_time_idx
  on private.avatar_upload_attempts (user_id, attempted_at);

alter table private.avatar_upload_attempts enable row level security;
revoke all on private.avatar_upload_attempts from public, anon, authenticated;

create function public.claim_avatar_upload()
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user     uuid := (select auth.uid());
  v_max      constant integer := 20;
  v_window   constant interval := interval '10 minutes';
  v_now      timestamptz;
  v_attempts integer;
  v_oldest   timestamptz;
begin
  if v_user is null then
    raise exception 'must be signed in' using errcode = '42501';
  end if;

  -- One claim at a time per user, so parallel uploads can't pass the limit.
  perform pg_advisory_xact_lock(hashtextextended('claim_avatar_upload:' || v_user::text, 0));

  v_now := clock_timestamp();
  delete from private.avatar_upload_attempts a
  where a.user_id = v_user and a.attempted_at <= v_now - v_window;

  select count(*), min(a.attempted_at) into v_attempts, v_oldest
  from private.avatar_upload_attempts a
  where a.user_id = v_user;

  if v_attempts >= v_max then
    return greatest(1, ceil(extract(epoch from (v_oldest + v_window - v_now))))::integer;
  end if;

  insert into private.avatar_upload_attempts (user_id, attempted_at) values (v_user, v_now);
  return 0;
end;
$$;

comment on function public.claim_avatar_upload() is
  'Counts one avatar upload for the caller: 0 = go ahead, otherwise the seconds to wait (20 per 10 minutes).';

revoke all on function public.claim_avatar_upload() from public, anon;
grant execute on function public.claim_avatar_upload() to authenticated;
