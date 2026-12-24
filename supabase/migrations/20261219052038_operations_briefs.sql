-- =============================================================================
-- Section 7: Operations tracking (briefs, revision rounds, Operations Score).
--
-- Workflow (in-app handoff; Google Drive links, no file uploads):
--   1. Owner/Admin creates a brief           -> assigned            (assigned_at)
--   2. The brief's editor accepts            -> in_progress         (accepted_at)
--   3. The editor submits a Drive link       -> waiting_for_review  (first/last_submitted_at)
--   4. Owner/Admin requests a revision       -> revising            (new round, requested_at)
--      the editor submits again              -> waiting_for_review  (round submitted_at)
--   5. Owner/Admin approves                  -> approved            (approved_at)
--   6. Owner/Admin cancels (any open state)  -> cancelled           (cancelled_at)
--
-- Clocks (docs/evaluation-rules.md §3.1, §3.2):
--   Response Time = accepted_at - assigned_at          (cohort: assigned_at)
--   Creation Time = first_submitted_at - accepted_at   (in_progress only)
--   Revision Time = round.submitted_at - round.requested_at (revising only)
--   waiting_for_review never counts, so the owner's review time is paused.
--
-- Writes:
--   - INSERT and metadata UPDATE (title, brief_url, notes, due_at) are plain
--     table writes under RLS (Owner/Admin) with column-level grants, so no
--     user can write status, timestamps, editor_id or the Drive link.
--   - Status changes go only through public.transition_brief (SECURITY
--     DEFINER), which checks who may take each step. A BEFORE UPDATE
--     trigger enforces the state machine for every writer (service_role
--     included); CHECK constraints keep the timestamps consistent.
--
-- Analytics: approved briefs, bucketed by the UTC date of approved_at, feed
-- the Operations metrics and Score in the scoreboard RPCs (migration
-- 20261218163425); Response Time instead uses the accepted, not cancelled
-- briefs ASSIGNED in the period (see private.analytics_ops).
-- analytics_editor_rollup is replaced, and Overall / quadrant now use the
-- Operations Score.
-- =============================================================================

create type public.brief_status as enum (
  'assigned', 'in_progress', 'waiting_for_review', 'revising', 'approved', 'cancelled'
);
create type public.brief_action as enum (
  'accept', 'submit', 'request_revision', 'approve', 'cancel'
);

-- An absolute https:// URL with a DNS host name (no user info, no spaces),
-- at most 2048 characters. Mirrors the API's Zod check.
create function private.is_https_url(p_url text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_url is not null
     and char_length(p_url) <= 2048
     and p_url ~* '^https://([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(:[0-9]{1,5})?([/?#][^[:space:]]*)?$';
$$;

-- =============================================================================
-- Tables
-- =============================================================================
create table public.briefs (
  id                 bigint generated always as identity primary key,
  workspace_id       bigint not null references public.workspaces (id) on delete cascade,
  editor_id          bigint not null,
  product_id         bigint not null,
  role               public.editor_role not null,
  title              text   not null check (char_length(btrim(title)) between 1 and 200),
  brief_url          text   check (brief_url is null or private.is_https_url(brief_url)),
  notes              text   check (notes is null or char_length(notes) <= 5000),
  due_at             timestamptz,
  status             public.brief_status not null default 'assigned',
  assigned_at        timestamptz not null default now(),
  accepted_at        timestamptz,
  first_submitted_at timestamptz,
  last_submitted_at  timestamptz,
  -- Who sent the current cut (auth.uid() at submit). Written only by
  -- transition_brief; approve refuses this user, so unlinking or rebinding
  -- the editor profile after submitting never opens self-approval.
  -- A durable audit snapshot with no FK to auth.users: deleting an account
  -- must never rewrite a closed brief (the guard trigger would refuse it).
  last_submitted_by  uuid,
  approved_at        timestamptz,
  cancelled_at       timestamptz,
  drive_url          text   check (drive_url is null or private.is_https_url(drive_url)),
  revision_count     integer not null default 0 check (revision_count >= 0),
  created_by         uuid default auth.uid(),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),

  foreign key (editor_id, workspace_id)  references public.editors  (id, workspace_id) on delete cascade,
  foreign key (product_id, workspace_id) references public.products (id, workspace_id) on delete cascade,
  unique (id, workspace_id),

  -- Each status carries exactly the timestamps its steps set.
  constraint briefs_status_timestamps check (
    case status
      when 'assigned' then
        accepted_at is null and first_submitted_at is null and last_submitted_at is null
        and approved_at is null and cancelled_at is null and drive_url is null and revision_count = 0
      when 'in_progress' then
        accepted_at is not null and first_submitted_at is null and last_submitted_at is null
        and approved_at is null and cancelled_at is null and drive_url is null and revision_count = 0
      when 'waiting_for_review' then
        accepted_at is not null and first_submitted_at is not null and last_submitted_at is not null
        and approved_at is null and cancelled_at is null and drive_url is not null
      when 'revising' then
        accepted_at is not null and first_submitted_at is not null and last_submitted_at is not null
        and approved_at is null and cancelled_at is null and drive_url is not null and revision_count >= 1
      when 'approved' then
        accepted_at is not null and first_submitted_at is not null and last_submitted_at is not null
        and approved_at is not null and cancelled_at is null and drive_url is not null
      when 'cancelled' then
        cancelled_at is not null and approved_at is null
        -- Cancelled from any open state: the earlier steps' timestamps stay.
        and (first_submitted_at is null or accepted_at is not null)
        and ((first_submitted_at is null) = (last_submitted_at is null))
    end
  ),
  -- Time only moves forward.
  constraint briefs_timestamp_order check (
    (accepted_at is null or accepted_at >= assigned_at)
    and (first_submitted_at is null or first_submitted_at >= accepted_at)
    and (last_submitted_at is null or last_submitted_at >= first_submitted_at)
    and (approved_at is null or approved_at >= last_submitted_at)
    and (cancelled_at is null or cancelled_at >= assigned_at)
  )
);

