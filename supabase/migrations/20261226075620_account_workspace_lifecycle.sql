-- Migration 32: leave a workspace, make an admin an owner, delete an account and
-- delete a workspace. Deletion is immediate and final.
--
-- 1. Clients can no longer delete a workspace directly. It has files, a login
--    and a plan at other services, so only the server's route may do it.
-- 2. private.pending_cleanup: what is left to do at other services after rows
--    are gone (files, Zernio logins, Dodo cancellations). Written in the same
--    transaction as the deletion, so a failed call is never forgotten. No
--    foreign key: a job outlives its workspace and its user.
-- 3. leave_workspace, promote_workspace_owner: for the signed-in user.
-- 4. get_account_deletion_status, delete_account, delete_workspace: service_role
--    only. The server checks the person's identity first.
-- 5. claim_pending_cleanup, finish_pending_cleanup: service_role only.
-- 6. private.abandoned_checkouts: a checkout page can still be paid after its
--    workspace or account is gone. apply_billing_event then queues the new
--    subscription to be cancelled.

-- -----------------------------------------------------------------------------
-- 1. No direct deletes
-- -----------------------------------------------------------------------------
drop policy workspaces_delete on public.workspaces;
-- Row policies and row triggers don't see a TRUNCATE.
revoke delete, truncate on public.workspaces from anon, authenticated;

