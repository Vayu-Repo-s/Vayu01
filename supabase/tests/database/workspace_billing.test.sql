-- pgTAP: migration 20261223175727_workspace_billing.
--   - privileges: no client reads or writes the rows (Migration 27), server
--     RPCs are service_role only;
--   - get_workspace_billing_v2: an editor gets `access` only; no row = full access;
--   - self-serve creation: one Free workspace per user (also after the workspace is
--     deleted), account-wide coverage and its limits;
--   - webhook events: exactly once, order, status mapping, adoption rules;
--   - a new subscription needs an unused checkout nonce of that workspace.
-- Two-session races: supabase/tests/races/workspace_billing.sh.
begin;
create extension if not exists pgtap with schema extensions;
select plan(101);

-- 'SQLSTATE:HINT' of the error a statement raises, or NULL when it succeeds.
create function pg_temp.error_hint(stmt text)
returns text language plpgsql as $$
declare
  v_state text;
  v_hint  text;
begin
  execute stmt;
  return null;
exception when others then
  get stacked diagnostics v_state = returned_sqlstate, v_hint = pg_exception_hint;
  return v_state || ':' || coalesce(v_hint, '');
end;
$$;
create function pg_temp.error_code(stmt text)
returns text language sql as $$ select split_part(pg_temp.error_hint(stmt), ':', 1) $$;
-- Rows a DML statement touched, under the current role and RLS.
create function pg_temp.affected(stmt text)
returns bigint language plpgsql as $$
declare n bigint;
begin
  execute stmt;
  get diagnostics n = row_count;
  return n;
end;
$$;
create function pg_temp.sign_in(p_user text)
returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;
grant execute on function pg_temp.error_hint(text), pg_temp.error_code(text), pg_temp.affected(text), pg_temp.sign_in(text)
  to authenticated, service_role, anon;

insert into auth.users (id, email, email_confirmed_at) values
  ('00000000-0000-4000-8000-000000970001', 'owner@billing.test', now()),
  ('00000000-0000-4000-8000-000000970002', 'admin@billing.test', now()),
  ('00000000-0000-4000-8000-000000970003', 'editor@billing.test', now()),
  ('00000000-0000-4000-8000-000000970004', 'outsider@billing.test', now()),
  ('00000000-0000-4000-8000-000000970005', 'unconfirmed@billing.test', null);

create temp table made (name text primary key, id bigint);
grant select, insert on made to authenticated, service_role;

-- Start from an empty database (rolled back at the end).
delete from public.workspaces;

-- Shorthands. ev: one webhook event for product 'pdt'.
create function pg_temp.ev(p_id text, p_status text, p_ws text, p_sub text default 'sub_1',
                           p_at timestamptz default now(), p_end timestamptz default now() + interval '30 days',
                           p_cancel boolean default false, p_product text default 'pdt',
                           p_grace timestamptz default null, p_nonce text default null)
returns text language sql as $$
  select public.apply_billing_event(
    p_event_id => p_id, p_event_type => 'subscription.x', p_event_at => p_at,
    p_expected_product_id => 'pdt', p_subscription_id => p_sub, p_customer_id => 'cus_1',
    p_product_id => p_product, p_status => p_status, p_cancel_at_period_end => p_cancel,
    p_workspace_id => (select id from made where name = p_ws),
    p_next_billing_at => p_end, p_past_due_ends_at => p_grace, p_checkout_nonce => p_nonce);
$$;
-- A checkout started for a workspace, by the owner unless said otherwise.
create function pg_temp.nonce(p_ws text, p_user text default '00000000-0000-4000-8000-000000970001')
returns text language sql as $$
  select public.create_billing_checkout_nonce((select id from made where name = p_ws), p_user::uuid);
$$;
-- access/status/covered of a workspace for the owner.
create function pg_temp.state(p_ws text, p_user text default '00000000-0000-4000-8000-000000970001')
returns text language plpgsql as $$
declare r record;
begin
  perform pg_temp.sign_in(p_user);
  select * into r from public.get_workspace_billing_v2((select id from made where name = p_ws));
  return concat_ws('/', case when r.has_cloud then 'cloud' else 'free' end, coalesce(r.status, '-'), r.billed_in_other_workspace);
