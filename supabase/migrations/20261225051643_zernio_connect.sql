-- Migration 28: connect Meta ad accounts through Zernio.
--   1. Where a connection gets its data: provider on meta_connections.
--   2. One Zernio profile and login per workspace, for the server only.
--   3. set_meta_token marks the connection as a token connection, and lets go
--      of a Zernio login nothing uses any more.
--   4. Connecting an ad account through Zernio.
--   5. Disconnecting: the account becomes CSV-only and keeps its history.

-- -----------------------------------------------------------------------------
-- 1. Provider of a connection
-- -----------------------------------------------------------------------------
-- meta_token: a token in Vault. zernio: the workspace's Zernio login.
-- csv_only: neither, so nothing outside is ever called.
create type public.meta_connection_provider as enum ('meta_token', 'zernio', 'csv_only');

-- Clients have no insert or update grant on the column: a row they create
-- starts as csv_only and only the functions below change it.
alter table public.meta_connections
  add column provider public.meta_connection_provider not null default 'csv_only';

-- updated_at is the lease of a running sync, so the backfill leaves it alone.
alter table public.meta_connections disable trigger meta_connections_set_updated_at;
update public.meta_connections
set provider = 'meta_token'
where access_token_secret_id is not null;
alter table public.meta_connections enable trigger meta_connections_set_updated_at;

-- A saved token and the provider can never disagree.
alter table public.meta_connections
  add constraint meta_connections_provider_token
  check ((provider = 'meta_token') = (access_token_secret_id is not null));

-- -----------------------------------------------------------------------------
-- 2. Zernio profile and login of a workspace
-- -----------------------------------------------------------------------------
-- One Zernio API key reaches every customer's accounts, so these ids are what
-- keeps workspaces apart. The server reads them by workspace; no client can
-- read or write them, and no id is ever taken from a request.
create table public.workspace_zernio (
  workspace_id        bigint primary key references public.workspaces (id) on delete cascade,
  -- Our name for the profile at Zernio. Random, because databases that share
  -- one API key (local, production) also share workspace ids.
  external_id         uuid not null unique default gen_random_uuid(),
  zernio_profile_id   text unique,
  zernio_account_id   text unique,
  -- A login no connection uses any more, until Zernio confirms it is removed.
  removing_account_id text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint workspace_zernio_ids_shape check (
    zernio_profile_id ~ '^[A-Za-z0-9_-]{1,64}$'
    and zernio_account_id ~ '^[A-Za-z0-9_-]{1,64}$'
    and removing_account_id ~ '^[A-Za-z0-9_-]{1,64}$'
  ),
  constraint workspace_zernio_account_needs_profile check (
    zernio_account_id is null or zernio_profile_id is not null
  )
);

create trigger workspace_zernio_set_updated_at
  before update on public.workspace_zernio
  for each row execute function private.set_updated_at();

alter table public.workspace_zernio enable row level security;
revoke all on public.workspace_zernio from public, anon, authenticated;
grant select, insert, update, delete on public.workspace_zernio to service_role;

-- -----------------------------------------------------------------------------
-- 3. set_meta_token
-- -----------------------------------------------------------------------------
-- When no connection of the workspace uses its Zernio login any more, the login
-- moves to removing_account_id for the server to remove at Zernio. The caller
-- holds the lock on the workspace_zernio row.
create function private.release_unused_zernio_login(p_workspace_id bigint)
returns void
language sql
volatile
set search_path to ''
as $$
  update public.workspace_zernio z
  set removing_account_id = z.zernio_account_id,
      zernio_account_id = null
  where z.workspace_id = p_workspace_id
    and z.zernio_account_id is not null
    and not exists (
      select 1 from public.meta_connections c
      where c.workspace_id = p_workspace_id and c.provider = 'zernio'
    );
$$;
revoke all on function private.release_unused_zernio_login(bigint)
  from public, anon, authenticated;

-- As in Migration 16, plus the provider and the Zernio login it may replace.
create or replace function public.set_meta_token(
  p_connection_id bigint,
  p_token text,
  p_expires_at timestamptz default null
)
returns void
language plpgsql
security definer
set search_path to ''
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

  -- Before the connection, in the order connect_zernio_ad_account locks.
  perform 1 from public.workspace_zernio z where z.workspace_id = v_workspace_id for update;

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
      provider = 'meta_token',
      token_expires_at = p_expires_at,
      last_sync_error = null
  where id = v_conn.id;

  if v_conn.provider = 'zernio' then
    perform private.release_unused_zernio_login(v_workspace_id);
  end if;
end;
$$;

-- -----------------------------------------------------------------------------
-- 4. Connect an ad account through Zernio
-- -----------------------------------------------------------------------------
-- A sync that is running holds the connection for 15 minutes at most
-- (STALE_SYNC_MS in src/lib/meta/sync-guards.ts).
create function private.meta_sync_is_running(p_connection public.meta_connections)
returns boolean
language sql
stable
set search_path to ''
as $$
  select p_connection.status = 'syncing'
     and p_connection.updated_at > now() - interval '15 minutes';
$$;
revoke all on function private.meta_sync_is_running(public.meta_connections)
  from public, anon, authenticated;