create index briefs_workspace_status_idx on public.briefs (workspace_id, status, assigned_at desc);
create index briefs_editor_id_idx        on public.briefs (editor_id, assigned_at desc);
create index briefs_product_id_idx       on public.briefs (product_id);
-- Operations analytics: approved briefs of a workspace by approval time, and
-- accepted (not cancelled) briefs by assignment time for Response Time.
create index briefs_workspace_approved_idx
  on public.briefs (workspace_id, approved_at) where status = 'approved';
create index briefs_workspace_responded_idx
  on public.briefs (workspace_id, assigned_at)
  where accepted_at is not null and status <> 'cancelled';

create table public.brief_revisions (
  id           bigint generated always as identity primary key,
  workspace_id bigint not null,
  brief_id     bigint not null,
  round_number integer not null check (round_number >= 1),
  feedback     text   check (feedback is null or char_length(feedback) <= 5000),
  requested_at timestamptz not null default now(),
  requested_by uuid default auth.uid(),
  submitted_at timestamptz,
  -- Who closed the round (auth.uid() at submit); written by transition_brief.
  -- Durable audit snapshot, no FK (see briefs.last_submitted_by).
  submitted_by uuid,
  drive_url    text   check (drive_url is null or private.is_https_url(drive_url)),
  foreign key (brief_id, workspace_id)
    references public.briefs (id, workspace_id) on delete cascade,
  unique (brief_id, round_number),
  constraint brief_revisions_submission check (
    (submitted_at is null) = (drive_url is null)
    and (submitted_at is null or submitted_at >= requested_at)
    and (submitted_by is null or submitted_at is not null)
  )
);
create index brief_revisions_workspace_id_idx on public.brief_revisions (workspace_id);

-- =============================================================================
-- Guards
-- =============================================================================

-- New briefs only for active editors and products (same race-safe pattern
-- as editor_ad_links_guard_insert: FOR SHARE until the insert commits).
create function private.briefs_guard_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  editor_active  boolean;
  product_active boolean;
begin
  if not private.guard_may_check(new.workspace_id) then
    return new;  -- RLS rejects the write before anything is read
  end if;

  select e.is_active into editor_active
  from public.editors e
  where e.id = new.editor_id and e.workspace_id = new.workspace_id
  for share;

  select p.is_active into product_active
  from public.products p
  where p.id = new.product_id and p.workspace_id = new.workspace_id
  for share;

  -- Missing rows are left to the composite FKs (23503).
  if editor_active is false then
    raise exception 'editor % is archived and cannot get a brief', new.editor_id
      using errcode = 'check_violation', hint = 'editor_archived';
  end if;
  if product_active is false then
    raise exception 'product % is archived and cannot get a brief', new.product_id
      using errcode = 'check_violation', hint = 'product_archived';
  end if;
  return new;
end;
$$;

create trigger briefs_guard_insert
  before insert on public.briefs
  for each row execute function private.briefs_guard_insert();

-- The state machine, for every writer. Closed briefs never change; who the
-- brief is for never changes; server-owned columns only move with a legal
-- status step.
create function private.briefs_guard_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.status in ('approved', 'cancelled') then
    raise exception 'brief % is % and can no longer change', old.id, old.status
      using errcode = 'object_not_in_prerequisite_state', hint = 'brief_closed';
  end if;

  if (new.id, new.workspace_id, new.editor_id, new.product_id, new.role,
      new.assigned_at, new.created_by, new.created_at)
     is distinct from
     (old.id, old.workspace_id, old.editor_id, old.product_id, old.role,
      old.assigned_at, old.created_by, old.created_at)
  then
    raise exception 'a brief''s editor, product, role and assignment never change; cancel it and create a new one'
      using errcode = 'check_violation', hint = 'brief_immutable';
  end if;

  if new.status is distinct from old.status then
    if not (
      (old.status = 'assigned'           and new.status = 'in_progress')
      or (old.status = 'in_progress'     and new.status = 'waiting_for_review')
      or (old.status = 'waiting_for_review' and new.status in ('revising', 'approved'))
      or (old.status = 'revising'        and new.status = 'waiting_for_review')
      or new.status = 'cancelled'
    ) then
      raise exception 'a brief cannot go from % to %', old.status, new.status
        using errcode = 'object_not_in_prerequisite_state', hint = 'brief_invalid_transition';
    end if;
  elsif (new.accepted_at, new.first_submitted_at, new.last_submitted_at, new.last_submitted_by,
         new.approved_at, new.cancelled_at, new.drive_url, new.revision_count)
        is distinct from
        (old.accepted_at, old.first_submitted_at, old.last_submitted_at, old.last_submitted_by,
         old.approved_at, old.cancelled_at, old.drive_url, old.revision_count)
  then
    raise exception 'workflow fields change only with a status step'
      using errcode = 'object_not_in_prerequisite_state', hint = 'brief_invalid_transition';
  end if;

  -- Monotonic: never before the previous update or any workflow timestamp
  -- (transition_brief's event time can be ahead of now()).
  new.updated_at := greatest(
    clock_timestamp(), old.updated_at, new.accepted_at, new.first_submitted_at,
    new.last_submitted_at, new.approved_at, new.cancelled_at);
  return new;
end;
$$;

create trigger briefs_guard_update
  before update on public.briefs
  for each row execute function private.briefs_guard_update();

-- A revision round is written once and closed once (by the next submission).
create function private.brief_revisions_guard_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.submitted_at is not null
     or (new.id, new.workspace_id, new.brief_id, new.round_number, new.feedback,
         new.requested_at, new.requested_by)
        is distinct from
        (old.id, old.workspace_id, old.brief_id, old.round_number, old.feedback,
         old.requested_at, old.requested_by)
  then
    raise exception 'a revision round is closed once, by the next submission'
      using errcode = 'object_not_in_prerequisite_state', hint = 'brief_invalid_transition';
  end if;
  return new;
end;
$$;

create trigger brief_revisions_guard_update
  before update on public.brief_revisions
  for each row execute function private.brief_revisions_guard_update();

-- Briefs of the signed-in user's active editor rows (RLS helper).
create function private.my_brief_ids()
returns setof bigint
language sql
stable
security definer
set search_path = ''
as $$
  select b.id
  from public.briefs b
  where b.editor_id in (select private.my_editor_ids());
$$;

-- =============================================================================
-- Transitions
--   Order of checks (nothing is locked before the caller is authorised):
--     1. who the caller is in this workspace (Owner/Admin, editor rows);
--     2. whether that role may take the action at all;
--     3. FOR UPDATE on the brief, scoped to what the caller may see, so an
--        outsider never touches or waits on another tenant's or editor's row;
--     4. per-brief permission (own brief; no self-approval);
--     5. the status checks.
--   Event time: one timestamp, read with clock_timestamp() AFTER the lock and
--   raised to the brief's latest existing timestamp (and its latest round's),
--   so a step never lands before the step it follows.
--   Errors (the API maps each):
--     42501                       not signed in / step not allowed for the caller
--     42501 cannot_self_approve   an Owner/Admin approving a brief they submitted
--                                 or whose editor row is linked to them
--     P0002 brief_not_found       no such brief, or the caller can't see it
--     55000 brief_invalid_transition / brief_closed   wrong status for the step
--     23514 invalid_drive_url     submit without a valid https:// link
--     22023 invalid_feedback      feedback over 5000 characters
-- =============================================================================
create function public.transition_brief(
  p_workspace_id bigint,
  p_brief_id     bigint,
  p_action       public.brief_action,
  p_drive_url    text default null,
  p_feedback     text default null
)
returns public.briefs
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user       uuid := (select auth.uid());
  v_manager    boolean;
  v_editor_ids bigint[];
  v_brief      public.briefs;
  v_now        timestamptz;
  v_feedback   text := nullif(btrim(p_feedback), '');
  v_round      integer;