end;
$$;

-- ===========================================================================
-- 1. Privileges
-- ===========================================================================
select ok(
  bool_and(not has_function_privilege('authenticated', f, 'execute')
       and not has_function_privilege('anon', f, 'execute')
       and has_function_privilege('service_role', f, 'execute')),
  'creation and webhook RPCs are service_role only')
from unnest(array[
  'public.create_self_serve_workspace(uuid, text, text)',
  'public.apply_billing_event(text, text, timestamptz, text, text, text, text, text, boolean, bigint, timestamptz, timestamptz, text)',
  'public.create_billing_checkout_nonce(bigint, uuid)']) f;
select ok(has_function_privilege('authenticated', 'public.get_workspace_billing_v2(bigint)', 'execute')
      and not has_function_privilege('anon', 'public.get_workspace_billing_v2(bigint)', 'execute'),
  'only signed-in users read a billing state');
select ok(
  bool_and(not has_function_privilege('authenticated', f, 'execute') and not has_function_privilege('anon', f, 'execute')),
  'private helpers are not callable by clients')
from unnest(array['private.billing_is_live(public.workspace_billing)', 'private.effective_billing(bigint)']) f;
select ok(
  bool_and(not has_table_privilege(r, 'public.workspace_billing', p)),
  'clients have no write privilege on workspace_billing')
from unnest(array['anon', 'authenticated']) r, unnest(array['insert', 'update', 'delete', 'truncate']) p;
select ok(not has_any_column_privilege('authenticated', 'public.workspace_billing', 'insert')
      and not has_any_column_privilege('authenticated', 'public.workspace_billing', 'update'),
  'nor on any of its columns');
select ok(not has_table_privilege('anon', 'public.workspace_billing', 'select'), 'anon cannot read it');
select ok(
  bool_and(not has_table_privilege(r, t, p)), 'clients have nothing on the private tables')
from unnest(array['anon', 'authenticated']) r,
     unnest(array['private.user_trial_claims', 'private.billing_webhook_events',
                  'private.billing_checkout_nonces', 'private.billing_ended_subscriptions']) t,
     unnest(array['select', 'insert', 'update', 'delete']) p;
select ok(bool_and(not has_table_privilege('service_role', 'private.billing_checkout_nonces', p)),
  'the server itself reaches checkout nonces only through the RPCs')
from unnest(array['select', 'insert', 'update', 'delete']) p;
select ok(relrowsecurity and relforcerowsecurity, 'RLS is enabled and forced')
from pg_class where oid = 'public.workspace_billing'::regclass;

-- ===========================================================================
-- 2. Self-serve creation: refusals
-- ===========================================================================
set local role service_role;
select is(pg_temp.error_hint($$select public.create_self_serve_workspace('00000000-0000-4000-8000-000000970005', 'A')$$),
  '42501:email_unconfirmed', 'an unconfirmed email is refused');
select is(pg_temp.error_hint($$select public.create_self_serve_workspace('00000000-0000-4000-8000-0000009700ff', 'A')$$),
  '42501:email_unconfirmed', 'an unknown user is refused');
select is(pg_temp.error_hint($$select public.create_self_serve_workspace('00000000-0000-4000-8000-000000970001', '  ')$$),
  '22023:invalid_workspace_name', 'a blank name is refused');
select is((select count(*) from private.user_trial_claims where user_id::text like '%9700__'), 0::bigint,
  'a refusal never uses up the trial');

-- ===========================================================================
-- 3. First workspace: Free
-- ===========================================================================
insert into made select 'a', workspace_id from public.create_self_serve_workspace('00000000-0000-4000-8000-000000970001', ' Brand A ');
select is((select name from public.workspaces where id = (select id from made where name = 'a')), 'Brand A', 'the name is trimmed');
select is((select role::text from public.workspace_members where workspace_id = (select id from made where name = 'a')), 'owner', 'the creator owns it');
select is((select count(*) from public.workspace_settings where workspace_id = (select id from made where name = 'a')), 1::bigint, 'default settings exist');
select is((select trial_ends_at - trial_started_at from public.workspace_billing where workspace_id = (select id from made where name = 'a')),
  null::interval, 'no trial dates');
