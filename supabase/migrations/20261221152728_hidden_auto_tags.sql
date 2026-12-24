-- =============================================================================
-- Hidden automatic tags.
--
-- Owners/Admins can hide an automatic tag (the app's computed profile and
-- craft labels) on an editor's profile or on one of the editor's creative
-- units, and restore it later. Display state only: no score, rollup or
-- analytics RPC reads this table.
--   * unit_key NULL: a profile code. Owner/Admin only; the editor never sees it.
--   * unit_key 'v:<video_id>' / 'a:<meta_ad_id>': a unit code, keyed exactly
--     like private.analytics_units. The unit must be resolved to the editor
--     when it is hidden (the Migration 12 guard, hint unit_not_attributed).
--     The linked editor reads only the craft codes on their own units, never
--     the spend-derived ones (winner_iterate, testing_low_spend).
-- One row = hidden. Restoring deletes the row. Insert/delete only.
-- =============================================================================

create table public.editor_hidden_auto_tags (
  id           bigint generated always as identity primary key,
  workspace_id bigint not null references public.workspaces (id) on delete cascade,
  editor_id    bigint not null,
  unit_key     text,
  code         text   not null,
  created_by   uuid   default auth.uid() references auth.users (id) on delete set null,
  created_at   timestamptz not null default now(),

  foreign key (editor_id, workspace_id) references public.editors (id, workspace_id) on delete cascade,
  constraint editor_hidden_auto_tags_unit_key_format check (
    unit_key is null or unit_key ~ '^[va]:[!-~]{1,100}$'
  ),
  -- Profile codes only on the profile, unit codes only on a unit.
  constraint editor_hidden_auto_tags_code_scope check (
    (unit_key is null and code in (
      'excellent', 'strong', 'needs_coaching', 'insufficient_data', 'low_data',
      'a_player', 'fast_grinder', 'at_risk', 'slow_winner'))
    or (unit_key is not null and code in (
      'fix_hook', 'fix_body', 'fix_cta_or_lp', 'winner_iterate', 'testing_low_spend',
      'low_data', 'short_video', 'strong_craft'))
  )
);

-- One row per hidden code (the profile shares ''). Its (workspace_id,
-- editor_id) prefix also serves the per-editor reads.
create unique index editor_hidden_auto_tags_unique
  on public.editor_hidden_auto_tags (workspace_id, editor_id, coalesce(unit_key, ''), code);
create index editor_hidden_auto_tags_editor_id_idx on public.editor_hidden_auto_tags (editor_id);
create index editor_hidden_auto_tags_created_by_idx
  on public.editor_hidden_auto_tags (created_by) where created_by is not null;

comment on table public.editor_hidden_auto_tags is
  'Automatic tags an Owner/Admin hid. unit_key NULL = profile code (Owner/Admin only); '
  'otherwise a unit code. Display state only, never read by analytics. Insert/delete only.';

-- Same unit attribution rule as manual unit tags (one function, so the two
-- can never drift): a unit_key must be resolved to the editor, keyed like
-- private.analytics_units (win_unit_mode 'ad_id' included). It reads only
-- NEW.workspace_id, NEW.editor_id and NEW.unit_key.
create trigger editor_hidden_auto_tags_guard_insert
  before insert on public.editor_hidden_auto_tags
  for each row execute function private.editor_tags_guard_insert();

-- -----------------------------------------------------------------------------
-- Privileges and RLS.
-- created_by has no client insert grant: it is always the caller (default).
-- -----------------------------------------------------------------------------
alter table public.editor_hidden_auto_tags enable row level security;

revoke all on public.editor_hidden_auto_tags from anon, authenticated;
grant select, delete on public.editor_hidden_auto_tags to authenticated;
grant insert (workspace_id, editor_id, unit_key, code) on public.editor_hidden_auto_tags to authenticated;
grant all on public.editor_hidden_auto_tags to service_role;

-- Owner/Admin read every row; an active linked editor reads only the
-- editor-safe craft codes on their own units (never a profile code, never a
-- spend-derived code, never another editor's row).
create policy editor_hidden_auto_tags_select on public.editor_hidden_auto_tags
  for select to authenticated
  using (
    workspace_id in (select private.workspace_ids_with_role('{owner,admin}'))
    or (
      unit_key is not null
      and code in ('fix_hook', 'fix_body', 'fix_cta_or_lp', 'low_data', 'short_video', 'strong_craft')
      and editor_id in (select private.my_editor_ids())
    )
  );
create policy editor_hidden_auto_tags_insert on public.editor_hidden_auto_tags
  for insert to authenticated
  with check (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));
create policy editor_hidden_auto_tags_delete on public.editor_hidden_auto_tags
  for delete to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));
