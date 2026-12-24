-- pgTAP: migration 20261218160401_product_roas_order_and_link_eligibility.
--   - products_roas_order CHECK and the effective-ROAS guards on products
--     and workspace_settings;
--   - the editor_ad_links BEFORE INSERT guard (no archived editor/product);
--   - every guard skips its privileged lookups for callers who can't manage
--     the workspace, so RLS answers 42501 and nothing leaks.
-- Run locally with `npx supabase test db` (needs Docker; not run yet).
-- One session can't interleave two transactions, so the row locks
-- themselves are not exercised here; these tests pin the rules they enforce.
begin;
create extension if not exists pgtap with schema extensions;
select plan(29);

-- The HINT of the error a statement raises (null when it succeeds). Run as postgres only.
create function pg_temp.error_hint(statement text)
returns text language plpgsql as $$
declare
  hint text;
begin
  execute statement;
  return null;
exception when others then
  get stacked diagnostics hint = pg_exception_hint;
  return hint;
end;
$$;

-- Workspaces get default settings from a trigger: breakeven 1.5, target 2.5.
insert into public.workspaces (id, name) overriding system value values (910001, 'W1'), (910002, 'W2');
insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-000000910001', 'owner1@example.test'),
  ('00000000-0000-4000-8000-000000910002', 'editor1@example.test'),
  ('00000000-0000-4000-8000-000000910003', 'owner2@example.test');
insert into public.workspace_members (workspace_id, user_id, role) values
  (910001, '00000000-0000-4000-8000-000000910001', 'owner'),
  (910001, '00000000-0000-4000-8000-000000910002', 'editor'),
  (910002, '00000000-0000-4000-8000-000000910003', 'owner');
insert into public.meta_connections (id, workspace_id, ad_account_id) overriding system value
  values (910001, 910001, 'act_910001');
insert into public.campaigns (id, workspace_id, connection_id, meta_campaign_id, name) overriding system value
  values (910001, 910001, 910001, '910001', 'Campaign');
insert into public.ad_sets (id, workspace_id, campaign_id, meta_adset_id, name) overriding system value
  values (910011, 910001, 910001, '910011', 'Set');
insert into public.editors (id, workspace_id, display_name, is_active) overriding system value
  values (910201, 910001, 'Active', true), (910202, 910001, 'Archived', false);
insert into public.products (id, workspace_id, name, is_active) overriding system value
  values (910301, 910001, 'Active product', true), (910302, 910001, 'Archived product', false);

-- ---------------------------------------------------------------------------
-- 1. Product ROAS (as postgres: the guards always check)
-- ---------------------------------------------------------------------------
select has_check('public', 'products', 'products has a check constraint');
select throws_ok(
  $$insert into public.products (workspace_id, name, breakeven_roas, target_roas) values (910001, 'Inverted', 3, 2)$$,
  '23514', null, 'both overrides: target below breakeven is refused');
select lives_ok(
  $$insert into public.products (workspace_id, name, breakeven_roas, target_roas) values (910001, 'Pair', 2, 3)$$,
  'both overrides in order are allowed');
select lives_ok(
  $$insert into public.products (workspace_id, name, breakeven_roas) values (910001, 'Breakeven only', 2)$$,
  'breakeven-only override at or below the workspace target (2.5) is allowed');
select is(
  pg_temp.error_hint($$insert into public.products (workspace_id, name, breakeven_roas) values (910001, 'High breakeven', 3)$$),
  'product_effective_roas_order', 'breakeven-only override above the workspace target is refused');
select is(
  pg_temp.error_hint($$insert into public.products (workspace_id, name, target_roas) values (910001, 'Low target', 1.2)$$),
  'product_effective_roas_order', 'target-only override below the workspace breakeven (1.5) is refused');
select throws_ok(
  $$update public.products set target_roas = 1 where workspace_id = 910001 and name = 'Pair'$$,
  '23514', null, 'an update of one side cannot invert a stored pair');

-- Two one-sided PATCHes that each look fine alone: clear target, then raise breakeven.
select lives_ok(
  $$update public.products set target_roas = null where workspace_id = 910001 and name = 'Pair'$$,
  'clearing target_roas falls back to the workspace target (2.5 >= 2)');
select is(
  pg_temp.error_hint($$update public.products set breakeven_roas = 3 where workspace_id = 910001 and name = 'Pair'$$),
  'product_effective_roas_order', 'then raising breakeven above the workspace target is refused');
select lives_ok(
  $$update public.products set name = 'Pair renamed', is_active = false where workspace_id = 910001 and name = 'Pair'$$,
  'writes that leave ROAS alone are not checked');

-- workspace_settings changes are checked against every product's effective pair.
-- ('Breakeven only' has breakeven 2 and no target.)
select is(
  pg_temp.error_hint($$update public.workspace_settings set target_roas = 1.8 where workspace_id = 910001$$),
  'workspace_settings_inverts_product_roas', 'a workspace target below a product''s breakeven override is refused');
select is(
  (select target_roas from public.workspace_settings where workspace_id = 910001), 2.5::numeric,
  'the refused settings change left the row as it was');