select is((select workspace_id from private.user_trial_claims where user_id = '00000000-0000-4000-8000-000000970001'),
  null::bigint, 'Free consumes no claim');
reset role;
insert into public.workspace_members (workspace_id, user_id, role)
select id, u::uuid, r::public.workspace_role from made,
  (values ('00000000-0000-4000-8000-000000970002', 'admin'), ('00000000-0000-4000-8000-000000970003', 'editor')) v(u, r)
where name = 'a';

-- ===========================================================================
-- 4. Who sees what
-- ===========================================================================
set local role authenticated;
select pg_temp.sign_in('00000000-0000-4000-8000-000000970001');
select is(pg_temp.error_code('select dodo_customer_id from public.workspace_billing'), '42501', 'an owner cannot read the row itself');
select pg_temp.sign_in('00000000-0000-4000-8000-000000970002');
select is(pg_temp.error_code('select dodo_customer_id from public.workspace_billing'), '42501', 'nor can an admin');
select is((select concat_ws('/', access, can_manage, billed, status, cancel_at_period_end, has_portal, billed_in_other_workspace)
           from public.get_workspace_billing_v2((select id from made where name = 'a'))),
  'full/t/t/expired/f/f/f', 'an admin gets the whole state');
select is(pg_temp.error_code('update public.workspace_billing set status = ''active'''), '42501', 'an admin cannot update it');
select is(pg_temp.error_code('delete from public.workspace_billing'), '42501', 'an admin cannot delete it');
select is(pg_temp.error_code('insert into public.workspace_billing (workspace_id, status) values (1, ''active'')'), '42501', 'an admin cannot insert one');
select pg_temp.sign_in('00000000-0000-4000-8000-000000970003');
select is(pg_temp.error_code('select workspace_id from public.workspace_billing'), '42501', 'an editor cannot read it');
select is((select jsonb_strip_nulls(to_jsonb(b)) from public.get_workspace_billing_v2((select id from made where name = 'a')) b),
  '{"access": "full"}'::jsonb, 'an editor gets access and nothing else');
select pg_temp.sign_in('00000000-0000-4000-8000-000000970004');
select is(pg_temp.error_code('select workspace_id from public.workspace_billing'), '42501', 'nor can an outsider');
select is(pg_temp.error_hint(format('select public.get_workspace_billing_v2(%s)', (select id from made where name = 'a'))),
  'P0002:workspace_not_found', 'for an outsider the workspace does not exist');
reset role;

-- A workspace that was never billed.
with w as (insert into public.workspaces (name, created_by) values ('Granted', '00000000-0000-4000-8000-000000970001') returning id)
insert into made select 'granted', id from w;
insert into public.workspace_members (workspace_id, user_id, role)
select id, '00000000-0000-4000-8000-000000970001', 'owner' from made where name = 'granted';
select is(pg_temp.state('granted'), 'free/-/f', 'no billing row means full access');
select is((select billed from public.get_workspace_billing_v2((select id from made where name = 'granted'))), false, 'and not billed');

-- ===========================================================================
-- Invited roles consume no ownership slots.
select is((select access from public.create_self_serve_workspace('00000000-0000-4000-8000-000000970002', 'Admin Free')), 'full', 'an admin can create');
select is((select access from public.create_self_serve_workspace('00000000-0000-4000-8000-000000970003', 'Editor Free')), 'full', 'an editor can create');
select is((select count(*) from private.user_trial_claims where user_id::text like '%9700__'), 0::bigint, 'no Free trial claims');
select ok(not has_table_privilege('authenticated', 'private.workspace_creators', 'insert, select, delete'), 'creator history is private');

-- 5. More workspaces on one account
-- ===========================================================================
select is(pg_temp.error_hint($$select public.create_self_serve_workspace('00000000-0000-4000-8000-000000970001', 'Extra')$$),
  'PT402:billing_required', 'Free cannot create a second workspace');
update public.workspace_billing set status = 'trialing', trial_source = 'promo',
  trial_started_at = now(), trial_ends_at = now() + interval '365 days' where workspace_id = (select id from made where name = 'a');
insert into made select 'b', workspace_id from public.create_self_serve_workspace('00000000-0000-4000-8000-000000970001', 'Brand B');
select is((select status from public.workspace_billing where workspace_id = (select id from made where name = 'b')), 'expired',
  'a second workspace gets no trial of its own');
