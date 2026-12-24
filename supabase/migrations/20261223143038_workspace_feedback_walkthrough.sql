-- Migration 23: in-app feedback and the first-time walkthrough's progress.
-- Both are open to every workspace member, editors included. Neither holds nor
-- returns metrics.

-- =============================================================================
-- Feedback and bug reports
-- =============================================================================
create table public.workspace_feedback (
  id           bigint generated always as identity primary key,
  workspace_id bigint not null references public.workspaces (id) on delete cascade,
  user_id      uuid   not null default auth.uid() references auth.users (id) on delete cascade,
  -- Filled in by the trigger; the default never passes the check.
  user_role    text   not null default '' check (user_role in ('owner', 'admin', 'editor')),
  kind         text   not null check (kind in ('bug', 'feature', 'general')),
  message      text   not null check (char_length(btrim(message)) between 5 and 2000),
  -- The page's shape only ("/briefs/[id]"): no query, fragment, number or UUID.
  route        text check (
    route is null
    or (char_length(route) <= 200 and route ~ '^/(([a-z][a-z0-9-]{0,29}|\[id\])(/([a-z][a-z0-9-]{0,29}|\[id\]))*)?$')
  ),
  created_at   timestamptz not null default now()
);
create index workspace_feedback_workspace_created_idx on public.workspace_feedback (workspace_id, created_at desc);
create index workspace_feedback_user_created_idx on public.workspace_feedback (user_id, created_at desc);

comment on table public.workspace_feedback is
  'Feedback and bug reports sent from the app. Insert only for members; the author and Owner/Admin can read.';
comment on column public.workspace_feedback.user_role is 'The author''s role when it was sent, set by the database.';

-- Fills in who sent it and enforces the limit (10 per 10 minutes per user,
-- across workspaces). A trigger, so a direct PostgREST insert is limited too.
-- Clients can't delete rows, so the rows themselves are the count.
create function private.workspace_feedback_before_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  c_limit  constant integer  := 10;
  c_window constant interval := interval '10 minutes';
  v_user   uuid := (select auth.uid());
  v_now    timestamptz;
  v_count  integer;
  v_oldest timestamptz;
begin
  new.message := btrim(new.message, E' \t\r\n');
  if v_user is null then
    return new; -- service_role and seeds name the author themselves
  end if;

  select m.role::text into new.user_role
  from public.workspace_members m
  where m.workspace_id = new.workspace_id and m.user_id = v_user;
  if not found then
    raise exception 'not a member of this workspace' using errcode = '42501';
  end if;

  -- One submission at a time per user, so parallel ones can't share a slot.
  perform pg_advisory_xact_lock(hashtextextended('workspace_feedback:' || v_user::text, 0));
  v_now := clock_timestamp();

  select count(*)::integer, min(f.created_at) into v_count, v_oldest
  from public.workspace_feedback f
  where f.user_id = v_user and f.created_at > v_now - c_window;
  if v_count >= c_limit then
    -- PostgREST answers PT429 with HTTP 429. DETAIL is the wait in seconds.
    raise exception 'too many feedback submissions' using
      errcode = 'PT429',
      hint    = 'feedback_throttled',
      detail  = greatest(1, ceil(extract(epoch from (v_oldest + c_window - v_now))))::integer::text;
  end if;

  new.user_id := v_user;
  new.created_at := v_now;
  return new;
end;
$$;
comment on function private.workspace_feedback_before_insert() is
  'Sets the author, role and time of a feedback row and limits a user to 10 per 10 minutes (PT429 feedback_throttled).';

create trigger workspace_feedback_before_insert
  before insert on public.workspace_feedback
  for each row execute function private.workspace_feedback_before_insert();

-- =============================================================================
-- First-time walkthrough
-- =============================================================================
create table public.workspace_walkthrough_state (
  workspace_id    bigint not null references public.workspaces (id) on delete cascade,
  user_id         uuid   not null default auth.uid() references auth.users (id) on delete cascade,
  status          text   not null default 'active' check (status in ('active', 'completed', 'dismissed')),
  -- Every role's steps; the API narrows them to the caller's role. A role can
  -- change later, so steps of an earlier role may stay here.
  completed_steps text[] not null default '{}' check (
    completed_steps <@ array['connect_data', 'add_editors', 'assign_ads', 'explore_library', 'view_performance', 'manage_tags']
    and cardinality(completed_steps) <= 6
  ),
  updated_at      timestamptz not null default now(),
  primary key (workspace_id, user_id)
);
create index workspace_walkthrough_state_user_idx on public.workspace_walkthrough_state (user_id);

comment on table public.workspace_walkthrough_state is
  'Each member''s progress through the first-time walkthrough of a workspace. No row means not started.';

create trigger workspace_walkthrough_state_set_updated_at
  before update on public.workspace_walkthrough_state
  for each row execute function private.set_updated_at();

-- =============================================================================
-- Access
-- =============================================================================
alter table public.workspace_feedback          enable row level security;
alter table public.workspace_feedback          force  row level security;
alter table public.workspace_walkthrough_state enable row level security;
alter table public.workspace_walkthrough_state force  row level security;

revoke all on public.workspace_feedback, public.workspace_walkthrough_state from public, anon, authenticated;
grant all on public.workspace_feedback, public.workspace_walkthrough_state to service_role;

-- No grant on user_id, user_role or the times: the database sets them.
grant select, insert (workspace_id, kind, message, route) on public.workspace_feedback to authenticated;
grant select, insert (workspace_id, status, completed_steps), update (status, completed_steps)
  on public.workspace_walkthrough_state to authenticated;

create policy workspace_feedback_select on public.workspace_feedback
  for select to authenticated using (
    (user_id = (select auth.uid()) and workspace_id in (select private.user_workspace_ids()))
    or (select private.has_workspace_role(workspace_id, '{owner,admin}'))
  );
create policy workspace_feedback_insert on public.workspace_feedback
  for insert to authenticated with check (
    user_id = (select auth.uid()) and workspace_id in (select private.user_workspace_ids())
  );

create policy workspace_walkthrough_state_select on public.workspace_walkthrough_state
  for select to authenticated using (
    user_id = (select auth.uid()) and workspace_id in (select private.user_workspace_ids())
  );
create policy workspace_walkthrough_state_insert on public.workspace_walkthrough_state
  for insert to authenticated with check (
    user_id = (select auth.uid()) and workspace_id in (select private.user_workspace_ids())
  );
create policy workspace_walkthrough_state_update on public.workspace_walkthrough_state
  for update to authenticated using (
    user_id = (select auth.uid()) and workspace_id in (select private.user_workspace_ids())
  ) with check (
    user_id = (select auth.uid()) and workspace_id in (select private.user_workspace_ids())
  );

revoke all on function private.workspace_feedback_before_insert() from public, anon, authenticated;
