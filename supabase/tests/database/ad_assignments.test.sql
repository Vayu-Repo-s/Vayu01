-- pgTAP: Connect Ad link precedence, inheritance, soft unlink and audit.
-- Run locally with `npx supabase test db` (needs Docker; not run yet).
-- Runs as the postgres role, so RLS is not in play: auth.uid() is null and
-- ad_editor_assignments shows every workspace.
begin;
create extension if not exists pgtap with schema extensions;
select plan(14);

-- Fixtures: workspace 1 (campaign → 2 ad sets → ads) and workspace 2.
insert into public.workspaces (id, name) overriding system value values (900001, 'W1'), (900002, 'W2');
insert into public.meta_connections (id, workspace_id, ad_account_id) overriding system value
  values (900001, 900001, 'act_1'), (900002, 900002, 'act_2');
insert into public.campaigns (id, workspace_id, connection_id, meta_campaign_id, name) overriding system value
  values (900001, 900001, 900001, '1', 'Campaign');
insert into public.ad_sets (id, workspace_id, campaign_id, meta_adset_id, name) overriding system value
  values (900011, 900001, 900001, '11', 'Set 1'), (900012, 900001, 900001, '12', 'Set 2');
insert into public.ads (id, workspace_id, campaign_id, ad_set_id, meta_ad_id, name) overriding system value
  values (900101, 900001, 900001, 900011, '101', 'Ad 1'), (900102, 900001, 900001, 900012, '102', 'Ad 2');
insert into public.editors (id, workspace_id, display_name) overriding system value
  values (900201, 900001, 'A'), (900202, 900001, 'B'), (900203, 900001, 'C'), (900204, 900002, 'Other');
insert into public.products (id, workspace_id, name) overriding system value
  values (900301, 900001, 'Product X'), (900302, 900002, 'Other product');

create function pg_temp.resolved(p_ad bigint, p_role public.editor_role)
returns text language sql as $$
  select editor_id || '@' || source_scope from public.ad_editor_assignments where ad_id = p_ad and role = p_role
$$;

-- Campaign link: every ad below inherits it.
insert into public.editor_ad_links (id, workspace_id, editor_id, product_id, role, scope, campaign_id) overriding system value
  values (900401, 900001, 900201, 900301, 'hook', 'campaign', 900001);
select is(pg_temp.resolved(900101, 'hook'), '900201@campaign', 'ad 1 inherits the campaign link');
select is(pg_temp.resolved(900102, 'hook'), '900201@campaign', 'ad 2 inherits the campaign link');

-- Ad set link beats campaign for its ads only.
insert into public.editor_ad_links (id, workspace_id, editor_id, product_id, role, scope, ad_set_id) overriding system value
  values (900402, 900001, 900202, 900301, 'hook', 'ad_set', 900011);
select is(pg_temp.resolved(900101, 'hook'), '900202@ad_set', 'ad set link overrides campaign');
select is(pg_temp.resolved(900102, 'hook'), '900201@campaign', 'other ad set still inherits campaign');

-- Ad link beats both.
insert into public.editor_ad_links (id, workspace_id, editor_id, product_id, role, scope, ad_id) overriding system value
  values (900403, 900001, 900203, 900301, 'hook', 'ad', 900101);
select is(pg_temp.resolved(900101, 'hook'), '900203@ad', 'ad link overrides ad set and campaign');

-- A new ad under a linked ad set inherits at once.
insert into public.ads (id, workspace_id, campaign_id, ad_set_id, meta_ad_id, name) overriding system value
  values (900103, 900001, 900001, 900011, '103', 'Ad 3');
select is(pg_temp.resolved(900103, 'hook'), '900202@ad_set', 'a new ad auto-inherits its ad set link');

-- Roles resolve independently.
insert into public.editor_ad_links (id, workspace_id, editor_id, product_id, role, scope, campaign_id) overriding system value
  values (900404, 900001, 900201, 900301, 'body', 'campaign', 900001);
select is(pg_temp.resolved(900101, 'body'), '900201@campaign', 'body comes from the campaign while hook is ad-level');

-- One active link per (target, role).
select throws_ok(
  $$insert into public.editor_ad_links (workspace_id, editor_id, product_id, role, scope, ad_set_id)
    values (900001, 900203, 900301, 'hook', 'ad_set', 900011)$$,
  '23505', null, 'a second active hook link on the same ad set is refused');

-- Soft unlink: the ad falls back to the ad set link.
update public.editor_ad_links set unlinked_at = now() where id = 900403;
select is(pg_temp.resolved(900101, 'hook'), '900202@ad_set', 'unlinking the ad link falls back to the ad set');
select throws_ok(
  $$update public.editor_ad_links set unlinked_at = now() where id = 900403$$,
  '23514', null, 'an unlinked link cannot change again');
select throws_ok(
  $$update public.editor_ad_links set editor_id = 900203 where id = 900402$$,
  '23514', null, 'an active link cannot be reassigned in place');

-- Cross-workspace references are refused by the composite foreign keys.
select throws_ok(
  $$insert into public.editor_ad_links (workspace_id, editor_id, product_id, role, scope, ad_id)
    values (900001, 900204, 900301, 'cta', 'ad', 900101)$$,
  '23503', null, 'an editor from another workspace cannot be linked');

-- The audit log is written by the trigger.
select is(
  (select count(*)::int from public.editor_ad_link_events where link_id between 900401 and 900404 and action = 'linked'),
  4, 'every link wrote a linked event');
select is(
  (select count(*)::int from public.editor_ad_link_events where link_id = 900403 and action = 'unlinked'),
  1, 'the unlink wrote one unlinked event');

select * from finish();
rollback;