select lives_ok(
  $$update public.workspace_settings set breakeven_roas = 1.2, target_roas = 2.2 where workspace_id = 910001$$,
  'a settings change that keeps every product in order is allowed');
select lives_ok(
  $$update public.workspace_settings set min_spend_qualified = 150 where workspace_id = 910001$$,
  'settings writes that leave ROAS alone are not checked');

-- ---------------------------------------------------------------------------
-- 2. Link eligibility (as postgres)
-- ---------------------------------------------------------------------------
select has_trigger('public', 'editor_ad_links', 'editor_ad_links_guard_insert', 'insert guard trigger exists');
select throws_ok(
  $$insert into public.editor_ad_links (workspace_id, editor_id, product_id, role, scope, ad_set_id)
    values (910001, 910202, 910301, 'hook', 'ad_set', 910011)$$,
  '23514', 'editor 910202 is archived and cannot be linked', 'an archived editor cannot be linked');
select is(
  pg_temp.error_hint($$insert into public.editor_ad_links (workspace_id, editor_id, product_id, role, scope, ad_set_id)
    values (910001, 910202, 910301, 'hook', 'ad_set', 910011)$$),
  'editor_archived', 'the archived-editor error carries the editor_archived hint');
select throws_ok(
  $$insert into public.editor_ad_links (workspace_id, editor_id, product_id, role, scope, ad_set_id)
    values (910001, 910201, 910302, 'hook', 'ad_set', 910011)$$,
  '23514', 'product 910302 is archived and cannot be linked', 'an archived product cannot be linked');
select is(
  pg_temp.error_hint($$insert into public.editor_ad_links (workspace_id, editor_id, product_id, role, scope, ad_set_id)
    values (910001, 910201, 910302, 'hook', 'ad_set', 910011)$$),
  'product_archived', 'the archived-product error carries the product_archived hint');
select lives_ok(
  $$insert into public.editor_ad_links (id, workspace_id, editor_id, product_id, role, scope, ad_set_id) overriding system value
    values (910401, 910001, 910201, 910301, 'hook', 'ad_set', 910011)$$,
  'an active editor and product can be linked');

-- ---------------------------------------------------------------------------
-- 3. Callers who can't manage the workspace get RLS's 42501, never a guard error
-- ---------------------------------------------------------------------------
-- Editor of W1.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000910002","role":"authenticated"}', true);
set local role authenticated;
select throws_ok(
  $$insert into public.editor_ad_links (workspace_id, editor_id, product_id, role, scope, ad_set_id)
    values (910001, 910202, 910301, 'cta', 'ad_set', 910011)$$,
  '42501', null, 'an editor probing an archived editor gets 42501, not editor_archived');
select throws_ok(
  $$insert into public.editor_ad_links (workspace_id, editor_id, product_id, role, scope, ad_set_id)
    values (910001, 910201, 910302, 'cta', 'ad_set', 910011)$$,
  '42501', null, 'an editor probing an archived product gets 42501, not product_archived');
select throws_ok(
  $$insert into public.products (workspace_id, name, breakeven_roas) values (910001, 'Probe', 9)$$,
  '42501', null, 'an editor creating a product gets 42501, not the ROAS guard');
reset role;

-- Owner of W2 reaching into W1.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000910003","role":"authenticated"}', true);
set local role authenticated;
select throws_ok(
  $$insert into public.editor_ad_links (workspace_id, editor_id, product_id, role, scope, ad_set_id)
    values (910001, 910202, 910301, 'cta', 'ad_set', 910011)$$,
  '42501', null, 'another workspace''s owner probing an archived editor gets 42501');
select throws_ok(
  $$insert into public.products (workspace_id, name, target_roas) values (910001, 'Probe', 0.5)$$,
  '42501', null, 'another workspace''s owner probing W1''s ROAS defaults gets 42501');
reset role;

-- Owner of W1: authorised, so the guards still run.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000910001","role":"authenticated"}', true);
set local role authenticated;
select throws_ok(
  $$insert into public.editor_ad_links (workspace_id, editor_id, product_id, role, scope, ad_set_id)
    values (910001, 910202, 910301, 'cta', 'ad_set', 910011)$$,
  '23514', 'editor 910202 is archived and cannot be linked', 'the workspace owner gets the archived-editor error');
select throws_ok(
  $$insert into public.products (workspace_id, name, breakeven_roas) values (910001, 'Owner probe', 9)$$,
  '23514', null, 'the workspace owner gets the effective-ROAS error');
reset role;
select set_config('request.jwt.claims', '', true);

-- ---------------------------------------------------------------------------
-- 4. Side effects
-- ---------------------------------------------------------------------------
update public.editors set is_active = false where id = 910201;
select is(
  (select unlinked_at from public.editor_ad_links where id = 910401), null,
  'archiving an editor does not unlink their existing links');
select is(
  (select count(*)::int from public.editor_ad_link_events where workspace_id = 910001), 1,
  'refused inserts left no link and no audit event');

select * from finish();
rollback;
