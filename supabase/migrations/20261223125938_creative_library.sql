-- =============================================================================
-- Migration 20: Creative Library (custom columns, structured tags, safe read)
--
-- Tables (all workspace-scoped; every member - Owner, Admin or Editor - may
-- read and write their own workspace's rows, outsiders and anon nothing)
--   creative_library_columns      user-defined columns of the library table
--   creative_library_cell_values  one value per (ad, column)
--   creative_tag_groups           e.g. "Style", "Hook Type"
--   creative_tag_options          e.g. "Offer", "UGC"
--   creative_ad_tags              which options an ad carries
--
-- Tenancy: every reference is a composite FK on (id, workspace_id), so an ad,
-- column, group or option of another workspace can never be referenced, for
-- any role. Clients have no UPDATE grant on workspace_id, column_type,
-- group_id or any id.
--
-- Functions
--   get_creative_library_items    SECURITY DEFINER: ads and ad_daily_metrics
--                                 are not readable by editors. It checks the
--                                 caller's membership first and builds each
--                                 row from an allow-list. The financial keys
--                                 (spend, revenue, roas, cpa, currency) and
--                                 the campaign / ad set / product names are
--                                 added only for Owner/Admin; for an editor
--                                 the keys don't exist at all, and neither the
--                                 order, the search nor the total depends on
--                                 them.
--   set_creative_library_cell, set_creative_ad_tags, set_creative_ad_tag,
--   create_creative_tag_starter   SECURITY INVOKER: RLS and the column grants
--                                 authorise them; they only make a multi-step
--                                 write atomic.
--
-- Math (docs/evaluation-rules.md section 1): each rate is SUM / SUM over the
-- ad's daily rows in the period, NULL when the denominator is 0. One row per
-- ad, so an ad with several editors is never counted twice.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Pure validators
-- -----------------------------------------------------------------------------

-- Trimmed, 1..80 characters, no control characters (as editor_tags.label).
create function private.is_library_name(p_name text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_name is not null
     and p_name = btrim(p_name)
     and char_length(p_name) between 1 and 80
     and p_name !~ '[[:cntrl:]]';
$$;

-- Options of a select column: [{ "id", "label", "color" }], at most 100, ids
-- and labels (any case) unique. Any other column type has no options.
create function private.is_library_options(p_type text, p_options jsonb)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_item   jsonb;
  v_ids    text[] := '{}';
  v_labels text[] := '{}';
begin
  if p_options is null or jsonb_typeof(p_options) <> 'array' then
    return false;
  end if;
  if p_type not in ('single_select', 'multi_select') then
    return jsonb_array_length(p_options) = 0;
  end if;
  if jsonb_array_length(p_options) > 100 then
    return false;
  end if;
  for v_item in select e.value from jsonb_array_elements(p_options) e loop
    if jsonb_typeof(v_item) <> 'object'
       or not (v_item ?& array['id', 'label', 'color'])
       or v_item - array['id', 'label', 'color'] <> '{}'::jsonb
       or jsonb_typeof(v_item -> 'id') <> 'string'
       or (v_item ->> 'id') !~ '^[a-z0-9-]{1,40}$'
       or jsonb_typeof(v_item -> 'label') <> 'string'
       or not private.is_library_name(v_item ->> 'label')
       or not (
         jsonb_typeof(v_item -> 'color') = 'null'
         or (jsonb_typeof(v_item -> 'color') = 'string' and (v_item ->> 'color') ~ '^#[0-9A-Fa-f]{6}$')
       )
       or (v_item ->> 'id') = any (v_ids)
       or lower(v_item ->> 'label') = any (v_labels)
    then
      return false;
    end if;
    v_ids := v_ids || (v_item ->> 'id');
    v_labels := v_labels || lower(v_item ->> 'label');
  end loop;
  return true;
end;
$$;

-- Does a cell value fit its column? Numbers are bounded so that every stored
-- value survives a round trip through JSON.
create function private.is_library_value(p_type text, p_options jsonb, p_value jsonb)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_kind text := jsonb_typeof(p_value);
  v_text text := p_value #>> '{}';
begin
  if p_value is null then
    return false;
  end if;
  case p_type
    when 'text' then
      return v_kind = 'string' and char_length(v_text) <= 2000 and btrim(v_text) <> '';
    when 'number' then
      return v_kind = 'number' and abs(v_text::numeric) <= 1000000000000000;
    when 'url' then
      return v_kind = 'string' and private.is_https_url(v_text);
    when 'date' then
      if v_kind <> 'string' or v_text !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
        return false;
      end if;
      -- make_date refuses 2026-02-30 and year 0.
      begin
        perform make_date(split_part(v_text, '-', 1)::integer,
                          split_part(v_text, '-', 2)::integer,
                          split_part(v_text, '-', 3)::integer);
        return true;
      exception when datetime_field_overflow then
        return false;
      end;
    when 'single_select' then
      return v_kind = 'string'
         and exists (select 1 from jsonb_array_elements(p_options) o where o.value ->> 'id' = v_text);
    when 'multi_select' then
      if v_kind <> 'array' or jsonb_array_length(p_value) not between 1 and 100 then
        return false;
      end if;
      return not exists (
               select 1
               from jsonb_array_elements(p_value) v
               where jsonb_typeof(v.value) <> 'string'
                  or not exists (
                    select 1 from jsonb_array_elements(p_options) o
                    where o.value ->> 'id' = v.value #>> '{}'))
         and (select count(*) = count(distinct v.value) from jsonb_array_elements(p_value) v);
    else
      return false;
  end case;
end;
$$;

-- -----------------------------------------------------------------------------
-- Tables. position is a double so one row can move between two neighbours with
-- a single update. The default, Infinity, means "last": the trigger below
-- replaces it, and the CHECKs refuse it.
-- -----------------------------------------------------------------------------
create table public.creative_library_columns (
  id           bigint generated always as identity primary key,
  workspace_id bigint not null references public.workspaces (id) on delete cascade,
  name         text not null constraint creative_library_columns_name_valid check (private.is_library_name(name)),
  column_type  text not null constraint creative_library_columns_type_valid
    check (column_type in ('text', 'number', 'url', 'date', 'single_select', 'multi_select')),
  options      jsonb not null default '[]'::jsonb,
  position     double precision not null default 'Infinity' constraint creative_library_columns_position_valid
    check (position between -1000000000 and 1000000000),
  is_visible   boolean not null default true,
  created_by   uuid default auth.uid(),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint creative_library_columns_options_valid check (private.is_library_options(column_type, options)),
  unique (id, workspace_id)
);
create index creative_library_columns_workspace_idx on public.creative_library_columns (workspace_id, position, id);

create table public.creative_library_cell_values (
  workspace_id bigint not null references public.workspaces (id) on delete cascade,
  ad_id        bigint not null,
  column_id    bigint not null,
  value        jsonb  not null,
  updated_by   uuid default auth.uid(),
  updated_at   timestamptz not null default now(),
  primary key (ad_id, column_id),
  foreign key (ad_id, workspace_id) references public.ads (id, workspace_id) on delete cascade,
  foreign key (column_id, workspace_id)
    references public.creative_library_columns (id, workspace_id) on delete cascade
);
create index creative_library_cell_values_column_idx on public.creative_library_cell_values (column_id, workspace_id);
create index creative_library_cell_values_workspace_idx on public.creative_library_cell_values (workspace_id);

create table public.creative_tag_groups (
  id           bigint generated always as identity primary key,
  workspace_id bigint not null references public.workspaces (id) on delete cascade,
  name         text not null constraint creative_tag_groups_name_valid check (private.is_library_name(name)),
  position     double precision not null default 'Infinity' constraint creative_tag_groups_position_valid
    check (position between -1000000000 and 1000000000),
  created_by   uuid default auth.uid(),
  created_at   timestamptz not null default now(),
  unique (id, workspace_id)
);
create unique index creative_tag_groups_unique_name on public.creative_tag_groups (workspace_id, lower(name));

create table public.creative_tag_options (
  id           bigint generated always as identity primary key,
  workspace_id bigint not null references public.workspaces (id) on delete cascade,
  group_id     bigint not null,
  name         text not null constraint creative_tag_options_name_valid check (private.is_library_name(name)),
  color        text constraint creative_tag_options_color_valid check (color ~ '^#[0-9A-Fa-f]{6}$'),
  position     double precision not null default 'Infinity' constraint creative_tag_options_position_valid
    check (position between -1000000000 and 1000000000),
  created_at   timestamptz not null default now(),
  unique (id, workspace_id),
  foreign key (group_id, workspace_id) references public.creative_tag_groups (id, workspace_id) on delete cascade
);
create unique index creative_tag_options_unique_name on public.creative_tag_options (group_id, lower(name));
create index creative_tag_options_workspace_idx on public.creative_tag_options (workspace_id);

create table public.creative_ad_tags (
  workspace_id  bigint not null references public.workspaces (id) on delete cascade,
  ad_id         bigint not null,
  tag_option_id bigint not null,
  created_by    uuid default auth.uid(),
  created_at    timestamptz not null default now(),
  primary key (ad_id, tag_option_id),
  foreign key (ad_id, workspace_id) references public.ads (id, workspace_id) on delete cascade,
  foreign key (tag_option_id, workspace_id)
    references public.creative_tag_options (id, workspace_id) on delete cascade
);
create index creative_ad_tags_option_idx on public.creative_ad_tags (tag_option_id, workspace_id);
create index creative_ad_tags_workspace_idx on public.creative_ad_tags (workspace_id);

-- -----------------------------------------------------------------------------
-- Triggers
-- -----------------------------------------------------------------------------
create trigger creative_library_columns_set_updated_at
  before update on public.creative_library_columns
  for each row execute function private.set_updated_at();

-- No position given: after the last sibling. Two concurrent inserts may tie;
-- readers order by position, then id. Runs as the caller, under RLS.
create function private.creative_library_default_position()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.position is distinct from 'Infinity' then
    return new;
  end if;
  case tg_table_name
    when 'creative_library_columns' then
      select coalesce(max(c.position) + 1, 0) into new.position
      from public.creative_library_columns c where c.workspace_id = new.workspace_id;
    when 'creative_tag_groups' then
      select coalesce(max(g.position) + 1, 0) into new.position
      from public.creative_tag_groups g where g.workspace_id = new.workspace_id;
    when 'creative_tag_options' then
      select coalesce(max(o.position) + 1, 0) into new.position
      from public.creative_tag_options o
      where o.group_id = new.group_id and o.workspace_id = new.workspace_id;
  end case;
  return new;
end;
$$;

create trigger creative_library_columns_default_position
  before insert on public.creative_library_columns
  for each row execute function private.creative_library_default_position();
create trigger creative_tag_groups_default_position
  before insert on public.creative_tag_groups
  for each row execute function private.creative_library_default_position();
create trigger creative_tag_options_default_position
  before insert on public.creative_tag_options
  for each row execute function private.creative_library_default_position();

-- A column keeps its type, so stored values always fit it (any writer).
create function private.creative_library_columns_guard_type()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.column_type is distinct from old.column_type then
    raise exception 'column_type cannot change'
      using errcode = 'check_violation', hint = 'column_type_immutable';
  end if;
  return new;
end;
$$;
create trigger creative_library_columns_guard_type
  before update of column_type on public.creative_library_columns
  for each row execute function private.creative_library_columns_guard_type();

-- Every cell value must fit its column. The column row is locked FOR SHARE, so
-- a concurrent options change either is seen here or waits for this write and
-- then cleans it up (trigger below). Definer: FOR SHARE needs a table-level
-- privilege clients don't have. A caller outside the workspace learns nothing:
-- the check is skipped and RLS refuses the row.
create function private.creative_library_cells_guard_value()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_type    text;
  v_options jsonb;
  v_user    uuid := (select auth.uid());
begin
  if v_user is not null and not private.has_workspace_role(new.workspace_id, '{owner,admin,editor}') then
    return new;
  end if;
  new.updated_at := now();
  if tg_op = 'UPDATE' then
    new.updated_by := coalesce(v_user, new.updated_by);
  end if;

  select c.column_type, c.options into v_type, v_options
  from public.creative_library_columns c
  where c.id = new.column_id and c.workspace_id = new.workspace_id
  for share;
  if not found then
    return new;  -- the composite FK refuses it
  end if;
  if not private.is_library_value(v_type, v_options, new.value) then
    raise exception 'value does not fit the column'
      using errcode = 'check_violation', hint = 'invalid_cell_value';
  end if;
  return new;
end;
$$;
create trigger creative_library_cells_guard_value
  before insert or update on public.creative_library_cell_values
  for each row execute function private.creative_library_cells_guard_value();

-- Removing a select option removes it from every cell; a cell left empty goes.
create function private.creative_library_columns_prune_cells()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_ids text[] := array(select o.value ->> 'id' from jsonb_array_elements(new.options) o);
begin
  if new.column_type = 'single_select' then
    delete from public.creative_library_cell_values v
    where v.column_id = new.id and not ((v.value #>> '{}') = any (v_ids));
  elsif new.column_type = 'multi_select' then
    delete from public.creative_library_cell_values v
    where v.column_id = new.id and not (v.value ?| v_ids);
    update public.creative_library_cell_values v
    set value = (select jsonb_agg(e.value order by e.ord)
                 from jsonb_array_elements(v.value) with ordinality as e(value, ord)
                 where (e.value #>> '{}') = any (v_ids))
    where v.column_id = new.id
      and exists (select 1 from jsonb_array_elements(v.value) e where not ((e.value #>> '{}') = any (v_ids)));
  end if;
  return null;
end;
$$;
create trigger creative_library_columns_prune_cells
  after update of options on public.creative_library_columns
  for each row when (new.options is distinct from old.options)
  execute function private.creative_library_columns_prune_cells();

-- -----------------------------------------------------------------------------
-- Privileges and RLS: any member of the workspace. Ids, workspace_id, type,
-- group and authorship are not client-writable after (or, for authorship, at)
-- insert. creative_ad_tags rows are only added and removed.
-- -----------------------------------------------------------------------------
alter table public.creative_library_columns     enable row level security;
alter table public.creative_library_cell_values enable row level security;
alter table public.creative_tag_groups          enable row level security;
alter table public.creative_tag_options         enable row level security;
alter table public.creative_ad_tags             enable row level security;

revoke all on public.creative_library_columns, public.creative_library_cell_values, public.creative_tag_groups,
  public.creative_tag_options, public.creative_ad_tags from anon, authenticated;
grant all on public.creative_library_columns, public.creative_library_cell_values, public.creative_tag_groups,
  public.creative_tag_options, public.creative_ad_tags to service_role;
grant select, delete on public.creative_library_columns, public.creative_library_cell_values, public.creative_tag_groups,
  public.creative_tag_options, public.creative_ad_tags to authenticated;

grant insert (workspace_id, name, column_type, options, position, is_visible),
      update (name, options, position, is_visible) on public.creative_library_columns to authenticated;
grant insert (workspace_id, ad_id, column_id, value),
      update (value) on public.creative_library_cell_values to authenticated;
grant insert (workspace_id, name, position),
      update (name, position) on public.creative_tag_groups to authenticated;
grant insert (workspace_id, group_id, name, color, position),
      update (name, color, position) on public.creative_tag_options to authenticated;
grant insert (workspace_id, ad_id, tag_option_id) on public.creative_ad_tags to authenticated;

create policy creative_library_columns_select on public.creative_library_columns
  for select to authenticated using (workspace_id in (select private.user_workspace_ids()));
create policy creative_library_columns_insert on public.creative_library_columns
  for insert to authenticated with check (workspace_id in (select private.user_workspace_ids()));
create policy creative_library_columns_update on public.creative_library_columns
  for update to authenticated using (workspace_id in (select private.user_workspace_ids()))
  with check (workspace_id in (select private.user_workspace_ids()));
create policy creative_library_columns_delete on public.creative_library_columns
  for delete to authenticated using (workspace_id in (select private.user_workspace_ids()));

create policy creative_library_cell_values_select on public.creative_library_cell_values
  for select to authenticated using (workspace_id in (select private.user_workspace_ids()));
create policy creative_library_cell_values_insert on public.creative_library_cell_values
  for insert to authenticated with check (workspace_id in (select private.user_workspace_ids()));
create policy creative_library_cell_values_update on public.creative_library_cell_values
  for update to authenticated using (workspace_id in (select private.user_workspace_ids()))
  with check (workspace_id in (select private.user_workspace_ids()));
create policy creative_library_cell_values_delete on public.creative_library_cell_values
  for delete to authenticated using (workspace_id in (select private.user_workspace_ids()));

create policy creative_tag_groups_select on public.creative_tag_groups
  for select to authenticated using (workspace_id in (select private.user_workspace_ids()));
create policy creative_tag_groups_insert on public.creative_tag_groups
  for insert to authenticated with check (workspace_id in (select private.user_workspace_ids()));
create policy creative_tag_groups_update on public.creative_tag_groups
  for update to authenticated using (workspace_id in (select private.user_workspace_ids()))
  with check (workspace_id in (select private.user_workspace_ids()));
create policy creative_tag_groups_delete on public.creative_tag_groups
  for delete to authenticated using (workspace_id in (select private.user_workspace_ids()));

create policy creative_tag_options_select on public.creative_tag_options
  for select to authenticated using (workspace_id in (select private.user_workspace_ids()));
create policy creative_tag_options_insert on public.creative_tag_options
  for insert to authenticated with check (workspace_id in (select private.user_workspace_ids()));
create policy creative_tag_options_update on public.creative_tag_options
  for update to authenticated using (workspace_id in (select private.user_workspace_ids()))
  with check (workspace_id in (select private.user_workspace_ids()));
create policy creative_tag_options_delete on public.creative_tag_options
  for delete to authenticated using (workspace_id in (select private.user_workspace_ids()));

create policy creative_ad_tags_select on public.creative_ad_tags
  for select to authenticated using (workspace_id in (select private.user_workspace_ids()));
create policy creative_ad_tags_insert on public.creative_ad_tags
  for insert to authenticated with check (workspace_id in (select private.user_workspace_ids()));
create policy creative_ad_tags_delete on public.creative_ad_tags
  for delete to authenticated using (workspace_id in (select private.user_workspace_ids()));

-- -----------------------------------------------------------------------------
-- Write RPCs (SECURITY INVOKER)
-- -----------------------------------------------------------------------------

-- Is this ad in this workspace, and is the caller a member of it? Editors
-- can't read public.ads, so the RPCs below ask here. False covers both.
create function private.is_library_ad(p_workspace_id bigint, p_ad_id bigint)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.has_workspace_role(p_workspace_id, '{owner,admin,editor}')
     and exists (select 1 from public.ads a where a.id = p_ad_id and a.workspace_id = p_workspace_id);
$$;

-- Set one cell, or clear it (SQL or JSON null). Clearing an empty cell is fine.
create function public.set_creative_library_cell(
  p_workspace_id bigint,
  p_ad_id        bigint,
  p_column_id    bigint,
  p_value        jsonb default null
)
returns void
language plpgsql
set search_path = ''
as $$
begin
  if not private.is_library_ad(p_workspace_id, p_ad_id) then
    raise exception 'ad not found' using errcode = 'P0002', hint = 'ad_not_found';
  end if;
  if not exists (
    select 1 from public.creative_library_columns c
    where c.id = p_column_id and c.workspace_id = p_workspace_id
  ) then
    raise exception 'column not found' using errcode = 'P0002', hint = 'column_not_found';
  end if;

  if p_value is null or p_value = 'null'::jsonb then
    delete from public.creative_library_cell_values v
    where v.workspace_id = p_workspace_id and v.ad_id = p_ad_id and v.column_id = p_column_id;
  else
    insert into public.creative_library_cell_values (workspace_id, ad_id, column_id, value)
    values (p_workspace_id, p_ad_id, p_column_id, p_value)
    on conflict (ad_id, column_id) do update set value = excluded.value;
  end if;
end;
$$;

-- The two tag writers below return the ad's resulting option ids. They take
-- the same per-ad lock, so concurrent writes never leave a mix of two sets.

-- Replace the ad's tags with exactly these options.
create function public.set_creative_ad_tags(
  p_workspace_id   bigint,
  p_ad_id          bigint,
  p_tag_option_ids bigint[]
)
returns bigint[]
language plpgsql
set search_path = ''
as $$
declare
  v_ids bigint[] := array(select distinct x from unnest(p_tag_option_ids) x where x is not null order by x);
begin
  if not private.is_library_ad(p_workspace_id, p_ad_id) then
    raise exception 'ad not found' using errcode = 'P0002', hint = 'ad_not_found';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('creative_ad_tags:' || p_ad_id, 0));
  if (select count(*) from public.creative_tag_options o
      where o.workspace_id = p_workspace_id and o.id = any (v_ids)) <> cardinality(v_ids) then
    raise exception 'tag option not found' using errcode = 'P0002', hint = 'tag_option_not_found';
  end if;

  delete from public.creative_ad_tags t
  where t.workspace_id = p_workspace_id and t.ad_id = p_ad_id and not (t.tag_option_id = any (v_ids));
  insert into public.creative_ad_tags (workspace_id, ad_id, tag_option_id)
  select p_workspace_id, p_ad_id, x from unnest(v_ids) x
  on conflict (ad_id, tag_option_id) do nothing;
  return v_ids;
end;
$$;

-- Add or remove one tag; repeating either is fine.
create function public.set_creative_ad_tag(
  p_workspace_id  bigint,
  p_ad_id         bigint,
  p_tag_option_id bigint,
  p_applied       boolean
)
returns bigint[]
language plpgsql
set search_path = ''
as $$
begin
  if not private.is_library_ad(p_workspace_id, p_ad_id) then
    raise exception 'ad not found' using errcode = 'P0002', hint = 'ad_not_found';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('creative_ad_tags:' || p_ad_id, 0));
  if not exists (select 1 from public.creative_tag_options o
                 where o.workspace_id = p_workspace_id and o.id = p_tag_option_id) then
    raise exception 'tag option not found' using errcode = 'P0002', hint = 'tag_option_not_found';
  end if;

  if p_applied then
    insert into public.creative_ad_tags (workspace_id, ad_id, tag_option_id)
    values (p_workspace_id, p_ad_id, p_tag_option_id)
    on conflict (ad_id, tag_option_id) do nothing;
  else
    delete from public.creative_ad_tags t
    where t.workspace_id = p_workspace_id and t.ad_id = p_ad_id and t.tag_option_id = p_tag_option_id;
  end if;
  return array(select t.tag_option_id from public.creative_ad_tags t
               where t.workspace_id = p_workspace_id and t.ad_id = p_ad_id order by t.tag_option_id);
end;
$$;

-- Starter tags: Style (Offer, UGC) and Hook Type (Podcast, Testimonial).
-- Adds only what is missing (names compared in any case); safe to repeat.
create function public.create_creative_tag_starter(p_workspace_id bigint)
returns void
language plpgsql
set search_path = ''
as $$
begin
  if not private.has_workspace_role(p_workspace_id, '{owner,admin,editor}') then
    raise exception 'workspace not found' using errcode = 'P0002', hint = 'workspace_not_found';
  end if;
  -- One row at a time, so each gets the next position.
  insert into public.creative_tag_groups (workspace_id, name) values (p_workspace_id, 'Style')
  on conflict (workspace_id, lower(name)) do nothing;
  insert into public.creative_tag_groups (workspace_id, name) values (p_workspace_id, 'Hook Type')
  on conflict (workspace_id, lower(name)) do nothing;

  insert into public.creative_tag_options (workspace_id, group_id, name, color)
  select p_workspace_id, g.id, s.name, s.color
  from (values ('style', 'Offer', '#F59E0B', 1), ('style', 'UGC', '#10B981', 2),
               ('hook type', 'Podcast', '#6366F1', 3), ('hook type', 'Testimonial', '#EC4899', 4))
       as s(group_name, name, color, ord)
  join public.creative_tag_groups g on g.workspace_id = p_workspace_id and lower(g.name) = s.group_name
  order by s.ord
  on conflict (group_id, lower(name)) do nothing;
end;
$$;

-- -----------------------------------------------------------------------------
-- The library rows. Every ad of the workspace, most impressions first (never
-- by spend), with its custom cells and tags.
--   p_search          part of the ad or editor name; for Owner/Admin also the
--                     campaign, ad set and product name
--   p_tag_option_ids  options of one group match any, different groups match
--                     all; an unknown option matches nothing
--   p_editor_id       ads currently attributed to this editor
-- total counts every match, before p_limit / p_offset.
-- -----------------------------------------------------------------------------
create function public.get_creative_library_items(
  p_workspace_id   bigint,
  p_date_from      date,
  p_date_to        date,
  p_search         text default null,
  p_tag_option_ids bigint[] default null,
  p_editor_id      bigint default null,
  p_limit          integer default 500,
  p_offset         integer default 0
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user       uuid := (select auth.uid());
  v_role       public.workspace_role;
  v_is_manager boolean;
  v_search     text := nullif(lower(btrim(p_search)), '');
  v_total      bigint;
  v_items      jsonb;
begin
  if v_user is null then
    raise exception 'must be signed in' using errcode = '42501';
  end if;
  select m.role into v_role
  from public.workspace_members m
  where m.workspace_id = p_workspace_id and m.user_id = v_user;
  if v_role is null then
    raise exception 'workspace not found' using errcode = 'P0002', hint = 'workspace_not_found';
  end if;
  v_is_manager := v_role in ('owner', 'admin');
  perform private.analytics_check_period(p_date_from, p_date_to);
  if p_limit is null or p_limit not between 1 and 1000 or p_offset is null or p_offset < 0 then
    raise exception 'invalid page' using errcode = '22023', hint = 'invalid_page';
  end if;

  with ed as materialized (
    -- One row per (ad, editor): several roles never repeat an editor.
    select r.ad_id, r.editor_id, e.display_name, e.avatar_url, array_agg(r.role order by r.role) as roles
    from private.resolved_ad_assignments() r
    join public.editors e on e.id = r.editor_id and e.workspace_id = p_workspace_id
    where r.workspace_id = p_workspace_id
    group by r.ad_id, r.editor_id, e.display_name, e.avatar_url
  ),
  pr as materialized (
    select r.ad_id, string_agg(distinct p.name, ', ' order by p.name) as product_name
    from private.resolved_ad_assignments() r
    join public.products p on p.id = r.product_id and p.workspace_id = p_workspace_id
    where r.workspace_id = p_workspace_id and v_is_manager
    group by r.ad_id
  ),
  wanted as (
    -- Unknown options fall into group 0, which no ad can match.
    select coalesce(o.group_id, 0) as group_id, array_agg(x.id) as option_ids
    from unnest(p_tag_option_ids) as x(id)
    left join public.creative_tag_options o on o.id = x.id and o.workspace_id = p_workspace_id
    group by coalesce(o.group_id, 0)
  ),
  matched as materialized (
    select a.id, a.name, coalesce(a.effective_status, a.status) as status, a.thumbnail_url, a.video_id,
           a.creative_unit_key, c.name as campaign_name, s.name as ad_set_name, pr.product_name,
           nullif(btrim(mc.currency), '') as currency
    from public.ads a
    join public.campaigns c on c.id = a.campaign_id
    join public.ad_sets s on s.id = a.ad_set_id
    join public.meta_connections mc on mc.id = c.connection_id
    left join pr on pr.ad_id = a.id
    where a.workspace_id = p_workspace_id
      and (p_editor_id is null
           or exists (select 1 from ed where ed.ad_id = a.id and ed.editor_id = p_editor_id))
      and (v_search is null
           or strpos(lower(a.name), v_search) > 0
           or exists (select 1 from ed where ed.ad_id = a.id and strpos(lower(ed.display_name), v_search) > 0)
           or (v_is_manager and (strpos(lower(c.name), v_search) > 0
                                 or strpos(lower(s.name), v_search) > 0
                                 or strpos(lower(pr.product_name), v_search) > 0)))
      and not exists (
        select 1 from wanted w
        where not exists (
          select 1 from public.creative_ad_tags t
          where t.ad_id = a.id and t.tag_option_id = any (w.option_ids)))
  ),
  sums as materialized (
    select x.*
    from private.analytics_ad_sums(p_workspace_id, p_date_from, p_date_to, array(select m.id from matched m)) x
  ),
  page as (
    select m.*,
           coalesce(x.impressions, 0) as impressions, x.video_3s_views, x.thruplays, x.link_clicks,
           coalesce(x.spend, 0) as spend, x.purchases, coalesce(x.purchase_value, 0) as purchase_value,
           row_number() over (order by coalesce(x.impressions, 0) desc, m.id desc) as ord
    from matched m
    left join sums x on x.ad_id = m.id
    order by ord
    limit p_limit offset p_offset
  )
  select (select count(*) from matched),
         coalesce(jsonb_agg(
           jsonb_build_object(
             'ad_id', p.id,
             'name', p.name,
             'status', p.status,
             'thumbnail_url', p.thumbnail_url,
             'video_id', p.video_id,
             'creative_unit_key', p.creative_unit_key,
             'editors', coalesce((
               select jsonb_agg(jsonb_build_object(
                        'editor_id', ed.editor_id, 'display_name', ed.display_name,
                        'avatar_url', ed.avatar_url, 'roles', to_jsonb(ed.roles))
                      order by ed.display_name, ed.editor_id)
               from ed where ed.ad_id = p.id), '[]'::jsonb),
             'impressions', p.impressions,
             'thumbstop_rate', round(private.safe_ratio(p.video_3s_views, p.impressions, 100), 4),
             'hold_rate', round(private.safe_ratio(p.thruplays, p.video_3s_views, 100), 4),
             'ctr', round(private.safe_ratio(p.link_clicks, p.impressions, 100), 4),
             'tag_option_ids', coalesce((
               select jsonb_agg(t.tag_option_id order by t.tag_option_id)
               from public.creative_ad_tags t where t.ad_id = p.id), '[]'::jsonb),
             'cells', coalesce((
               select jsonb_object_agg(v.column_id::text, v.value)
               from public.creative_library_cell_values v where v.ad_id = p.id), '{}'::jsonb))
           || case when v_is_manager then
             jsonb_build_object(
               'campaign_name', p.campaign_name,
               'ad_set_name', p.ad_set_name,
               'product_name', p.product_name,
               'spend', p.spend,
               'revenue', p.purchase_value,
               'roas', round(private.safe_ratio(p.purchase_value, p.spend), 4),
               'cpa', round(private.safe_ratio(p.spend, p.purchases), 4),
               'currency', p.currency)
             else '{}'::jsonb end
           order by p.ord), '[]'::jsonb)
    into v_total, v_items
  from page p;

  return jsonb_build_object(
    'role', v_role,
    'date_from', p_date_from,
    'date_to', p_date_to,
    'total', v_total,
    'items', v_items);
end;
$$;

-- -----------------------------------------------------------------------------
-- Function privileges
-- -----------------------------------------------------------------------------
revoke all on function private.is_library_name(text) from public, anon, authenticated;
revoke all on function private.is_library_options(text, jsonb) from public, anon, authenticated;
revoke all on function private.is_library_value(text, jsonb, jsonb) from public, anon, authenticated;
revoke all on function private.creative_library_default_position() from public, anon, authenticated;
revoke all on function private.creative_library_columns_guard_type() from public, anon, authenticated;
revoke all on function private.creative_library_cells_guard_value() from public, anon, authenticated;
revoke all on function private.creative_library_columns_prune_cells() from public, anon, authenticated;
revoke all on function private.is_library_ad(bigint, bigint) from public, anon, authenticated;
-- CHECK constraints and the invoker RPCs run these as the writer.
grant execute on function private.is_library_name(text) to authenticated, service_role;
grant execute on function private.is_library_options(text, jsonb) to authenticated, service_role;
grant execute on function private.is_library_ad(bigint, bigint) to authenticated;

revoke all on function public.set_creative_library_cell(bigint, bigint, bigint, jsonb) from public, anon, authenticated;
revoke all on function public.set_creative_ad_tags(bigint, bigint, bigint[]) from public, anon, authenticated;
revoke all on function public.set_creative_ad_tag(bigint, bigint, bigint, boolean) from public, anon, authenticated;
revoke all on function public.create_creative_tag_starter(bigint) from public, anon, authenticated;
revoke all on function public.get_creative_library_items(bigint, date, date, text, bigint[], bigint, integer, integer)
  from public, anon, authenticated;
grant execute on function public.set_creative_library_cell(bigint, bigint, bigint, jsonb) to authenticated;
grant execute on function public.set_creative_ad_tags(bigint, bigint, bigint[]) to authenticated;
grant execute on function public.set_creative_ad_tag(bigint, bigint, bigint, boolean) to authenticated;
grant execute on function public.create_creative_tag_starter(bigint) to authenticated;
grant execute on function public.get_creative_library_items(bigint, date, date, text, bigint[], bigint, integer, integer)
  to authenticated;
