-- =============================================================================
-- Close races the API routes could only check, not enforce:
--   1. Product ROAS targets: a product's EFFECTIVE pair
--        target    = coalesce(products.target_roas,    workspace_settings.target_roas)
--        breakeven = coalesce(products.breakeven_roas, workspace_settings.breakeven_roas)
--      must keep target >= breakeven, whichever table changes and however
--      many PATCHes run at once.
--   2. Connect Ad: an editor or product archived between the route's check
--      and the INSERT must not get a new link.
--
-- The guards are SECURITY DEFINER (they must see and lock rows whatever the
-- caller's RLS). BEFORE triggers run before RLS WITH CHECK, so each guard
-- first asks whether the caller may manage the workspace; if not, it does
-- no lookup at all and RLS rejects the write (42501). Nothing about another
-- workspace's rows can be learnt from a guard's error.
--
-- Errors are check_violation (23514, like the other guards) with a HINT the
-- API maps to a specific 422.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Who may a guard run its privileged checks for?
--   - end-user requests (role anon/authenticated): Owner/Admin of the
--     workspace only;
--   - everything else (service_role, postgres, migrations): always.
-- `role` is the session's SET ROLE (PostgREST sets it per request) and is
-- not changed by SECURITY DEFINER; the JWT role claim is checked as well.
-- -----------------------------------------------------------------------------
create function private.guard_may_check(p_workspace_id bigint)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select
    not (
      coalesce(current_setting('role', true), 'none') in ('anon', 'authenticated')
      or coalesce((select auth.jwt()) ->> 'role', '') in ('anon', 'authenticated')
    )
    or private.has_workspace_role(p_workspace_id, '{owner,admin}');
$$;

-- -----------------------------------------------------------------------------
-- 1a. Both overrides set: a plain CHECK.
-- -----------------------------------------------------------------------------
alter table public.products
  add constraint products_roas_order check (
    breakeven_roas is null or target_roas is null or target_roas >= breakeven_roas
  );

-- -----------------------------------------------------------------------------
-- 1b. Effective pair on products writes.
--     FOR SHARE on the workspace_settings row: a concurrent settings change
--     either committed first (its values are read here) or waits for this
--     transaction. Concurrent PATCHes of one product are serialised by the
--     product's row lock, and NEW is always the full row as it will be
--     stored, so two one-sided PATCHes can't combine into a bad pair.
-- -----------------------------------------------------------------------------
create function private.products_guard_effective_roas()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  ws_breakeven numeric;
  ws_target    numeric;
begin
  if tg_op = 'UPDATE'
     and (new.breakeven_roas, new.target_roas, new.workspace_id)
         is not distinct from (old.breakeven_roas, old.target_roas, old.workspace_id) then
    return new;  -- ROAS untouched (rename, archive, ...): nothing to check
  end if;
  if new.breakeven_roas is null and new.target_roas is null then
    return new;  -- the workspace pair, which its own CHECK keeps in order
  end if;
  if not private.guard_may_check(new.workspace_id) then
    return new;  -- RLS rejects the write
  end if;

  select s.breakeven_roas, s.target_roas into ws_breakeven, ws_target
  from public.workspace_settings s
  where s.workspace_id = new.workspace_id
  for share;

  if coalesce(new.target_roas, ws_target) < coalesce(new.breakeven_roas, ws_breakeven) then
    raise exception 'product effective target_roas (%) is below its effective breakeven_roas (%)',
        coalesce(new.target_roas, ws_target), coalesce(new.breakeven_roas, ws_breakeven)
      using errcode = 'check_violation', hint = 'product_effective_roas_order';
  end if;
  return new;
end;
$$;

create trigger products_guard_effective_roas
  before insert or update on public.products
  for each row execute function private.products_guard_effective_roas();

-- -----------------------------------------------------------------------------
-- 1c. Effective pair on workspace_settings changes.
--     The UPDATE already holds this row's lock, which conflicts with the
--     products guard's FOR SHARE, so the two always serialise (each takes
--     only this one lock first: no deadlock). Plain reads of products see
--     every product write committed before this statement's lock was won
--     (READ COMMITTED takes a fresh snapshot per query in a volatile
--     function).
-- -----------------------------------------------------------------------------
create function private.workspace_settings_guard_product_roas()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  bad record;
begin
  if (new.breakeven_roas, new.target_roas) is not distinct from (old.breakeven_roas, old.target_roas) then
    return new;
  end if;
  if not private.guard_may_check(new.workspace_id) then
    return new;  -- RLS rejects the write
  end if;

  select p.id, p.name into bad
  from public.products p
  where p.workspace_id = new.workspace_id
    and coalesce(p.target_roas, new.target_roas) < coalesce(p.breakeven_roas, new.breakeven_roas)
  order by p.id
  limit 1;

  if found then
    raise exception 'these ROAS targets would put product % below its breakeven', bad.id
      using errcode = 'check_violation',
            hint = 'workspace_settings_inverts_product_roas',
            detail = format('product_id=%s name=%s', bad.id, bad.name);
  end if;
  return new;
end;
$$;

create trigger workspace_settings_guard_product_roas
  before update on public.workspace_settings
  for each row execute function private.workspace_settings_guard_product_roas();

-- -----------------------------------------------------------------------------
-- 2. Only active editors and products can be linked.
--    FOR SHARE locks both rows until this insert's transaction ends, so a
--    concurrent archive either commits first (and is seen here) or waits
--    until the link exists. The FK checks alone take FOR KEY SHARE, which
--    does not block an is_active update.
-- -----------------------------------------------------------------------------
create function private.editor_ad_links_guard_insert()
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
    raise exception 'editor % is archived and cannot be linked', new.editor_id
      using errcode = 'check_violation', hint = 'editor_archived';
  end if;
  if product_active is false then
    raise exception 'product % is archived and cannot be linked', new.product_id
      using errcode = 'check_violation', hint = 'product_archived';
  end if;
  return new;
end;
$$;

create trigger editor_ad_links_guard_insert
  before insert on public.editor_ad_links
  for each row execute function private.editor_ad_links_guard_insert();

-- Trigger functions need no EXECUTE grant; nobody may call these directly.
revoke all on function
  private.guard_may_check(bigint),
  private.products_guard_effective_roas(),
  private.workspace_settings_guard_product_roas(),
  private.editor_ad_links_guard_insert()
from public, anon, authenticated;
