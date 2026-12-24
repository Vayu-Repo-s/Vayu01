-- =============================================================================
-- Manual feedback tags.
--
-- Owners/Admins add free-text tags next to the automatic craft tags (which,
-- with every score, stay exactly as they are; nothing here feeds analytics).
--   * unit_key NULL: a profile tag on the editor. Owner/Admin only; the
--     editor never sees it.
--   * unit_key 'v:<video_id>' / 'a:<meta_ad_id>': a tag on one creative unit,
--     keyed exactly like private.analytics_units (the key Editor Detail and
--     My Performance show): 'a:<meta_ad_id>' in win_unit_mode 'ad_id', else
--     ads.creative_unit_key.
--     The unit must be resolved to that editor when the tag is created
--     (guard trigger, hint unit_not_attributed). The linked editor reads
--     their own unit tags; other editors never see them.
-- Tags are immutable: add and delete only (no UPDATE grant or policy).
-- =============================================================================

create table public.editor_tags (
  id           bigint generated always as identity primary key,
  workspace_id bigint not null references public.workspaces (id) on delete cascade,
  editor_id    bigint not null,
  unit_key     text,
  label        text   not null,
  created_by   uuid   default auth.uid() references auth.users (id) on delete set null,
  created_at   timestamptz not null default now(),

  foreign key (editor_id, workspace_id) references public.editors (id, workspace_id) on delete cascade,
  constraint editor_tags_unit_key_format check (
    unit_key is null or unit_key ~ '^[va]:[!-~]{1,100}$'
  ),
  constraint editor_tags_label_trimmed check (
    label = btrim(label) and char_length(label) between 1 and 80 and label !~ '[[:cntrl:]]'
  )
);

-- Case-insensitive duplicates per editor and unit (profile tags share '').
-- Its (workspace_id, editor_id) prefix also serves the per-editor reads.
create unique index editor_tags_unique_label
  on public.editor_tags (workspace_id, editor_id, coalesce(unit_key, ''), lower(label));
create index editor_tags_editor_id_idx on public.editor_tags (editor_id);
create index editor_tags_created_by_idx on public.editor_tags (created_by) where created_by is not null;

comment on table public.editor_tags is
  'Manual feedback tags. unit_key NULL = editor profile tag (Owner/Admin only); '
  'otherwise a creative unit tag the linked editor may read. Insert/delete only.';

-- -----------------------------------------------------------------------------
-- Insert guard: a unit tag must name a creative unit resolved to the editor.
-- Same caller rule as the link guards: RLS rejects a non-manager before this
-- reads anything; service_role and migrations are always checked.
-- -----------------------------------------------------------------------------
create function private.editor_tags_guard_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- No unit, a malformed key (editor_tags_unit_key_format refuses it right
  -- after this trigger) or a non-manager (RLS refuses): nothing to look up.
  if new.unit_key is null
     or new.unit_key !~ '^[va]:[!-~]{1,100}$'
     or not private.guard_may_check(new.workspace_id) then
    return new;
  end if;

  -- The unit key exactly as private.analytics_units builds it: the ad's
  -- 'a:<meta_ad_id>' when win_unit_mode = 'ad_id', else ads.creative_unit_key.
  if not exists (
    select 1
    from public.ads a
    join private.resolved_ad_assignments() r on r.ad_id = a.id
    join public.workspace_settings s on s.workspace_id = a.workspace_id
    where a.workspace_id = new.workspace_id
      and r.workspace_id = new.workspace_id
      and r.editor_id = new.editor_id
      and new.unit_key = case when s.win_unit_mode = 'ad_id' then 'a:' || a.meta_ad_id
                              else a.creative_unit_key end
  ) then
    raise exception 'creative unit is not attributed to editor %', new.editor_id
      using errcode = 'check_violation', hint = 'unit_not_attributed';
  end if;
  return new;
end;
$$;

create trigger editor_tags_guard_insert
  before insert on public.editor_tags
  for each row execute function private.editor_tags_guard_insert();

-- -----------------------------------------------------------------------------
-- Privileges and RLS.
-- created_by has no client insert grant: it is always the caller (default).
-- -----------------------------------------------------------------------------
alter table public.editor_tags enable row level security;

revoke all on public.editor_tags from anon, authenticated;
grant select, delete on public.editor_tags to authenticated;
grant insert (workspace_id, editor_id, unit_key, label) on public.editor_tags to authenticated;
grant all on public.editor_tags to service_role;

-- Owner/Admin read every tag; an active linked editor reads only their own
-- unit tags (never a profile tag, never another editor's).
create policy editor_tags_select on public.editor_tags
  for select to authenticated
  using (
    workspace_id in (select private.workspace_ids_with_role('{owner,admin}'))
    or (unit_key is not null and editor_id in (select private.my_editor_ids()))
  );
create policy editor_tags_insert on public.editor_tags
  for insert to authenticated
  with check (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));
create policy editor_tags_delete on public.editor_tags
  for delete to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));

revoke all on function private.editor_tags_guard_insert() from public, anon, authenticated;