begin
  if v_user is null then
    raise exception 'must be signed in' using errcode = '42501';
  end if;
  if p_action is null then
    raise exception 'an action is required' using errcode = '22023';
  end if;

  -- 1. Authorise against the workspace before any row is read or locked.
  v_manager := coalesce(private.has_workspace_role(p_workspace_id, '{owner,admin}'), false);
  v_editor_ids := array(
    select e.id
    from public.editors e
    where e.workspace_id = p_workspace_id
      and e.id in (select private.my_editor_ids()));
  if not v_manager and cardinality(v_editor_ids) = 0 then
    raise exception 'brief % not found', p_brief_id
      using errcode = 'P0002', hint = 'brief_not_found';
  end if;

  -- 2. May this role take the action at all?
  case p_action
    when 'accept', 'submit' then
      if cardinality(v_editor_ids) = 0 then
        raise exception 'only the assigned editor can % this brief', p_action
          using errcode = '42501', hint = 'brief_editor_only';
      end if;
    when 'request_revision', 'approve', 'cancel' then
      if not v_manager then
        raise exception 'only an owner or admin can take the % step', p_action
          using errcode = '42501', hint = 'brief_manager_only';
      end if;
  end case;

  -- 3. Lock only a row the caller is allowed to see.
  select b.* into v_brief
  from public.briefs b
  where b.id = p_brief_id
    and b.workspace_id = p_workspace_id
    and (v_manager or b.editor_id = any (v_editor_ids))
  for update;
  if not found then
    raise exception 'brief % not found', p_brief_id
      using errcode = 'P0002', hint = 'brief_not_found';
  end if;

  -- 4. Per-brief permission, still before any status check.
  case p_action
    when 'accept', 'submit' then
      if not (v_brief.editor_id = any (v_editor_ids)) then
        raise exception 'only the assigned editor can % this brief', p_action
          using errcode = '42501', hint = 'brief_editor_only';
      end if;
    when 'approve' then
      -- Nobody approves their own work: refused when the caller sent the
      -- current cut or any revision round (recorded at submit, so it holds
      -- after the editor profile is unlinked or rebound), or is linked to
      -- the brief's editor row now (an archived link included).
      if v_brief.last_submitted_by = v_user
         or exists (
           select 1 from public.brief_revisions r
           where r.brief_id = p_brief_id and r.submitted_by = v_user)
         or exists (
           select 1 from public.editors e
           where e.id = v_brief.editor_id and e.user_id = v_user)
      then
        raise exception 'you cannot approve your own brief'
          using errcode = '42501', hint = 'cannot_self_approve';
      end if;
    else
      null;
  end case;

  -- 5. Status.
  if v_brief.status in ('approved', 'cancelled') then
    raise exception 'brief % is % and can no longer change', p_brief_id, v_brief.status
      using errcode = 'object_not_in_prerequisite_state', hint = 'brief_closed';
  end if;

  -- One event time, read after the lock, never before an earlier step.
  -- (greatest() skips NULLs; the aggregate always returns one row.)
  select greatest(
           clock_timestamp(),
           v_brief.assigned_at, v_brief.accepted_at,
           v_brief.first_submitted_at, v_brief.last_submitted_at,
           max(r.requested_at), max(r.submitted_at))
    into v_now
  from public.brief_revisions r
  where r.brief_id = p_brief_id;

  case p_action
    when 'accept' then
      if v_brief.status <> 'assigned' then
        raise exception 'only an assigned brief can be accepted'
          using errcode = 'object_not_in_prerequisite_state', hint = 'brief_invalid_transition';
      end if;
      update public.briefs b
         set status = 'in_progress', accepted_at = v_now
       where b.id = p_brief_id
      returning b.* into v_brief;

    when 'submit' then
      if v_brief.status not in ('in_progress', 'revising') then
        raise exception 'only a brief in progress or in revision can be submitted'
          using errcode = 'object_not_in_prerequisite_state', hint = 'brief_invalid_transition';
      end if;
      if not coalesce(private.is_https_url(btrim(p_drive_url)), false) then
        raise exception 'drive_url must be an https:// link'
          using errcode = 'check_violation', hint = 'invalid_drive_url';
      end if;
      if v_brief.status = 'revising' then
        update public.brief_revisions r
           set submitted_at = v_now, submitted_by = v_user, drive_url = btrim(p_drive_url)
         where r.brief_id = p_brief_id
           and r.round_number = v_brief.revision_count
           and r.submitted_at is null;
        if not found then
          raise exception 'brief % has no open revision round', p_brief_id
            using errcode = 'object_not_in_prerequisite_state', hint = 'brief_invalid_transition';
        end if;
      end if;
      update public.briefs b
         set status = 'waiting_for_review',
             drive_url = btrim(p_drive_url),
             first_submitted_at = coalesce(b.first_submitted_at, v_now),
             last_submitted_at = v_now,
             last_submitted_by = v_user
       where b.id = p_brief_id
      returning b.* into v_brief;

    when 'request_revision' then
      if v_brief.status <> 'waiting_for_review' then
        raise exception 'a revision can only be requested while the brief waits for review'
          using errcode = 'object_not_in_prerequisite_state', hint = 'brief_invalid_transition';
      end if;
      if char_length(v_feedback) > 5000 then
        raise exception 'feedback can be at most 5000 characters'
          using errcode = '22023', hint = 'invalid_feedback';
      end if;
      v_round := v_brief.revision_count + 1;
      insert into public.brief_revisions (workspace_id, brief_id, round_number, feedback, requested_at, requested_by)
      values (p_workspace_id, p_brief_id, v_round, v_feedback, v_now, v_user);
      update public.briefs b
         set status = 'revising', revision_count = v_round
       where b.id = p_brief_id
      returning b.* into v_brief;

    when 'approve' then
      if v_brief.status <> 'waiting_for_review' then
        raise exception 'only a brief waiting for review can be approved'
          using errcode = 'object_not_in_prerequisite_state', hint = 'brief_invalid_transition';
      end if;
      update public.briefs b
         set status = 'approved', approved_at = v_now
       where b.id = p_brief_id
      returning b.* into v_brief;

    when 'cancel' then
      update public.briefs b
         set status = 'cancelled', cancelled_at = v_now
       where b.id = p_brief_id
      returning b.* into v_brief;
  end case;

  return v_brief;
