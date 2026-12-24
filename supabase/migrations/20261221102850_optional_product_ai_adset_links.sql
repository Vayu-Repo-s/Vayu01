-- =============================================================================
-- Migration 11: optional product on ad links + AI ad-set classification
--
--   1. editor_ad_links.product_id is optional. A link without a product
--      uses the workspace's targets (workspace_settings), exactly as an ad
--      whose roles carry different products already does.
--   2. editor_ad_links.source (manual | auto_ai). auto_ai rows come only
--      from the server's ad-set classifier (service_role), only on the
--      ad_set scope. No end-user request can create one. Like every other
--      column, source never changes after insert.
--   3. private.analytics_editor_ads: a NULL product never appears in
--      product_ids, and an ad keeps a product's targets only when every role
--      on it carries that one product. Every analytics product join was
--      already a LEFT JOIN with COALESCE(product, workspace) targets.
--   4. public.ad_set_classifications: the classifier's cache, one row per
--      (workspace, ad set). Owner/Admin read it; only the server writes it.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Optional product. The composite FK (product_id, workspace_id) is
--    MATCH SIMPLE, so a NULL product_id passes it; the insert guard below
--    finds no product row and lets the NULL through.
-- -----------------------------------------------------------------------------
alter table public.editor_ad_links alter column product_id drop not null;

comment on column public.editor_ad_links.product_id is
  'Optional. NULL: the workspace targets (workspace_settings) apply to the linked ads.';

-- -----------------------------------------------------------------------------
-- 2. Link source.
-- -----------------------------------------------------------------------------
create type public.ad_link_source as enum ('manual', 'auto_ai');

alter table public.editor_ad_links
  add column source public.ad_link_source not null default 'manual';

alter table public.editor_ad_links
  add constraint editor_ad_links_auto_ai_shape check (
    source = 'manual' or (scope = 'ad_set' and product_id is null)
  );

comment on column public.editor_ad_links.source is
  'manual: created by an Owner/Admin. auto_ai: created by the server''s ad-set '
  'classifier (ad_set scope, no product). Never changes.';

-- Insert guard (migration 20261218160401) plus: only the server may write an
-- auto_ai link. Checked before guard_may_check, so it holds for everyone.
create or replace function private.editor_ad_links_guard_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  editor_active  boolean;
  product_active boolean;
begin
  if new.source = 'auto_ai' and (
       coalesce(current_setting('role', true), 'none') in ('anon', 'authenticated')
       or coalesce((select auth.jwt()) ->> 'role', '') in ('anon', 'authenticated'))
  then
    raise exception 'only the server can create an automatic link'
      using errcode = '42501', hint = 'auto_link_server_only';
  end if;

  if not private.guard_may_check(new.workspace_id) then
    return new;  -- RLS rejects the write before anything is read
  end if;

  select e.is_active into editor_active
  from public.editors e
  where e.id = new.editor_id and e.workspace_id = new.workspace_id
  for share;

  if new.product_id is not null then
    select p.is_active into product_active
    from public.products p
    where p.id = new.product_id and p.workspace_id = new.workspace_id
    for share;
  end if;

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

-- Update guard (core schema) with source in the immutable columns.
create or replace function private.editor_ad_links_guard_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.unlinked_at is not null then
    raise exception 'editor_ad_links % is already unlinked and cannot change', old.id
      using errcode = 'check_violation';
  end if;

  if (new.workspace_id, new.editor_id, new.product_id, new.role, new.scope,
      new.campaign_id, new.ad_set_id, new.ad_id, new.assigned_by, new.assigned_at, new.source)
     is distinct from
     (old.workspace_id, old.editor_id, old.product_id, old.role, old.scope,
      old.campaign_id, old.ad_set_id, old.ad_id, old.assigned_by, old.assigned_at, old.source)
  then
    raise exception 'editor_ad_links can only be unlinked; create a new link instead'
      using errcode = 'check_violation';
  end if;

  if new.unlinked_at is not null then
    new.unlinked_by := coalesce((select auth.uid()), new.unlinked_by);
  end if;
  return new;