-- Creates the workspace's connection for the ad account, or moves an existing
-- one (a pasted token or CSV-only) to Zernio with its history. The server
-- checks the caller's role and that the login reaches the ad account first;
-- p_zernio_account_id is the login it checked, so one replaced since fails.
create function public.connect_zernio_ad_account(
  p_workspace_id bigint,
  p_zernio_account_id text,
  p_ad_account_id text,
  p_display_name text default null,
  p_currency text default null,
  p_timezone_name text default null
)
returns table (connection_id bigint, created boolean)
language plpgsql
volatile
security definer
set search_path to ''
as $$
declare
  v_conn public.meta_connections%rowtype;
begin
  perform 1
  from public.workspace_zernio z
  where z.workspace_id = p_workspace_id and z.zernio_account_id = p_zernio_account_id
  for update;
  if not found then
    raise exception 'no Meta login for this workspace'
      using errcode = 'P0002', hint = 'zernio_not_connected';
  end if;

  insert into public.meta_connections
    (workspace_id, ad_account_id, display_name, currency, timezone_name, provider)
  values
    (p_workspace_id, p_ad_account_id, p_display_name, p_currency, p_timezone_name, 'zernio')
  on conflict (workspace_id, ad_account_id) do nothing
  returning id into connection_id;
  if found then
    created := true;
    return next;
    return;
  end if;

  select * into strict v_conn
  from public.meta_connections c
  where c.workspace_id = p_workspace_id and c.ad_account_id = p_ad_account_id
  for update;

  if private.meta_sync_is_running(v_conn) then
    raise exception 'a sync is running' using errcode = '55006', hint = 'sync_running';
  end if;
  -- Stored amounts are in the connection's currency; never mix two. A currency
  -- Zernio doesn't tell could be another one, so it is refused as well.
  if v_conn.currency is not null and v_conn.currency is distinct from p_currency then
    raise exception 'currency differs' using errcode = '23514', hint = 'currency_mismatch';
  end if;

  update public.meta_connections c
  set provider = 'zernio',
      access_token_secret_id = null,
      token_expires_at = null,
      display_name = coalesce(c.display_name, p_display_name),
      currency = coalesce(c.currency, p_currency),
      timezone_name = coalesce(c.timezone_name, p_timezone_name),
      status = (case when c.last_synced_at is null then 'never_synced' else 'ok' end)::public.sync_status,
      last_sync_error = null,
      -- Meta's wait belongs to the login that ran into it.
      next_sync_allowed_at = case when c.provider = 'zernio' then c.next_sync_allowed_at end
  where c.id = v_conn.id;
  if v_conn.access_token_secret_id is not null then
    delete from vault.secrets s where s.id = v_conn.access_token_secret_id;
  end if;

  connection_id := v_conn.id;
  created := false;
  return next;
end;
$$;
revoke all on function public.connect_zernio_ad_account(bigint, text, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.connect_zernio_ad_account(bigint, text, text, text, text, text)
  to service_role;

-- -----------------------------------------------------------------------------
-- 5. Disconnect
-- -----------------------------------------------------------------------------
-- Drops the token or the Zernio link and keeps every campaign, ad and metric.
-- When no connection of the workspace uses the Zernio login any more, it is
-- returned for the server to remove at Zernio, and stays in
-- removing_account_id until that worked, so a second call retries it.
-- was_provider is what the connection used before the call.
create function public.disconnect_meta_connection(
  p_workspace_id bigint,
  p_connection_id bigint
)
returns table (was_provider public.meta_connection_provider, removing_account_id text)
language plpgsql
volatile
security definer
set search_path to ''
as $$
declare
  v_conn public.meta_connections%rowtype;
begin
  -- Before the connection, in the order connect_zernio_ad_account locks.
  perform 1 from public.workspace_zernio z where z.workspace_id = p_workspace_id for update;

  select * into v_conn
  from public.meta_connections c
  where c.id = p_connection_id and c.workspace_id = p_workspace_id
  for update;
  if not found then
    raise exception 'connection not found' using errcode = 'P0002';
  end if;

  if v_conn.provider <> 'csv_only' then
    if private.meta_sync_is_running(v_conn) then
      raise exception 'a sync is running' using errcode = '55006', hint = 'sync_running';
    end if;
    update public.meta_connections c
    set provider = 'csv_only',
        access_token_secret_id = null,
        token_expires_at = null,
        status = (case when c.last_synced_at is null then 'never_synced' else 'ok' end)::public.sync_status,
        last_sync_error = null,
        next_sync_allowed_at = null
    where c.id = v_conn.id;
    if v_conn.access_token_secret_id is not null then
      delete from vault.secrets s where s.id = v_conn.access_token_secret_id;
    end if;
  end if;

  if v_conn.provider = 'zernio' then
    perform private.release_unused_zernio_login(p_workspace_id);
  end if;

  was_provider := v_conn.provider;
  select z.removing_account_id into removing_account_id
  from public.workspace_zernio z
  where z.workspace_id = p_workspace_id;
  return next;
end;
$$;
revoke all on function public.disconnect_meta_connection(bigint, bigint)
  from public, anon, authenticated;
grant execute on function public.disconnect_meta_connection(bigint, bigint) to service_role;