-- -----------------------------------------------------------------------------
-- 2. Work left at other services
-- -----------------------------------------------------------------------------
create table private.pending_cleanup (
  id         bigint generated always as identity primary key,
  -- storage_objects {bucket, paths}, dodo_cancel {subscription_id},
  -- zernio_profile {profile_id, account_ids}
  kind       text not null check (kind in ('storage_objects', 'dodo_cancel', 'zernio_profile')),
  payload    jsonb not null check (jsonb_typeof(payload) = 'object'),
  attempts   integer not null default 0 check (attempts >= 0),
  -- One of the app's fixed words, never a provider's text.
  last_error text check (last_error ~ '^[a-z_]{1,60}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
comment on table private.pending_cleanup is
  'Jobs at other services left by a deleted workspace or account. A finished job is deleted.';
create index pending_cleanup_updated_at_idx on private.pending_cleanup (updated_at);
alter table private.pending_cleanup enable row level security;
revoke all on private.pending_cleanup from public, anon, authenticated, service_role;

-- Queues files in jobs of at most 1000 paths, the most Storage takes in one call.
create function private.enqueue_storage_cleanup(p_paths text[])
returns bigint[]
language sql
security definer
set search_path to ''
as $$
  with chunks as (
    select jsonb_agg(p.path order by p.n) as paths
    from unnest(p_paths) with ordinality as p (path, n)
    group by (p.n - 1) / 1000
  ),
  jobs as (
    insert into private.pending_cleanup (kind, payload)
    select 'storage_objects', jsonb_build_object('bucket', 'editor-avatars', 'paths', c.paths)
    from chunks c
    returning id
  )
  select coalesce(array_agg(j.id), '{}') from jobs j;
$$;

-- Takes jobs to work on: the given ones, or old ones whose last try was a while
-- ago (longer after each failure). Taking a job counts as a try, so one that
-- crashed the server isn't taken again at once.
create function public.claim_pending_cleanup(p_ids bigint[] default null, p_limit integer default 20)
returns table (id bigint, kind text, payload jsonb, attempts integer)
language sql
security definer
set search_path to ''
as $$
  with due as (
    select c.id
    from private.pending_cleanup c
    where case when p_ids is null
               then c.updated_at < now() - interval '10 minutes' * least(greatest(c.attempts, 1), 144)
               else c.id = any(p_ids) end
    order by c.updated_at, c.id
    limit greatest(p_limit, 0)
    for update skip locked
  )
  update private.pending_cleanup c
     set attempts = c.attempts + 1, updated_at = now()
    from due
   where c.id = due.id
  returning c.id, c.kind, c.payload, c.attempts;
$$;

-- No error: the job is done and goes. An error: it stays for the next try.
create function public.finish_pending_cleanup(p_id bigint, p_error text default null)
returns void
language plpgsql
security definer
set search_path to ''
as $$
begin
  if p_error is null then
    delete from private.pending_cleanup c where c.id = p_id;
  else
    update private.pending_cleanup c set last_error = p_error, updated_at = now() where c.id = p_id;
  end if;
end;
$$;

-- -----------------------------------------------------------------------------
-- 3. Leave a workspace, make an admin an owner
-- -----------------------------------------------------------------------------
-- The rules of remove_workspace_member, for the caller's own membership. The
-- editor profile and its history stay, unlinked.
create function public.leave_workspace(p_workspace_id bigint)
returns table (workspace_id bigint, role public.workspace_role, unlinked_editor_id bigint)
language plpgsql
security definer
set search_path to ''
as $$
#variable_conflict use_column
declare
  v_user   uuid := (select auth.uid());
  v_role   public.workspace_role;
  v_editor bigint;
  v_pays   boolean;
begin
  if v_user is null then
    raise exception 'must be signed in' using errcode = '42501';
  end if;
  if not exists (select 1 from private.my_memberships() m where m.workspace_id = p_workspace_id) then
    raise exception 'workspace not found' using errcode = 'P0002', hint = 'workspace_not_found';
  end if;

  -- The row first, then the owners' lock: the order a plain DELETE takes them in.
  select m.role into v_role
  from public.workspace_members m
  where m.workspace_id = p_workspace_id and m.user_id = v_user
  for update;
  if not found then
    raise exception 'workspace not found' using errcode = 'P0002', hint = 'workspace_not_found';
  end if;
  perform private.lock_workspace_owners(p_workspace_id);

  select e.id into v_editor
  from public.editors e
  where e.workspace_id = p_workspace_id and e.user_id = v_user;
  -- The workspace's own plan, or the one of another workspace that covers it.
  -- Read before the delete, which can end that cover.
  select exists (
    select 1
    from (select b.* from public.workspace_billing b where b.workspace_id = p_workspace_id
          union all
          select e.* from private.effective_billing(p_workspace_id) e) plan
    where plan.dodo_payer_user_id = v_user
      and (plan.status in ('active', 'past_due')
           or (plan.status = 'cancelled' and plan.current_period_end > now()))
  ) into v_pays;

  -- Triggers refuse the last owner and unlink the profile.
  delete from public.workspace_members m
  where m.workspace_id = p_workspace_id and m.user_id = v_user;
  -- After the delete, so an only owner isn't told to cancel a plan first and
  -- then refused anyway. The error undoes the delete.
  if v_pays then
    raise exception 'you pay for the running plan'
      using errcode = '23514', hint = 'active_billing_payer';
  end if;

  return query select p_workspace_id, v_role, v_editor;
end;
$$;

-- Only an admin can become an owner, so nobody jumps there from editor.
create function public.promote_workspace_owner(p_workspace_id bigint, p_user_id uuid)
returns table (user_id uuid, role public.workspace_role)
language plpgsql
security definer
set search_path to ''
as $$
#variable_conflict use_column
declare
  v_caller public.workspace_role;
  v_role   public.workspace_role;
begin
  if (select auth.uid()) is null then
    raise exception 'must be signed in' using errcode = '42501';
  end if;
  select m.role into v_caller from private.my_memberships() m where m.workspace_id = p_workspace_id;
  if v_caller is null then
    raise exception 'workspace not found' using errcode = 'P0002', hint = 'workspace_not_found';
  end if;
  if v_caller <> 'owner' then
    raise exception 'only an owner can make someone an owner' using errcode = '42501', hint = 'member_owner_only';
  end if;

  select m.role into v_role
  from public.workspace_members m
  where m.workspace_id = p_workspace_id and m.user_id = p_user_id
  for update;
  if not found then
    raise exception 'member not found' using errcode = 'P0002', hint = 'member_not_found';
  end if;
  perform private.lock_workspace_owners(p_workspace_id);

  -- Read again: the caller may have been removed or demoted meanwhile.
  if not private.has_workspace_role(p_workspace_id, '{owner}') then
    raise exception 'only an owner can make someone an owner' using errcode = '42501', hint = 'member_owner_only';
  end if;
  if v_role <> 'admin' then
    raise exception 'only an admin can become an owner' using errcode = '23514', hint = 'member_not_admin';
  end if;

  update public.workspace_members m
     set role = 'owner'
   where m.workspace_id = p_workspace_id and m.user_id = p_user_id;
  return query select p_user_id, 'owner'::public.workspace_role;
end;
$$;

-- -----------------------------------------------------------------------------
-- 4. Delete an account
-- -----------------------------------------------------------------------------
-- What stands in the way: workspaces nobody else owns, and plans of theirs that
-- would renew. A plan that already ends by itself doesn't count, nor does one of
-- a workspace they no longer own: they can't open its billing portal, so
-- delete_account cancels it.
create function private.account_deletion_blockers(p_user_id uuid, p_billing_enabled boolean)
returns jsonb
language sql
stable
security definer
set search_path to ''
as $$
  select jsonb_build_object(
    'sole_owner_workspaces', coalesce((
      select jsonb_agg(jsonb_build_object('id', w.id, 'name', w.name) order by w.id)
      from public.workspace_members m
      join public.workspaces w on w.id = m.workspace_id
      where m.user_id = p_user_id and m.role = 'owner'
        and not exists (select 1 from public.workspace_members o
                        where o.workspace_id = m.workspace_id and o.role = 'owner' and o.user_id <> p_user_id)
    ), '[]'::jsonb),
    'active_billing_workspaces', coalesce((
      select jsonb_agg(jsonb_build_object('id', w.id, 'name', w.name) order by w.id)
      from public.workspace_billing b
      join public.workspaces w on w.id = b.workspace_id
      where p_billing_enabled
        and b.dodo_payer_user_id = p_user_id
        and b.status in ('active', 'past_due')
        and not b.cancel_at_period_end
        and exists (select 1 from public.workspace_members m
                    where m.workspace_id = b.workspace_id and m.user_id = p_user_id and m.role = 'owner')
    ), '[]'::jsonb));
$$;

-- NULL when the user is gone. signed_in_recently looks at the session making
-- the request, not at the account's last sign-in: a sign-in on another device
-- says nothing about who is using this one.
create function public.get_account_deletion_status(p_user_id uuid, p_session_id uuid, p_billing_enabled boolean)
returns jsonb
language sql
stable
security definer
set search_path to ''
as $$
  select jsonb_build_object(
    'email', u.email,
    'providers', coalesce((select jsonb_agg(distinct i.provider) from auth.identities i where i.user_id = u.id), '[]'::jsonb),
    'has_password', coalesce(u.encrypted_password, '') <> '',
    'signed_in_recently', exists (
      select 1 from auth.sessions s
      where s.id = p_session_id and s.user_id = u.id and s.created_at > now() - interval '15 minutes'),
    'blockers', private.account_deletion_blockers(u.id, p_billing_enabled))
  from auth.users u
  where u.id = p_user_id;
$$;

-- All or nothing: {deleted: false, blockers} changes nothing, {deleted: true,
-- cleanup_ids} removed the account and every session and queued the rest.
create function public.delete_account(p_user_id uuid, p_billing_enabled boolean)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_workspace bigint;
  v_blockers  jsonb;
  v_paths     text[];
  v_ids       bigint[] := '{}';
begin
  -- The order every membership change uses: the rows, then the owners' locks.
  perform 1 from public.workspace_members m
  where m.user_id = p_user_id
  order by m.workspace_id
  for update;
  for v_workspace in
    select m.workspace_id from public.workspace_members m where m.user_id = p_user_id order by m.workspace_id
  loop
    perform private.lock_workspace_owners(v_workspace);
  end loop;
  -- Every plan that names them or that a checkout of theirs could start, before
  -- the checkouts: the order apply_billing_event uses.
  perform 1 from public.workspace_billing b
  where b.dodo_payer_user_id = p_user_id
     or b.billing_owner_id = p_user_id
     or b.workspace_id in (select n.workspace_id from private.billing_checkout_nonces n
                           where n.user_id = p_user_id and n.consumed_at is null)
  order by b.workspace_id
  for update;
  perform 1 from private.billing_checkout_nonces n
  where n.user_id = p_user_id and n.consumed_at is null
  order by n.nonce_hash
  for update;
  -- The user last: apply_billing_event holds a plan and a nonce when it needs
  -- the user. From here nothing can link a new membership or plan to it, and
  -- the blockers below see what was linked until now.
  perform 1 from auth.users u where u.id = p_user_id for update;
  if not found then
    raise exception 'account not found' using errcode = 'P0002', hint = 'account_not_found';
  end if;

  v_blockers := private.account_deletion_blockers(p_user_id, p_billing_enabled);
  if v_blockers <> '{"sole_owner_workspaces": [], "active_billing_workspaces": []}'::jsonb then
    return jsonb_build_object('deleted', false, 'blockers', v_blockers);
  end if;

  -- A checkout page left open must not start a plan nobody can manage.
  delete from private.billing_checkout_nonces n where n.user_id = p_user_id and n.consumed_at is null;

  -- Plans they still pay for in workspaces they no longer own.
  if p_billing_enabled then
    with jobs as (
      insert into private.pending_cleanup (kind, payload)
      select 'dodo_cancel', jsonb_build_object('subscription_id', b.dodo_subscription_id)
      from public.workspace_billing b
      where b.dodo_payer_user_id = p_user_id and b.dodo_subscription_id is not null
        and b.status in ('active', 'past_due') and not b.cancel_at_period_end
      returning id
    )
    select coalesce(array_agg(j.id), '{}') into v_ids from jobs j;
  end if;

  -- Their photos go; a generated portrait takes the place of each. A file
  -- another profile shows as well stays.
  select array_agg(distinct f.workspace_id || '/' || f.file) into v_paths
  from (select e.workspace_id, e.avatar_url, split_part(e.avatar_url, '/', 6) as file
        from public.editors e
        where e.user_id = p_user_id
          and e.avatar_url like '/api/workspaces/' || e.workspace_id || '/avatars/%') f
  where not exists (select 1 from public.editors o
                    where o.workspace_id = f.workspace_id and o.avatar_url = f.avatar_url
                      and o.user_id is distinct from p_user_id);
  update public.editors e set avatar_url = null
  where e.user_id = p_user_id and e.avatar_url not like '/peeps/%';
  v_ids := v_ids || private.enqueue_storage_cleanup(coalesce(v_paths, '{}'));

  -- Used invites hold their email address.
  delete from public.workspace_invites i where i.accepted_by = p_user_id;
  -- Memberships, identities and sessions go with the user; editor profiles
  -- stay, unlinked.
  delete from auth.users u where u.id = p_user_id;

  return jsonb_build_object('deleted', true, 'cleanup_ids', to_jsonb(v_ids));
end;
$$;

-- -----------------------------------------------------------------------------
-- 5. Delete a workspace
-- -----------------------------------------------------------------------------
-- A live plan or free period covers every workspace its owner still has, so it
-- moves to another one of theirs instead of ending with this one. A plan that
-- doesn't move and would renew is queued to be cancelled.
create function public.delete_workspace(
  p_workspace_id    bigint,
  p_user_id         uuid,
  p_confirm_name    text,
  p_billing_enabled boolean,
  p_zernio_enabled  boolean
)
returns jsonb
language plpgsql
security definer
set search_path to ''
-- Years of daily metrics go with it, which can take longer than the API's 8 s.
set statement_timeout to '50s'
as $$
declare
  v_role         public.workspace_role;
  v_name         text;
  v_subscription text;
  v_lock         bigint;
  v_plan         public.workspace_billing;
  v_plan_live    boolean := false;
  v_trial_live   boolean := false;
  v_moves_plan   boolean := false;
  v_target       bigint;
  v_cancel_id    bigint;
  v_zernio       public.workspace_zernio;
  v_ids          bigint[] := '{}';
  v_id           bigint;
begin
  -- Every member row, so nobody joins the owners, leaves or is removed meanwhile.
  perform 1 from public.workspace_members m
  where m.workspace_id = p_workspace_id
  order by m.user_id
  for update;
  select m.role into v_role
  from public.workspace_members m
  where m.workspace_id = p_workspace_id and m.user_id = p_user_id;
  if not found then
    raise exception 'workspace not found' using errcode = 'P0002', hint = 'workspace_not_found';
  end if;
  if v_role <> 'owner' then
    raise exception 'only an owner can delete a workspace' using errcode = '42501', hint = 'workspace_owner_only';
  end if;
  select w.name into v_name from public.workspaces w where w.id = p_workspace_id;
  if btrim(v_name) is distinct from btrim(p_confirm_name) then
    raise exception 'the name does not match' using errcode = '23514', hint = 'confirm_name_mismatch';
  end if;

  -- The owners' locks of every workspace that could take the plan, in one order.
  for v_lock in
    select p_workspace_id
    union
    select t.workspace_id
    from public.workspace_billing b
    join public.workspace_billing t on t.billing_owner_id = b.billing_owner_id
    where b.workspace_id = p_workspace_id
    order by 1
  loop
    perform private.lock_workspace_owners(v_lock);
  end loop;

  if p_billing_enabled then
    -- The lock apply_billing_event takes first, then the rows: an event for
    -- this subscription is handled before or after, never in between.
    select b.dodo_subscription_id into v_subscription
    from public.workspace_billing b where b.workspace_id = p_workspace_id;
    if v_subscription is not null then
      perform pg_advisory_xact_lock(hashtextextended('billing_subscription:' || v_subscription, 0));
    end if;
    perform 1
    from public.workspace_billing b
    where b.workspace_id = p_workspace_id
       or b.billing_owner_id = (select o.billing_owner_id from public.workspace_billing o
                                where o.workspace_id = p_workspace_id)
    order by b.workspace_id
    for update;
    select b.* into v_plan from public.workspace_billing b where b.workspace_id = p_workspace_id;
    if v_plan.dodo_subscription_id is distinct from v_subscription then
      -- A checkout finished just now.
      raise exception 'the plan changed meanwhile' using errcode = 'PT409', hint = 'billing_changed';
    end if;
    v_trial_live := coalesce(v_plan.trial_ends_at > now(), false);
    v_plan_live  := v_plan.dodo_subscription_id is not null
                    and coalesce(v_plan.status = 'active'
                                 or (v_plan.status in ('past_due', 'cancelled') and v_plan.current_period_end > now()), false);

    -- Another workspace of the same owner that has no access of its own, or for
    -- a paid plan, none that is paid. A workspace without a billing row is free
    -- and needs none. First for the plan with its free period; if that has
    -- nowhere to go, for the free period alone.
    foreach v_moves_plan in array array[true, false] loop
      continue when not (case when v_moves_plan then v_plan_live else v_trial_live end);
      select t.workspace_id into v_target
      from public.workspace_billing t
      join public.workspace_members m
        on m.workspace_id = t.workspace_id and m.user_id = t.billing_owner_id and m.role = 'owner'
      where t.billing_owner_id = v_plan.billing_owner_id
        and t.workspace_id <> p_workspace_id
        -- Never write over a plan that is on hold: it could start charging again.
        and not (v_moves_plan and t.dodo_subscription_id is not null and t.status in ('active', 'past_due'))
        -- Whoever pays must own the new one too, or they couldn't open the
        -- billing portal.
        and (not v_moves_plan
             or v_plan.dodo_payer_user_id is null
             or exists (select 1 from public.workspace_members p
                        where p.workspace_id = t.workspace_id and p.user_id = v_plan.dodo_payer_user_id
                          and p.role = 'owner'))
        -- One plan of theirs is enough: it covers the others.
        and not exists (
          select 1
          from public.workspace_billing s
          join public.workspace_members sm
            on sm.workspace_id = s.workspace_id and sm.user_id = s.billing_owner_id and sm.role = 'owner'
          where s.billing_owner_id = v_plan.billing_owner_id
            and s.workspace_id <> p_workspace_id
            and case when v_moves_plan
                     then s.dodo_subscription_id is not null
                          and (s.status = 'active'
                               or (s.status in ('past_due', 'cancelled') and s.current_period_end > now()))
                     else private.billing_is_live(s) end)
      order by private.billing_is_live(t), t.workspace_id
      limit 1;
      exit when v_target is not null;
    end loop;
    v_moves_plan := v_moves_plan and v_target is not null;

    if v_moves_plan then
      -- First the old row: a subscription id can be in one row only.
      delete from public.workspace_billing b where b.workspace_id = p_workspace_id;
      update public.workspace_billing t
         set status               = v_plan.status,
             dodo_customer_id     = v_plan.dodo_customer_id,
             dodo_payer_user_id   = v_plan.dodo_payer_user_id,
             dodo_subscription_id = v_plan.dodo_subscription_id,
             dodo_product_id      = v_plan.dodo_product_id,
             current_period_end   = v_plan.current_period_end,
             cancel_at_period_end = v_plan.cancel_at_period_end,
             dodo_event_at        = v_plan.dodo_event_at,
             -- The longer free period wins.
             trial_started_at = case when k.keep then t.trial_started_at else v_plan.trial_started_at end,
             trial_ends_at    = case when k.keep then t.trial_ends_at else v_plan.trial_ends_at end,
             trial_source     = case when k.keep then t.trial_source else v_plan.trial_source end
        from (select x.workspace_id,
                     coalesce(x.trial_ends_at, '-infinity') >= coalesce(v_plan.trial_ends_at, '-infinity') as keep
              from public.workspace_billing x where x.workspace_id = v_target) k
       where t.workspace_id = v_target and k.workspace_id = t.workspace_id;
    elsif v_target is not null then
      -- Only the free period. The target's own customer and invoices stay.
      update public.workspace_billing t
         set status           = case when t.dodo_subscription_id is null then 'trialing' else t.status end,
             trial_started_at = v_plan.trial_started_at,
             trial_ends_at    = v_plan.trial_ends_at,
             trial_source     = v_plan.trial_source
       where t.workspace_id = v_target;
    end if;

    if v_plan.dodo_subscription_id is not null and not v_moves_plan then
      -- Later events for it are expected and need nobody's attention.
      insert into private.billing_ended_subscriptions (subscription_id)
      values (v_plan.dodo_subscription_id)
      on conflict (subscription_id) do nothing;
      if v_plan.status in ('active', 'past_due') and not v_plan.cancel_at_period_end then
        insert into private.pending_cleanup (kind, payload)
        values ('dodo_cancel', jsonb_build_object('subscription_id', v_plan.dodo_subscription_id))
        returning id into v_cancel_id;
        v_ids := v_ids || v_cancel_id;
      end if;
    end if;
  end if;

  if p_zernio_enabled then
    select z.* into v_zernio from public.workspace_zernio z where z.workspace_id = p_workspace_id for update;
    if v_zernio.zernio_profile_id is not null
       or v_zernio.zernio_account_id is not null or v_zernio.removing_account_id is not null then
      insert into private.pending_cleanup (kind, payload)
      values ('zernio_profile', jsonb_build_object(
        'profile_id', v_zernio.zernio_profile_id,
        'account_ids', to_jsonb(array_remove(array[v_zernio.zernio_account_id, v_zernio.removing_account_id], null))))
      returning id into v_id;
      v_ids := v_ids || v_id;
    end if;
  end if;

  -- 'editor-avatars' is the only bucket. A new one needs its files listed here too.
  v_ids := v_ids || private.enqueue_storage_cleanup(coalesce((
    select array_agg(o.name order by o.name)
    from storage.objects o
    where o.bucket_id = 'editor-avatars' and o.name like p_workspace_id || '/%'), '{}'));

  delete from public.workspaces w where w.id = p_workspace_id;

  return jsonb_build_object(
    'cleanup_ids', to_jsonb(v_ids),
    'cancel_cleanup_id', v_cancel_id,
    'plan_transferred', v_target is not null,
    -- Only named to someone who can see that workspace.
    'transferred_to_workspace_id', (select m.workspace_id from public.workspace_members m
                                    where m.workspace_id = v_target and m.user_id = p_user_id));
end;
$$;

-- -----------------------------------------------------------------------------
-- 6. A checkout paid after the deletion
-- -----------------------------------------------------------------------------
create table private.abandoned_checkouts (
  nonce_hash text primary key,
  created_at timestamptz not null default now()
);
comment on table private.abandoned_checkouts is
  'Unused checkouts of deleted workspaces and accounts. A subscription started with one is cancelled.';
alter table private.abandoned_checkouts enable row level security;
revoke all on private.abandoned_checkouts from public, anon, authenticated, service_role;

create function private.keep_abandoned_checkout()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
begin
  insert into private.abandoned_checkouts (nonce_hash) values (old.nonce_hash)
  on conflict (nonce_hash) do nothing;
  return null;
end;
$$;
-- However the row goes, also with its workspace. Not the routine removal of old
-- ones by create_billing_checkout_nonce.
create trigger billing_checkout_nonces_keep_abandoned
after delete on private.billing_checkout_nonces
for each row when (old.consumed_at is null and old.created_at > now() - interval '90 days')
execute function private.keep_abandoned_checkout();

-- As in Migration 25, plus the outcome 'abandoned'.
create or replace function public.apply_billing_event(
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

  -- Paid on a checkout page whose workspace or account is gone. Looked up only
  -- now, after waiting for a deletion that was still running.
  if v_outcome in ('unknown_workspace', 'invalid_nonce')
     and exists (select 1 from private.abandoned_checkouts a
                 where a.nonce_hash = encode(extensions.digest(p_checkout_nonce, 'sha256'), 'hex')) then
    insert into private.billing_ended_subscriptions (subscription_id)
    values (p_subscription_id)
    on conflict (subscription_id) do nothing;
    -- Dated back, so that the webhook's own claim_pending_cleanup takes it.
    insert into private.pending_cleanup (kind, payload, updated_at)
    values ('dodo_cancel', jsonb_build_object('subscription_id', p_subscription_id), now() - interval '1 hour');
    v_outcome := 'abandoned';
  end if;

  if v_ended and v_outcome in ('applied', 'ignored') then
    insert into private.billing_ended_subscriptions (subscription_id)
    values (p_subscription_id)
    on conflict (subscription_id) do nothing;
  end if;
  if v_outcome in ('applied', 'stale', 'ignored', 'abandoned') then
    insert into private.billing_webhook_events (event_id, event_type)
    values (p_event_id, p_event_type);
  end if;
  return v_outcome;
end;
$$;

-- -----------------------------------------------------------------------------
-- 7. Privileges
-- -----------------------------------------------------------------------------
revoke all on function
  private.enqueue_storage_cleanup(text[]),
  private.account_deletion_blockers(uuid, boolean),
  private.keep_abandoned_checkout()
from public, anon, authenticated, service_role;

revoke all on function
  public.leave_workspace(bigint),
  public.promote_workspace_owner(bigint, uuid)
from public, anon, service_role;
grant execute on function
  public.leave_workspace(bigint),
  public.promote_workspace_owner(bigint, uuid)
to authenticated;

revoke all on function
  public.claim_pending_cleanup(bigint[], integer),
  public.finish_pending_cleanup(bigint, text),
  public.get_account_deletion_status(uuid, uuid, boolean),
  public.delete_account(uuid, boolean),
  public.delete_workspace(bigint, uuid, text, boolean, boolean)
from public, anon, authenticated;
grant execute on function
  public.claim_pending_cleanup(bigint[], integer),
  public.finish_pending_cleanup(bigint, text),
  public.get_account_deletion_status(uuid, uuid, boolean),
  public.delete_account(uuid, boolean),
  public.delete_workspace(bigint, uuid, text, boolean, boolean)
to service_role;