select is(pg_temp.state('b'), 'cloud/trialing/t', 'it is covered by the running trial');
update public.workspace_billing set trial_started_at = now() - interval '4 days', trial_ends_at = now() - interval '1 second'
where workspace_id = (select id from made where name = 'a');
select is(pg_temp.state('a'), 'free/expired/f', 'an ended trial reads as expired');
select is(pg_temp.state('b'), 'free/expired/f', 'and covers nothing');
select is((select jsonb_strip_nulls(to_jsonb(b)) from (select pg_temp.sign_in('00000000-0000-4000-8000-000000970003')) s,
             lateral public.get_workspace_billing_v2((select id from made where name = 'a')) b),
  '{"access": "full"}'::jsonb, 'an editor sees only full access on Free');
select is(pg_temp.error_hint($$select public.create_self_serve_workspace('00000000-0000-4000-8000-000000970001', 'C')$$),
  'PT402:billing_required', 'a third is refused until the account subscribes');

-- ===========================================================================
-- 6. Webhook events
-- ===========================================================================
select is(pg_temp.error_hint($$select pg_temp.nonce('a', '00000000-0000-4000-8000-000000970002')$$), '42501:billing_checkout_forbidden', 'an admin gets no nonce');
-- From here on, a second owner of workspace a.
update public.workspace_members set role = 'owner'
where user_id = '00000000-0000-4000-8000-000000970002' and workspace_id = (select id from made where name = 'a');
create temp table nonces as
  select pg_temp.nonce('a') as a, pg_temp.nonce('b') as b, pg_temp.nonce('a', '00000000-0000-4000-8000-000000970002') as owner2_a;
select ok((select a ~ '^[A-Za-z0-9_-]{43}$' and a <> owner2_a from nonces), 'a nonce is 32 random bytes in base64url');
select is((select count(*) from private.billing_checkout_nonces c, nonces n where c.nonce_hash in (n.a, n.b, n.owner2_a)), 0::bigint,
  'and is not stored as it is');
select is(pg_temp.error_hint(format('select pg_temp.nonce(%L, %L)', ws, u)), '42501:billing_checkout_forbidden', label)
from (values ('a', '00000000-0000-4000-8000-000000970003', 'an editor gets no nonce'),
             ('a', '00000000-0000-4000-8000-000000970004', 'nor does an outsider'),
             ('granted', '00000000-0000-4000-8000-000000970001', 'nor a workspace that is never billed')) v(ws, u, label);

select is(pg_temp.ev('e0', 'pending', 'a'), 'ignored', 'pending changes nothing');
select is(pg_temp.ev('e1', 'failed', 'a', p_sub => 'sub_0'), 'ignored', 'a failed first payment is not taken on');
select is(pg_temp.ev('e2', 'on_hold', 'a'), 'ignored', 'nor is an unknown subscription on hold');
select is(pg_temp.ev('e3', 'active', 'a', p_product => 'other'), 'wrong_product', 'nor another product');
select is(pg_temp.ev('e4', 'active', 'granted'), 'unknown_workspace', 'a workspace without a row never gets one');
select is(pg_temp.ev('e5', 'active', 'nowhere'), 'unknown_workspace', 'nor does a missing workspace');
-- Anyone can put a workspace id in a payment link's metadata.
select is(pg_temp.ev('e10', 'active', 'a'), 'invalid_nonce', 'a forged workspace id without a nonce is refused');
select is(pg_temp.ev('e10', 'active', 'a', p_nonce => repeat('x', 43)), 'invalid_nonce', 'so is a made-up nonce');
select is(pg_temp.ev('e10', 'active', 'a', p_nonce => (select b from nonces)), 'invalid_nonce', 'and the nonce of another workspace');
select is(pg_temp.ev('e10', 'active', 'a', p_nonce => (select a from nonces), p_at => now() + interval '7 days'), 'invalid_nonce',
  'and one that is too old');
select is((select count(*) from public.workspace_billing where dodo_subscription_id is not null), 0::bigint, 'nothing was stored');
select is((select count(*) from private.billing_checkout_nonces where consumed_at is not null), 0::bigint, 'and no nonce used up');
select is((select count(*) from private.billing_webhook_events where event_id in ('e3', 'e4', 'e5', 'e10')), 0::bigint,
  'a refused event can be replayed');

