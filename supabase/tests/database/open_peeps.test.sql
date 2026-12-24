begin;
create extension if not exists pgtap with schema extensions;
select plan(9);
insert into public.workspaces (id, name) overriding system value values (945001, 'Peep test');
insert into auth.users (id, email) values ('00000000-0000-4000-8000-000000945001', 'peep@example.test');
insert into public.workspace_members (workspace_id,user_id,role)
values (945001,'00000000-0000-4000-8000-000000945001','editor');
insert into public.editors (workspace_id, display_name)
select 945001, 'Same name' from generate_series(1,40);
select is((select count(distinct split_part(split_part(avatar_url,'/',4),'.',1)::int % 40)
  from public.editors where workspace_id=945001),40::bigint,'first 40 have different silhouettes');
insert into public.editors (workspace_id, display_name)
select 945001, 'Same name' from generate_series(1,450);
select is((select count(distinct avatar_url) from public.editors where workspace_id=945001),
  490::bigint,'all portraits distinct beyond the first 480 pairs');
insert into public.editors (workspace_id,display_name,user_id,avatar_url)
values (945001,'Me','00000000-0000-4000-8000-000000945001','https://example.test/photo.jpg');
update public.editors set display_name='Renamed' where workspace_id=945001 and user_id is not null;
select is((select avatar_url from public.editors where workspace_id=945001 and user_id is not null),
  'https://example.test/photo.jpg','photo survives rename');
select throws_ok($$update public.editors set avatar_url='/peeps/v1/1.svg' where workspace_id=945001 and user_id is not null$$,
  '23514',null,'cannot choose a reserved path');
select throws_ok($$select public.regenerate_my_avatar(945001)$$,'42501',null,'no caller');
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-000000945001';
select throws_ok($$select public.regenerate_my_avatar(945002)$$,'42501',null,'no membership');
select matches(public.regenerate_my_avatar(945001), '^/peeps/v1/[0-9]+[.]svg$', 'editor can replace their own photo');
create temporary table before_change as select avatar_url from public.editors where workspace_id=945001 and user_id=auth.uid();
select isnt(public.regenerate_my_avatar(945001), (select avatar_url from before_change), 'regeneration changes portrait');
reset role;
update public.editors set is_active=false where workspace_id=945001 and user_id is not null;
select throws_ok($$select public.regenerate_my_avatar(945001)$$,'42501',null,'archived profile cannot regenerate');
select * from finish();
rollback;
