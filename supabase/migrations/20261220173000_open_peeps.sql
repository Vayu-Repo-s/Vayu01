-- The generated URL encodes a portrait, never a user identifier. Only the
-- allocator assigns it. Uploaded and external avatars keep their existing rules.
alter table public.editors drop constraint editors_avatar_url_valid,
  add constraint editors_avatar_url_valid check (
    avatar_url is null
    or private.is_external_avatar_url(avatar_url)
    or private.is_editor_avatar_path(avatar_url, workspace_id)
    or case when avatar_url ~ '^/peeps/v1/(0|[1-9][0-9]{0,4})[.]svg$'
      then split_part(split_part(avatar_url, '/', 4), '.', 1)::int < 11520
      else false end
  );

create unique index editors_unique_peep on public.editors(workspace_id, avatar_url)
  where avatar_url like '/peeps/v1/%';

create function private.assign_editor_peep() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  start_at int;
  used int[];
  used_heads int[];
  used_pairs int[];
  first_face int;
  candidate int;
begin
  if new.avatar_url is not null then
    if new.avatar_url like '/peeps/%' and
       (tg_op = 'INSERT' or new.avatar_url is distinct from old.avatar_url) then
      raise exception 'Generated avatars are assigned automatically' using errcode = '23514';
    end if;
    return new;
  end if;

  -- Serialize assignments per workspace. Include archived editors and the
  -- previous portrait so restoring or regenerating cannot produce duplicates.
  perform pg_advisory_xact_lock(hashtextextended('peeps:' || new.workspace_id, 0));
  select coalesce(array_agg(split_part(split_part(e.avatar_url, '/', 4), '.', 1)::int), '{}')
    into used from public.editors e
    where e.workspace_id = new.workspace_id and e.avatar_url like '/peeps/v1/%';

  -- v1 has 40 heads, 12 faces, 6 eyewear choices and 4 facial hair choices.
  -- Vary the starting head on regeneration. Prefer an unused silhouette, then
  -- an unused head/expression pair, before varying eyewear and facial hair.
  start_at := (new.id % 40 + floor(random() * 40)::int) % 40;
  first_face := floor(random() * 12)::int;
  select array_agg(distinct id % 40), array_agg(distinct id % 480)
    into used_heads, used_pairs from unnest(used) as portraits(id);
  -- Short-circuit the common case instead of sorting all 11,520 portraits.
  if coalesce(cardinality(used_heads), 0) < 40 then
    select (start_at + i) % 40 + first_face * 40 into candidate
      from generate_series(0, 39) as slots(i)
      where not ((start_at + i) % 40 = any(coalesce(used_heads, '{}')))
      order by i limit 1;
  elsif cardinality(used_pairs) < 480 then
    select (start_at + first_face * 40 + i) % 480 into candidate
      from generate_series(0, 479) as slots(i)
      where not ((start_at + first_face * 40 + i) % 480 = any(used_pairs))
      order by i limit 1;
  else
    select n into candidate from generate_series(0, 11519) as slots(n)
      where not exists (select 1 from unnest(used) as portraits(id) where id = n)
      order by random() limit 1;
  end if;

  if candidate is null then raise exception 'No unused portrait available'; end if;
  new.avatar_url := '/peeps/v1/' || candidate || '.svg';
  return new;
end;
$$;
revoke all on function private.assign_editor_peep() from public, anon, authenticated;
create trigger assign_editor_peep before insert or update of avatar_url on public.editors
  for each row execute function private.assign_editor_peep();

update public.editors set avatar_url = null where avatar_url is null;
comment on column public.editors.avatar_url is
  'External HTTPS photo, private workspace upload or generated Open Peeps path. Write NULL to generate a new portrait.';

create function public.regenerate_my_avatar(p_workspace_id bigint) returns text
language plpgsql security definer set search_path = '' as $$
declare
  result text;
begin
  update public.editors e set avatar_url = null
    where e.workspace_id = p_workspace_id and e.user_id = (select auth.uid()) and e.is_active
      and exists (select 1 from public.workspace_members m
        where m.workspace_id = e.workspace_id and m.user_id = e.user_id)
    returning e.avatar_url into result;
  if result is null then raise exception 'No active editor profile' using errcode = '42501'; end if;
  return result;
end;
$$;
revoke all on function public.regenerate_my_avatar(bigint) from public, anon;
grant execute on function public.regenerate_my_avatar(bigint) to authenticated;