select is(pg_temp.ev('e10', 'active', 'a', p_nonce => (select a from nonces)), 'applied',
  'an active subscription from our own checkout is taken on, also under an id refused before');
select is((select dodo_payer_user_id from public.workspace_billing where workspace_id = (select id from made where name = 'a')),
  '00000000-0000-4000-8000-000000970001'::uuid, 'who started the checkout is the payer');
select is(pg_temp.state('a'), 'cloud/active/f', 'access is back');
select is(pg_temp.state('b'), 'cloud/active/t', 'on every workspace of the account');
select is((select concat_ws('/', dodo_customer_id, dodo_subscription_id, dodo_product_id) from public.workspace_billing
           where workspace_id = (select id from made where name = 'a')), 'cus_1/sub_1/pdt', 'the provider ids are stored');
select is((select has_portal from public.get_workspace_billing_v2((select id from made where name = 'a'))), true, 'its payer gets the portal there');
select is((select has_portal from public.get_workspace_billing_v2((select id from made where name = 'b'))), false, 'and not on the covered one');
update public.workspace_billing set dodo_customer_id = 'cus_old', dodo_payer_user_id = '00000000-0000-4000-8000-000000970001'
where workspace_id = (select id from made where name = 'b');
select is((select has_portal from public.get_workspace_billing_v2((select id from made where name = 'b'))), false,
  'even when the covered one has an old customer of the same payer');
select pg_temp.sign_in('00000000-0000-4000-8000-000000970002');
select is((select concat_ws('/', can_manage, status, has_portal) from public.get_workspace_billing_v2((select id from made where name = 'a'))),
  't/active/f', 'another owner sees the plan but not the payer''s portal');
select pg_temp.sign_in('00000000-0000-4000-8000-000000970001');
update public.workspace_members set role = 'admin'
where user_id = '00000000-0000-4000-8000-000000970001' and workspace_id = (select id from made where name = 'a');
select is((select has_portal from public.get_workspace_billing_v2((select id from made where name = 'a'))), false,
  'nor does a payer who is no longer an owner');
update public.workspace_members set role = 'owner'
where user_id = '00000000-0000-4000-8000-000000970001' and workspace_id = (select id from made where name = 'a');
select is(pg_temp.ev('e10', 'expired', 'a'), 'duplicate', 'one event id is applied once');
select is(pg_temp.ev('e11', 'expired', 'a', p_at => now() - interval '1 minute'), 'stale', 'an older event is ignored');
select is(pg_temp.ev('e12', 'active', 'a', p_sub => 'sub_2', p_nonce => (select owner2_a from nonces)), 'duplicate_subscription',
  'a second live subscription is not taken on');
select is((select count(*) from private.billing_checkout_nonces where consumed_at is not null), 1::bigint, 'and keeps its nonce');
select is(pg_temp.ev('e13', 'cancelled', 'a', p_sub => 'sub_2'), 'ignored', 'and its end changes nothing');
select is(pg_temp.state('a'), 'cloud/active/f', 'the first one still counts');

-- Coverage needs the payer to be an owner of both. Another owner of b, so that
-- the payer can stop being one.
insert into public.workspace_members (workspace_id, user_id, role)
select id, '00000000-0000-4000-8000-000000970004', 'owner' from made where name = 'b';
update public.workspace_members set role = 'admin'
where user_id = '00000000-0000-4000-8000-000000970001' and workspace_id = (select id from made where name = 'b');
select is(pg_temp.state('b'), 'free/expired/f', 'coverage ends when the payer no longer owns the workspace');
update public.workspace_members set role = 'owner'
where user_id = '00000000-0000-4000-8000-000000970001' and workspace_id = (select id from made where name = 'b');

select pg_temp.ev('e20', 'active', null, p_at => now() + interval '1 s', p_cancel => true);
select is((select cancel_at_period_end from public.get_workspace_billing_v2((select id from made where name = 'a'))), true,
  'a scheduled cancellation is shown, found by subscription id alone');
