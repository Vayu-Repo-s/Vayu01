-- Editor avatar storage.
--
-- Avatars are uploaded through POST /api/workspaces/:workspaceId/avatars and
-- read back through GET /api/workspaces/:workspaceId/avatars/:fileName, which
-- checks workspace membership and serves the bytes with nosniff and a
-- sandboxing CSP. The bucket is private and has NO storage.objects policies:
-- only the service role (used by those routes after an authorisation check)
-- can read or write it, so no client can list or fetch another workspace's
-- objects directly. Objects live at <workspace_id>/<uuid>.<png|jpg|webp>.
--
-- editors.avatar_url now takes either an https:// link (as before) or the
-- app path of an avatar in the editor's OWN workspace:
--   /api/workspaces/<workspace_id>/avatars/<uuid>.<png|jpg|webp>
-- A relative path works the same on local http and hosted https. A path that
-- names another workspace is refused, so an editor row can never point at
-- another tenant's avatar. Workspace ids are bigints, so the path segment is
-- the decimal id. The analytics RPCs keep returning avatar_url as stored.
--
-- App avatars must use that canonical relative path. An https:// link is
-- refused when its path, as a browser would route it, reaches the app's
-- avatar route. The path (before ? or #) has its ASCII %XX escapes decoded
-- once (%00 kept) and backslashes turned into slashes; then empty and "."
-- segments are dropped and ".." removes the segment before it. The result
-- must not be an avatar the app serves:
--   /api/workspaces/<digits>/avatars/<uuid>.<png|jpg|webp>   (case-insensitive)
-- The avatar routes accept only a plain decimal workspace id (never "0x0c" or
-- "1e1"), so digits cover every workspace segment they answer. Other paths,
-- such as /api/images/workspaces/logo.png or
-- /assets/api/workspaces/current/avatars/logo.png, and the query and
-- fragment pass, so ordinary CDN links still save. An absolute URL therefore
-- can't smuggle in another workspace's avatar past the same-workspace rule.
--
-- The CHECK only checks the shape; it does not require the object to exist
-- (the read route answers 404 for a missing file).

-- -----------------------------------------------------------------------------
-- Bucket
-- -----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('editor-avatars', 'editor-avatars', false, 2097152, array['image/png', 'image/jpeg', 'image/webp'])
on conflict (id) do nothing;

-- -----------------------------------------------------------------------------
-- Avatar path check
-- -----------------------------------------------------------------------------
create function private.is_editor_avatar_path(p_path text, p_workspace_id bigint)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_path is not null
     and p_workspace_id is not null
     -- The workspace id is digits only, so it is safe inside the pattern.
     and p_path ~ ('^/api/workspaces/' || p_workspace_id::text
                   || '/avatars/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp)$');
$$;

revoke all on function private.is_editor_avatar_path(text, bigint) from public, anon, authenticated;
-- Table writes as authenticated evaluate the CHECK, as with is_https_url.
grant execute on function private.is_editor_avatar_path(text, bigint) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- External avatar link check
-- -----------------------------------------------------------------------------
create function private.is_external_avatar_url(p_url text)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_path     text;
  v_segment  text;
  v_segments text[] := '{}';
begin
  if not coalesce(private.is_https_url(p_url), false) then
    return false;
  end if;

  -- Same steps as normalizedUrlPath in src/lib/validation/avatar.ts.
  -- The path is cut into %XX escapes, runs without %, and lone % signs, so
  -- each escape is decoded exactly once, left to right.
  select string_agg(
           case
             when t.part[1] ~ '^%[0-7][0-9a-fA-F]$' and t.part[1] <> '%00'
               then chr(('x' || substr(t.part[1], 2, 2))::bit(8)::int)
             else t.part[1]
           end,
           '' order by t.n)
    into v_path
    from regexp_matches(
           substring(p_url from '(?i)^https://[^/?#]*([^?#]*)'),
           '%[0-7][0-9a-fA-F]|[^%]+|%', 'g') with ordinality as t(part, n);

  -- Resolve the segments: drop empty and "." ones, ".." removes the last kept.
  foreach v_segment in array string_to_array(replace(coalesce(v_path, ''), '\', '/'), '/') loop
    if v_segment = '..' then
      v_segments := v_segments[1:cardinality(v_segments) - 1];
    elsif v_segment not in ('', '.') then
      v_segments := v_segments || v_segment;
    end if;
  end loop;

  return ('/' || array_to_string(v_segments, '/'))
         !~* '^/api/workspaces/[0-9]+/avatars/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp)$';
end;
$$;

revoke all on function private.is_external_avatar_url(text) from public, anon, authenticated;
grant execute on function private.is_external_avatar_url(text) to authenticated, service_role;

alter table public.editors
  drop constraint editors_avatar_url_https,
  add constraint editors_avatar_url_valid
    check (
      avatar_url is null
      or private.is_external_avatar_url(avatar_url)
      or private.is_editor_avatar_path(avatar_url, workspace_id)
    );

comment on column public.editors.avatar_url is
  'Optional avatar: an external https:// link (private.is_external_avatar_url) or this workspace''s '
  '/api/workspaces/<workspace_id>/avatars/<uuid>.<png|jpg|webp> path (private.is_editor_avatar_path).';
