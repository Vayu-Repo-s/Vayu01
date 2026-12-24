-- =============================================================================
-- Migration 22: Creative Library - unique column names, starter tag colors
--
-- * Column names are unique in a workspace in any case, like tag group and
--   option names. The API answers the unique violation with 409.
-- * create_creative_tag_starter: same behaviour, with colors taken from the
--   app's swatches (COLOR_SWATCHES), so the editor shows the current one.
--   Tags that already exist keep their color.
-- =============================================================================

create unique index creative_library_columns_unique_name
  on public.creative_library_columns (workspace_id, lower(name));

create or replace function public.create_creative_tag_starter(p_workspace_id bigint)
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
  from (values ('style', 'Offer', '#d97706', 1), ('style', 'UGC', '#15803d', 2),
               ('hook type', 'Podcast', '#1d4ed8', 3), ('hook type', 'Testimonial', '#be185d', 4))
       as s(group_name, name, color, ord)
  join public.creative_tag_groups g on g.workspace_id = p_workspace_id and lower(g.name) = s.group_name
  order by s.ord
  on conflict (group_id, lower(name)) do nothing;
end;
$$;