select pg_temp.ev('e21', 'past_due', 'a', p_at => now() + interval '2 s', p_grace => now() + interval '3 days');
select is(pg_temp.state('a'), 'cloud/past_due/f', 'past due keeps access during the grace period');
select pg_temp.ev('e22', 'on_hold', 'a', p_at => now() + interval '3 s');
select is(pg_temp.state('a'), 'free/past_due/f', 'on hold returns to Free, and stays recoverable');
select pg_temp.ev('e23', 'active', 'a', p_at => now() + interval '4 s');
select is(pg_temp.state('a'), 'cloud/active/f', 'a recovered payment restores access');
select pg_temp.ev('e24', 'cancelled', 'a', p_at => now() + interval '5 s', p_cancel => true);
select is(pg_temp.state('a'), 'cloud/cancelled/f', 'a cancelled plan runs to the end of the paid period');
select pg_temp.ev('e25', 'cancelled', 'a', p_at => now() + interval '6 s');
select is(pg_temp.state('a'), 'free/cancelled/f', 'an immediate cancellation returns to Free');
select is((select has_portal from public.get_workspace_billing_v2((select id from made where name = 'b'))), true,
  'no longer covered, the other workspace offers its own customer again');
select is(pg_temp.ev('f0', 'active', 'a', p_sub => 'sub_x', p_nonce => (select a from nonces)), 'invalid_nonce', 'a used nonce attaches nothing more');

-- The end of a subscription can be delivered before its start.
select is(pg_temp.ev('f1-' || s, s, 'a', p_sub => 'early-' || s, p_at => now() + interval '10 s'), 'ignored', s || ' before the start is noted')
from unnest(array['cancelled', 'failed', 'expired']) s;
select is(pg_temp.ev('f2-' || s, 'active', 'a', p_sub => 'early-' || s, p_nonce => (select owner2_a from nonces)), 'ignored',
  'and the late start after ' || s || ' is not taken on')
from unnest(array['cancelled', 'failed', 'expired']) s;
select is(pg_temp.state('a'), 'free/cancelled/f', 'so an ended subscription never gives access');

select is(pg_temp.ev('e26', 'active', 'a', p_sub => 'sub_3', p_nonce => (select owner2_a from nonces)), 'applied',
  'a new subscription replaces an ended one, even if its start is older than the last event of the ended one');
select is((select dodo_payer_user_id from public.workspace_billing where workspace_id = (select id from made where name = 'a')),
  '00000000-0000-4000-8000-000000970002'::uuid, 'and the payer changes with it');
select is((select has_portal from public.get_workspace_billing_v2((select id from made where name = 'a'))), false, 'the previous payer loses the portal');
select pg_temp.sign_in('00000000-0000-4000-8000-000000970002');
select is((select has_portal from public.get_workspace_billing_v2((select id from made where name = 'a'))), true, 'and the new one gets it');
select pg_temp.sign_in('00000000-0000-4000-8000-000000970001');
select is(pg_temp.ev('e27', 'cancelled', 'a', p_sub => 'sub_1', p_at => now() + interval '8 s'), 'ignored', 'the replaced one no longer counts');
select pg_temp.ev('e28', 'expired', 'a', p_sub => 'sub_3', p_at => now() + interval '9 s');
select is(pg_temp.state('a'), 'free/expired/f', 'an expired subscription returns to Free');

-- Even a future legacy date cannot confer Cloud.
update public.workspace_billing set trial_source = 'standard', trial_started_at = now(), trial_ends_at = now() + interval '72 hours'
where workspace_id = (select id from made where name = 'a');
select is(pg_temp.state('a'), 'free/expired/f', 'legacy standard dates never grant Cloud');

-- ===========================================================================
-- 7. Free creation after deleting all owned workspaces
-- ===========================================================================
delete from public.workspaces where id in (select id from made where name in ('a', 'b', 'granted'));
insert into made select 'd', workspace_id from public.create_self_serve_workspace('00000000-0000-4000-8000-000000970001', 'Brand D');
select is(pg_temp.state('d'), 'free/expired/f', 'deleting the workspaces does not give the trial back');
select is(pg_temp.ev('e30', 'active', 'd', p_sub => 'sub_4', p_nonce => pg_temp.nonce('d')), 'applied', 'the new one can be subscribed');

select * from finish();
rollback;
