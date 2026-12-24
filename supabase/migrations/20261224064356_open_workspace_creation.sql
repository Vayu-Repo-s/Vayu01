-- Migration 26: anyone signed in with a confirmed email may create workspaces.
--
--   A self-hosted copy is free and unlimited: no setup key, no invitation from
--   an operator. This removes both older gates:
--     - Migration 8's one-time owner setup (private.instance_setup,
--       is_onboarding_open, create_initial_workspace);
--     - Migration 14's creation grants (private.workspace_creation_grants and
--       the issue, list, revoke and redeem RPCs).
--   Migration 8's join codes and Migration 14's tenant hardening stay.
--
--   Copies that sell plans use create_self_serve_workspace (Migration 25), all
--   others create_free_workspace. The server picks one, so both are
--   service_role only: a client that could call the free one would skip the
--   plan. Existing workspaces, their members and their data are untouched.

-- Fail fast instead of queueing behind a long transaction.
set lock_timeout = '5s';

-- ===========================================================================
-- 1. Free creation
-- ===========================================================================
create function public.create_free_workspace(p_user_id uuid, p_name text)
returns bigint
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_name text := btrim(p_name);
  v_id   bigint;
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

  -- The workspaces trigger adds the default settings. No workspace_billing
  -- row: that means never billed, full access.
  insert into public.workspaces (name, created_by)
  values (v_name, p_user_id)
  returning id into v_id;
  insert into public.workspace_members (workspace_id, user_id, role)
  values (v_id, p_user_id, 'owner');
  return v_id;
end;
$$;

comment on function public.create_free_workspace(uuid, text) is
  'Creates a never-billed workspace owned by p_user_id. service_role only: the server calls it only while billing is off.';

revoke all on function public.create_free_workspace(uuid, text) from public, anon, authenticated;
grant execute on function public.create_free_workspace(uuid, text) to service_role;

-- ===========================================================================
-- 2. Remove the creation grants (Migration 14)
-- ===========================================================================
drop function public.redeem_workspace_creation_grant(text, text);
drop function public.revoke_workspace_creation_grant(bigint);
drop function public.list_workspace_creation_grants();
drop function public.issue_workspace_creation_grant(text, integer);
drop table private.workspace_creation_grants;
drop function private.workspace_creation_grants_guard_update();

-- ===========================================================================
-- 3. Remove the one-time owner setup (Migration 8)
-- ===========================================================================
drop function public.create_initial_workspace(uuid, text);
drop function public.is_onboarding_open();
drop table private.instance_setup;
drop function private.instance_setup_guard();

reset lock_timeout;
