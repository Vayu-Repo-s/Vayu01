-- Creative Library: the "Filter by editor" list for every member.
-- RLS lets an editor read only their own editors row, so this returns the
-- three safe fields of the workspace's active editors and nothing else.
-- Expand-only: no table, policy or existing function changes.

create function public.get_creative_library_editors(p_workspace_id bigint)
returns table (editor_id bigint, display_name text, avatar_url text)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if (select auth.uid()) is null then
    raise exception 'must be signed in' using errcode = '42501';
  end if;
  if not exists (
    select 1 from public.workspace_members m
    where m.workspace_id = p_workspace_id and m.user_id = (select auth.uid())
  ) then
    raise exception 'workspace not found' using errcode = 'P0002', hint = 'workspace_not_found';
  end if;

  return query
    select e.id, e.display_name, e.avatar_url
    from public.editors e
    where e.workspace_id = p_workspace_id and e.is_active
    order by lower(e.display_name), e.id;
end;
$$;

comment on function public.get_creative_library_editors(bigint) is
  'editor_id, display_name, avatar_url of the workspace''s active editors for any member, by name. Never notes or a financial field.';

revoke all on function public.get_creative_library_editors(bigint) from public, anon, authenticated, service_role;
grant execute on function public.get_creative_library_editors(bigint) to authenticated;