end;
$$;

-- =============================================================================
-- Operations analytics
-- =============================================================================

-- Inverse score for a lower-is-better metric (§3.3):
--   min(target / actual x 100, 100); actual 0 scores 100; NULL without data.
create function private.inverse_score(p_actual numeric, p_target numeric)
returns numeric
language sql
immutable
set search_path = ''
as $$
  select case
    when p_actual is null or p_target is null or p_target <= 0 then null
    when p_actual <= 0 then 100
    else least(p_target / p_actual * 100, 100)
  end;
$$;

-- Per-editor sums for the Operations metrics, after the product / role /
-- editor filters. Every average is a sum over a count, never an average of
-- averages. Two cohorts (docs/evaluation-rules.md §3.1):
--   - Completed: briefs APPROVED in the period (UTC date of approved_at).
--     Revisions, first-pass, Creation Time, Revision Time and on-time.
--   - Assigned: briefs ASSIGNED in the period (UTC date of assigned_at), not
--     cancelled, that the editor has accepted. Response Time = SUM(accepted_at
--     - assigned_at) / COUNT. A brief not yet accepted has no response to
--     measure and is left out until it is accepted (it then counts in the
--     period it was assigned in); approving it later never moves it.
create function private.analytics_ops(
  p_workspace_id bigint,
  p_date_from    date,
  p_date_to      date,
  p_product_id   bigint,
  p_role         public.editor_role,
  p_editor_id    bigint
)
returns table (
  editor_id            bigint,
  completed_briefs     integer,
  revision_rounds      integer,
  first_pass_briefs    integer,
  briefs_with_due_date integer,
  on_time_briefs       integer,
  creation_hours       numeric,
  revision_hours       numeric,
  responded_briefs     integer,
  response_hours       numeric
)
language sql
stable
set search_path = ''
as $$
  with b as (
    select b.id, b.editor_id, b.accepted_at, b.first_submitted_at,
           b.last_submitted_at, b.due_at
    from public.briefs b
    where b.workspace_id = p_workspace_id
      and b.status = 'approved'
      and b.approved_at >= (p_date_from::timestamp at time zone 'UTC')
      and b.approved_at <  ((p_date_to + 1)::timestamp at time zone 'UTC')
      and (p_product_id is null or b.product_id = p_product_id)
      and (p_role is null or b.role = p_role)
      and (p_editor_id is null or b.editor_id = p_editor_id)
  ),
  r as (
    select rv.brief_id,
           count(*)::integer as rounds,
           sum(extract(epoch from (rv.submitted_at - rv.requested_at)) / 3600) as hours
    from public.brief_revisions rv
    where rv.brief_id in (select b.id from b)
    group by rv.brief_id
  ),
  done as (
    select b.editor_id,
           count(*)::integer as completed_briefs,
           coalesce(sum(r.rounds), 0)::integer as revision_rounds,
           (count(*) filter (where r.rounds is null))::integer as first_pass_briefs,
           (count(*) filter (where b.due_at is not null))::integer as briefs_with_due_date,
           -- Delivered = the approved (final) cut was submitted by the due time.
           (count(*) filter (where b.due_at is not null and b.last_submitted_at <= b.due_at))::integer
             as on_time_briefs,
           sum(extract(epoch from (b.first_submitted_at - b.accepted_at)) / 3600) as creation_hours,
           coalesce(sum(r.hours), 0) as revision_hours
    from b
    left join r on r.brief_id = b.id
    group by b.editor_id
  ),
  resp as (
    select a.editor_id,
           count(*)::integer as responded_briefs,
           sum(extract(epoch from (a.accepted_at - a.assigned_at)) / 3600) as response_hours
    from public.briefs a
    where a.workspace_id = p_workspace_id
      and a.assigned_at >= (p_date_from::timestamp at time zone 'UTC')
      and a.assigned_at <  ((p_date_to + 1)::timestamp at time zone 'UTC')
      and a.status <> 'cancelled'
      and a.accepted_at is not null
      and (p_product_id is null or a.product_id = p_product_id)
      and (p_role is null or a.role = p_role)
      and (p_editor_id is null or a.editor_id = p_editor_id)
    group by a.editor_id
  )
  select coalesce(done.editor_id, resp.editor_id),
         coalesce(done.completed_briefs, 0),
         coalesce(done.revision_rounds, 0),
         coalesce(done.first_pass_briefs, 0),
         coalesce(done.briefs_with_due_date, 0),
         coalesce(done.on_time_briefs, 0),
         done.creation_hours,
         done.revision_hours,
         coalesce(resp.responded_briefs, 0),
         resp.response_hours
  from done
  full join resp on resp.editor_id = done.editor_id;