end;
$$;

-- The classifier asks "was this ad set ever unlinked?" per workspace.
create index editor_ad_links_unlinked_ad_set_idx
  on public.editor_ad_links (workspace_id, ad_set_id)
  where scope = 'ad_set' and unlinked_at is not null;

-- -----------------------------------------------------------------------------
-- 3. Assignments per (editor, ad): NULL products are not products.
--    product_id (whose targets apply) is set only when every role the editor
--    holds on the ad carries the same product; a mix of one product and
--    "no product" falls back to the workspace targets, like a mix of two
--    products. product_ids lists the real products only ('{}' when none).
--    Same signature and return type as migration 20261218163425.
-- -----------------------------------------------------------------------------
create or replace function private.analytics_editor_ads(
  p_workspace_id bigint,
  p_product_id   bigint,
  p_role         public.editor_role,
  p_editor_id    bigint
)
returns table (
  editor_id   bigint,
  ad_id       bigint,
  product_id  bigint,
  product_ids bigint[],
  roles       public.editor_role[]
)
language sql
stable
set search_path = ''
as $$
  select r.editor_id,
         r.ad_id,
         case when bool_and(r.product_id is not null) and count(distinct r.product_id) = 1
              then min(r.product_id) end,
         coalesce(array_agg(distinct r.product_id order by r.product_id)
                    filter (where r.product_id is not null), '{}'),
         array_agg(r.role order by r.role)
  from private.resolved_ad_assignments() r
  where r.workspace_id = p_workspace_id
    and (p_product_id is null or r.product_id = p_product_id)
    and (p_role is null or r.role = p_role)
    and (p_editor_id is null or r.editor_id = p_editor_id)
  group by r.editor_id, r.ad_id;
$$;

-- -----------------------------------------------------------------------------
-- 4. Classification cache.
--    roster_hash: the active editors (id + name), the model and the question
--    set the answer was computed with; a change re-classifies the ad set.
--    status: matched (auto-linked), review (a likely editor, no link),
--    unmatched (no editor), error (the API failed; retried next run).
-- -----------------------------------------------------------------------------
create table public.ad_set_classifications (
  id                  bigint generated always as identity primary key,
  workspace_id        bigint not null references public.workspaces (id) on delete cascade,
  ad_set_id           bigint not null,
  ad_set_name         text   not null,
  roster_hash         text   not null check (roster_hash ~ '^[0-9a-f]{64}$'),
  status              text   not null check (status in ('matched', 'review', 'unmatched', 'error')),
  suggested_editor_id bigint,
  noul_score          numeric(5,4) check (noul_score between 0 and 1),
  choice_probability  numeric(5,4) check (choice_probability between 0 and 1),
  model               text   not null check (char_length(model) between 1 and 100),
  classified_at       timestamptz not null default now(),

  unique (workspace_id, ad_set_id),
  foreign key (ad_set_id, workspace_id) references public.ad_sets (id, workspace_id) on delete cascade,
  -- An editor of this workspace only; deleting the editor clears the suggestion.
  foreign key (suggested_editor_id, workspace_id)
    references public.editors (id, workspace_id) on delete set null (suggested_editor_id)
);

create index ad_set_classifications_ad_set_id_idx on public.ad_set_classifications (ad_set_id);
create index ad_set_classifications_suggested_editor_idx
  on public.ad_set_classifications (suggested_editor_id) where suggested_editor_id is not null;

comment on table public.ad_set_classifications is
  'AI ad-set -> editor classification cache. Owner/Admin read; only the server (service_role) writes.';

alter table public.ad_set_classifications enable row level security;

revoke all on public.ad_set_classifications from anon, authenticated;
grant select on public.ad_set_classifications to authenticated;
grant all on public.ad_set_classifications to service_role;

create policy ad_set_classifications_select on public.ad_set_classifications
  for select to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));