$$;

-- -----------------------------------------------------------------------------
-- The per-editor rollup, now with Operations. Same as migration
-- 20261218163425 except:
--   - the ops metrics and Operations Score (§3.3, re-normalised over the
--     components with data; NULL when none of the four has data);
--   - Overall falls back to whichever of Creative / Operations exists (§4.1);
--   - editors with briefs approved, or accepted briefs assigned, in the
--     period are listed too.
-- The return type changes, so the function is dropped and created again
-- (the plpgsql RPCs that call it resolve it at run time).
-- -----------------------------------------------------------------------------
drop function private.analytics_editor_rollup(bigint, date, date, bigint, public.editor_role, bigint);

create function private.analytics_editor_rollup(
  p_workspace_id bigint,
  p_date_from    date,
  p_date_to      date,
  p_product_id   bigint,
  p_role         public.editor_role,
  p_editor_id    bigint
)
returns table (
  editor_id                    bigint,
  display_name                 text,
  is_active                    boolean,
  ads_count                    integer,
  spend                        numeric,
  impressions                  numeric,
  purchases                    numeric,
  purchase_value               numeric,
  editor_roas                  numeric,
  target_achievement_pct       numeric,
  cpa                          numeric,
  hook_rate_pct                numeric,
  hold_rate_pct                numeric,
  outbound_ctr_pct             numeric,
  lp_atc_rate_pct              numeric,
  outbound_cpc                 numeric,
  cpm                          numeric,
  total_units                  integer,
  qualified_units              integer,
  winning_units                integer,
  win_rate_pct                 numeric,
  winning_spend                numeric,
  low_data_spend               boolean,
  low_data_hook                boolean,
  low_data_hold                boolean,
  low_data_tier                boolean,
  is_low_data                  boolean,
  completed_briefs             integer,
  avg_revisions                numeric,
  first_pass_approval_rate_pct numeric,
  avg_response_hours           numeric,
  avg_creation_hours           numeric,
  avg_revision_hours           numeric,
  on_time_delivery_rate_pct    numeric,
  creative_score               numeric,
  operations_score             numeric,
  overall_score                numeric,
  matrix_quadrant              text,
  tier                         text,
  rank                         integer
)
language sql
stable
set search_path = ''
as $$
  with s as (
    select ws.*
    from public.workspace_settings ws
    where ws.workspace_id = p_workspace_id
  ),
  u as (
    select x.*
    from private.analytics_units(p_workspace_id, p_date_from, p_date_to, p_product_id, p_role, p_editor_id) x
  ),
  agg as (
    select u.editor_id,
           sum(cardinality(u.ad_ids))::integer as ads_count,
           sum(u.spend) as spend, sum(u.impressions) as impressions,
           sum(u.purchases) as purchases, sum(u.purchase_value) as purchase_value,
           sum(u.video_3s_views) as video_3s_views, sum(u.thruplays) as thruplays,
           sum(u.link_clicks) as link_clicks, sum(u.landing_page_views) as landing_page_views,
           sum(u.add_to_cart) as add_to_cart,
           sum(u.expected_purchase_value) as expected_purchase_value,
           sum(u.breakeven_purchase_value) as breakeven_purchase_value,
           sum(u.expected_3s_views) as expected_3s_views,
           sum(u.expected_thruplays) as expected_thruplays,
           sum(u.expected_link_clicks) as expected_link_clicks,
           count(*)::integer as total_units,
           (count(*) filter (where u.is_qualified))::integer as qualified_units,
           (count(*) filter (where u.is_winner))::integer as winning_units,
           coalesce(sum(u.spend) filter (where u.is_winner), 0) as winning_spend
    from u
    group by u.editor_id
  ),
  ops as (
    select x.*
    from private.analytics_ops(p_workspace_id, p_date_from, p_date_to, p_product_id, p_role, p_editor_id) x
  ),
  b as (
    select e.id as editor_id,
           e.display_name,
           e.is_active,
           coalesce(agg.ads_count, 0) as ads_count,
           coalesce(agg.spend, 0) as spend,
           coalesce(agg.impressions, 0) as impressions,
           coalesce(agg.purchases, 0) as purchases,
           coalesce(agg.purchase_value, 0) as purchase_value,
           coalesce(agg.video_3s_views, 0) as video_3s_views,
           coalesce(agg.thruplays, 0) as thruplays,
           coalesce(agg.link_clicks, 0) as link_clicks,
           coalesce(agg.landing_page_views, 0) as landing_page_views,
           coalesce(agg.add_to_cart, 0) as add_to_cart,
           coalesce(agg.expected_purchase_value, 0) as expected_purchase_value,
           coalesce(agg.breakeven_purchase_value, 0) as breakeven_purchase_value,
           coalesce(agg.expected_3s_views, 0) as expected_3s_views,
           coalesce(agg.expected_thruplays, 0) as expected_thruplays,
           coalesce(agg.expected_link_clicks, 0) as expected_link_clicks,
           coalesce(agg.total_units, 0) as total_units,
           coalesce(agg.qualified_units, 0) as qualified_units,
           coalesce(agg.winning_units, 0) as winning_units,
           coalesce(agg.winning_spend, 0) as winning_spend,
           coalesce(ops.completed_briefs, 0) as completed_briefs,
           coalesce(ops.revision_rounds, 0) as revision_rounds,
           coalesce(ops.first_pass_briefs, 0) as first_pass_briefs,
           coalesce(ops.briefs_with_due_date, 0) as briefs_with_due_date,
           coalesce(ops.on_time_briefs, 0) as on_time_briefs,
           ops.creation_hours,
           ops.revision_hours,
           coalesce(ops.responded_briefs, 0) as responded_briefs,
           ops.response_hours
    from public.editors e
    left join agg on agg.editor_id = e.id
    left join ops on ops.editor_id = e.id
    where e.workspace_id = p_workspace_id
      and (p_editor_id is null or e.id = p_editor_id)
      and (e.is_active or agg.editor_id is not null or ops.editor_id is not null or p_editor_id is not null)
  ),
  c as (
    select b.*,
           private.safe_ratio(b.winning_units, b.qualified_units, 100) as win_rate_raw,
           private.capped_score(b.purchase_value, b.expected_purchase_value) as roas_score,
           private.capped_score(b.video_3s_views, b.expected_3s_views)       as hook_score,
           private.capped_score(b.thruplays, b.expected_thruplays)           as hold_score,
           private.capped_score(b.link_clicks, b.expected_link_clicks)       as ctr_score,
           private.capped_score(
             private.safe_ratio(b.winning_units, b.qualified_units, 100), s.target_win_rate_pct
           ) as win_score,
           s.w_creative_roas, s.w_creative_win_rate, s.w_creative_hook_rate,
           s.w_creative_hold_rate, s.w_creative_outbound_ctr,
           -- Operations (§3.1). NULL on a zero denominator.
           private.safe_ratio(b.revision_rounds, b.completed_briefs) as avg_revisions_raw,
           private.safe_ratio(b.first_pass_briefs, b.completed_briefs, 100) as first_pass_raw,
           private.safe_ratio(b.response_hours, b.responded_briefs) as avg_response_raw,
           private.safe_ratio(b.creation_hours, b.completed_briefs) as avg_creation_raw,
           private.safe_ratio(b.revision_hours, b.revision_rounds) as avg_revision_raw,
           private.safe_ratio(b.on_time_briefs, b.briefs_with_due_date, 100) as on_time_raw,
           s.w_ops_creation_time, s.w_ops_revisions, s.w_ops_revision_time, s.w_ops_response_time,
           s.target_avg_revisions, s.target_response_hours, s.target_creation_hours, s.target_revision_hours
    from b
    cross join s
  ),
  sc as (
    select c.*,
           private.inverse_score(c.avg_creation_raw, c.target_creation_hours) as ops_creation_score,
           private.inverse_score(c.avg_revisions_raw, c.target_avg_revisions) as ops_revisions_score,
           private.inverse_score(c.avg_revision_raw, c.target_revision_hours) as ops_revision_time_score,
           private.inverse_score(c.avg_response_raw, c.target_response_hours) as ops_response_score
    from c
  ),
  cs as (
    select sc.*,
           round(private.safe_ratio(
             coalesce(sc.w_creative_roas * sc.roas_score, 0)
               + coalesce(sc.w_creative_win_rate * sc.win_score, 0)
               + coalesce(sc.w_creative_hook_rate * sc.hook_score, 0)
               + coalesce(sc.w_creative_hold_rate * sc.hold_score, 0)
               + coalesce(sc.w_creative_outbound_ctr * sc.ctr_score, 0),
             (case when sc.roas_score is null then 0 else sc.w_creative_roas end)
               + (case when sc.win_score is null then 0 else sc.w_creative_win_rate end)
               + (case when sc.hook_score is null then 0 else sc.w_creative_hook_rate end)
               + (case when sc.hold_score is null then 0 else sc.w_creative_hold_rate end)
               + (case when sc.ctr_score is null then 0 else sc.w_creative_outbound_ctr end)
           ), 2) as creative_score,
           -- §3.3, re-normalised over the components with data: Revision
           -- Time has none when no brief needed a revision, Response Time
           -- none without an accepted brief assigned in the period, and the
           -- other two none without an approved brief. NULL only when no
           -- component has data (safe_ratio over a zero weight sum).
           round(private.safe_ratio(
               coalesce(sc.w_ops_creation_time * sc.ops_creation_score, 0)
                 + coalesce(sc.w_ops_revisions * sc.ops_revisions_score, 0)
                 + coalesce(sc.w_ops_revision_time * sc.ops_revision_time_score, 0)
                 + coalesce(sc.w_ops_response_time * sc.ops_response_score, 0),
               (case when sc.ops_creation_score is null then 0 else sc.w_ops_creation_time end)
                 + (case when sc.ops_revisions_score is null then 0 else sc.w_ops_revisions end)
                 + (case when sc.ops_revision_time_score is null then 0 else sc.w_ops_revision_time end)
                 + (case when sc.ops_response_score is null then 0 else sc.w_ops_response_time end)
           ), 2) as operations_score
    from sc
  ),
  o as (
    select cs.*,
           case
             when cs.operations_score is null then cs.creative_score
             when cs.creative_score is null then cs.operations_score
             else round(s.creative_weight * cs.creative_score + s.operations_weight * cs.operations_score, 2)
           end as overall_score,
           case
             when cs.creative_score is null or cs.operations_score is null then null
             when cs.creative_score >= s.matrix_split_score and cs.operations_score >= s.matrix_split_score then 'a_player'
             when cs.creative_score >= s.matrix_split_score then 'slow_winner'
             when cs.operations_score >= s.matrix_split_score then 'fast_grinder'
             else 'at_risk'
           end as matrix_quadrant,
           cs.spend < s.min_spend_qualified                         as low_data_spend,
           cs.impressions < s.min_impressions_hook                  as low_data_hook,
           cs.video_3s_views < s.min_3s_views_hold                  as low_data_hold,
           cs.qualified_units < s.min_qualified_videos_for_tier     as low_data_tier,
           s.tier_excellent_score,
           s.tier_strong_score
    from cs
    cross join s
  ),
  t as (
    select o.*,
           (o.low_data_spend or o.low_data_hook or o.low_data_hold or o.low_data_tier) as is_low_data,
           case
             when o.low_data_tier then 'insufficient_data'
             when o.overall_score >= o.tier_excellent_score
                  and o.spend > 0 and o.purchase_value >= o.expected_purchase_value then 'excellent'
             when o.overall_score >= o.tier_strong_score
                  and o.spend > 0 and o.purchase_value >= o.breakeven_purchase_value then 'strong'
             else 'needs_coaching'
           end as tier
    from o
  )
  select t.editor_id,
         t.display_name,
         t.is_active,
         t.ads_count,
         t.spend,
         t.impressions,
         t.purchases,
         t.purchase_value,
         round(private.safe_ratio(t.purchase_value, t.spend), 4),
         round(private.safe_ratio(t.purchase_value, t.expected_purchase_value, 100), 2),
         round(private.safe_ratio(t.spend, t.purchases), 4),
         round(private.safe_ratio(t.video_3s_views, t.impressions, 100), 4),
         round(private.safe_ratio(t.thruplays, t.video_3s_views, 100), 4),
         round(private.safe_ratio(t.link_clicks, t.impressions, 100), 4),
         round(private.safe_ratio(t.add_to_cart, t.landing_page_views, 100), 4),
         round(private.safe_ratio(t.spend, t.link_clicks), 4),
         round(private.safe_ratio(t.spend, t.impressions, 1000), 4),
         t.total_units,
         t.qualified_units,
         t.winning_units,
         round(t.win_rate_raw, 2),
         t.winning_spend,
         t.low_data_spend,
         t.low_data_hook,
         t.low_data_hold,
         t.low_data_tier,
         t.is_low_data,
         t.completed_briefs,
         round(t.avg_revisions_raw, 4),
         round(t.first_pass_raw, 2),
         round(t.avg_response_raw, 2),
         round(t.avg_creation_raw, 2),
         round(t.avg_revision_raw, 2),
         round(t.on_time_raw, 2),
         t.creative_score,
         t.operations_score,
         t.overall_score,
         t.matrix_quadrant,
         t.tier,
         -- Low-data editors are listed but never ranked (§4.3, §6.1).
         case when not t.is_low_data then
           (rank() over (partition by t.is_low_data order by t.overall_score desc nulls last))::integer
         end
  from t;
$$;

-- The Operations metrics of a rollup row (no financial input).
create function private.analytics_operations_json(p_row jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object(
    'completed_briefs', p_row -> 'completed_briefs',
    'avg_revisions', p_row -> 'avg_revisions',
    'first_pass_approval_rate_pct', p_row -> 'first_pass_approval_rate_pct',
    'avg_response_hours', p_row -> 'avg_response_hours',
    'avg_creation_hours', p_row -> 'avg_creation_hours',
    'avg_revision_hours', p_row -> 'avg_revision_hours',
    'on_time_delivery_rate_pct', p_row -> 'on_time_delivery_rate_pct');
$$;

-- An editor rollup row as JSON, with the low-data flags and the Operations
-- metrics nested.
create or replace function private.analytics_editor_json(p_row jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select (p_row - array[
            'low_data_spend', 'low_data_hook', 'low_data_hold', 'low_data_tier',
            'completed_briefs', 'avg_revisions', 'first_pass_approval_rate_pct',
            'avg_response_hours', 'avg_creation_hours', 'avg_revision_hours',
            'on_time_delivery_rate_pct'])
    || jsonb_build_object(
         'low_data', jsonb_build_object(
           'spend', p_row -> 'low_data_spend',
           'hook', p_row -> 'low_data_hook',
           'hold', p_row -> 'low_data_hold',
           'tier', p_row -> 'low_data_tier'),
         'operations', private.analytics_operations_json(p_row));
$$;

-- -----------------------------------------------------------------------------
-- The signed-in editor's own performance. As in migration 20261218163425,
-- plus their own Operations metrics and score (no financial input). When
-- their ads don't share one known currency, Creative is NULL and Overall
-- falls back to the Operations Score, as the rollup does for a NULL Creative.
-- -----------------------------------------------------------------------------
create or replace function public.get_my_editor_performance(
  p_workspace_id bigint,
  p_date_from    date,
  p_date_to      date
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user           uuid := (select auth.uid());
  v_editor_id      bigint;
  v_settling_since date;
  v_currency_ok    boolean;
  v_result         jsonb;
begin
  if v_user is null then
    raise exception 'must be signed in' using errcode = '42501';
  end if;

  -- The caller's own active editor row, while they are still a member.
  select e.id into v_editor_id
  from public.editors e
  join public.workspace_members m
    on m.workspace_id = e.workspace_id and m.user_id = e.user_id
  where e.workspace_id = p_workspace_id
    and e.user_id = v_user
    and e.is_active;
  if v_editor_id is null then
    raise exception 'no active editor profile in this workspace'
      using errcode = '42501', hint = 'no_editor_profile';
  end if;

  perform private.analytics_check_period(p_date_from, p_date_to);
  -- Never the throwing owner guard here: its answer moves with spend and
  -- purchase value, so the response itself would reveal money activity.
  v_currency_ok := private.analytics_editor_currency_ok(p_workspace_id, p_date_from, p_date_to, v_editor_id);
  v_settling_since := private.analytics_settling_since(p_workspace_id);

  select jsonb_build_object(
           'editor_id', r.editor_id,
           'display_name', r.display_name,
           'date_from', p_date_from,
           'date_to', p_date_to,
           'settling_since', v_settling_since,
           'attribution_settling', p_date_to >= v_settling_since,
           'hook_rate_pct', r.hook_rate_pct,
           'hold_rate_pct', r.hold_rate_pct,
           'win_rate_pct', case when v_currency_ok then r.win_rate_pct end,
           -- A plain count of the editor's creative units; it says nothing
           -- about spend. Qualified and winning counts are left out.
           'total_units', r.total_units,
           'creative_score', case when v_currency_ok then r.creative_score end,
           'operations_score', r.operations_score,
           'overall_score', case when v_currency_ok then r.overall_score else r.operations_score end,
           -- Workflow timings and counts only: nothing here reads money.
           'operations', private.analytics_operations_json(to_jsonb(r)),
           -- Craft sample gates only (impressions, 3s views). No tier and no
           -- tier gate: both rest on ROAS thresholds and spend qualification.
           'low_data', jsonb_build_object(
             'hook', r.low_data_hook,
             'hold', r.low_data_hold),
           'videos', coalesce((
             select jsonb_agg(
                      jsonb_build_object(
                        'creative_unit_key', u.creative_unit_key,
                        'thumbnail_url', (
                          select a.thumbnail_url
                          -- Picked by reach, never by spend.
                          from unnest(u.ad_ids_by_impressions) with ordinality as x(id, ord)
                          join public.ads a on a.id = x.id
                          where a.thumbnail_url is not null
                          order by x.ord
                          limit 1),
                        'ad_name', pa.name,
                        'roles', to_jsonb(u.roles),
                        'hook_rate_pct', round(private.safe_ratio(u.video_3s_views, u.impressions, 100), 4),
                        'hold_rate_pct', round(private.safe_ratio(u.thruplays, u.video_3s_views, 100), 4),
                        'short_video_flag', coalesce(u.video_length_sec < 15, false),
                        'attribution_settling', u.last_date >= v_settling_since,
                        -- Craft-only tag: impressions, 3s views, hook, hold, CTR.
                        'diagnostic_tag', u.craft_tag)
                      -- Ordered by reach, not spend, so the order leaks nothing financial.
                      order by u.impressions desc, u.creative_unit_key)
             from private.analytics_units(p_workspace_id, p_date_from, p_date_to, null, null, v_editor_id) u
             join public.ads pa on pa.id = u.ad_ids_by_impressions[1]
           ), '[]'::jsonb))
    into v_result
  from private.analytics_editor_rollup(p_workspace_id, p_date_from, p_date_to, null, null, v_editor_id) r;

  return v_result;
end;
$$;

-- =============================================================================
-- Row Level Security
-- =============================================================================
alter table public.briefs          enable row level security;
alter table public.brief_revisions enable row level security;

-- Owner/Admin: the whole workspace. Editor: their own active profile's briefs.
create policy briefs_select on public.briefs
  for select to authenticated
  using (
    workspace_id in (select private.workspace_ids_with_role('{owner,admin}'))
    or editor_id in (select private.my_editor_ids())
  );
create policy briefs_insert on public.briefs
  for insert to authenticated
  with check (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));
-- Metadata only (column grants below); status moves through transition_brief.
create policy briefs_update on public.briefs
  for update to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')))
  with check (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));

create policy brief_revisions_select on public.brief_revisions
  for select to authenticated
  using (
    workspace_id in (select private.workspace_ids_with_role('{owner,admin}'))
    or brief_id in (select private.my_brief_ids())
  );

-- =============================================================================
-- Privileges
-- =============================================================================
revoke all on public.briefs, public.brief_revisions from anon, authenticated;
grant select on public.briefs, public.brief_revisions to authenticated;
grant insert (workspace_id, editor_id, product_id, role, title, brief_url, notes, due_at)
  on public.briefs to authenticated;
grant update (title, brief_url, notes, due_at) on public.briefs to authenticated;

-- CHECK constraints call is_https_url as the writing user: it is pure.
revoke all on function private.is_https_url(text) from public, anon, authenticated;
grant execute on function private.is_https_url(text) to authenticated, service_role;

revoke all on function
  private.briefs_guard_insert(),
  private.briefs_guard_update(),
  private.brief_revisions_guard_update(),
  private.inverse_score(numeric, numeric),
  private.analytics_ops(bigint, date, date, bigint, public.editor_role, bigint),
  private.analytics_operations_json(jsonb),
  private.analytics_editor_rollup(bigint, date, date, bigint, public.editor_role, bigint)
from public, anon, authenticated;

-- RLS helpers run as the caller.
revoke all on function private.my_brief_ids() from public, anon, authenticated;
grant execute on function private.my_brief_ids() to authenticated, service_role;

revoke all on function
  public.transition_brief(bigint, bigint, public.brief_action, text, text)
from public, anon;
grant execute on function
  public.transition_brief(bigint, bigint, public.brief_action, text, text)
to authenticated, service_role;
