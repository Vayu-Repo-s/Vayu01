-- pgTAP: migration 20261226075620_account_workspace_lifecycle.
--   - clients can't delete a workspace, nor reach the cleanup queue;
--   - leave_workspace and promote_workspace_owner: who may, and what stays;
--   - delete_account: blockers, all or nothing, photos and invites, history kept;
--   - delete_workspace: owner and exact name only, the plan moves or is queued
--     to be cancelled, and Zernio logins and files are queued;
--   - a checkout paid after the deletion is cancelled;
--   - the queue: claim, retry later, finish.
-- Two-session races: supabase/tests/races/account_workspace_lifecycle.sh.
begin;
create extension if not exists pgtap with schema extensions;
select plan(113);

-- 'SQLSTATE:HINT' of the error a statement raises, or NULL when it succeeds.
create function pg_temp.err(stmt text)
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
create function pg_temp.u(n int) returns uuid language sql immutable as $$
  select ('00000000-0000-4000-8000-0000003200' || lpad(n::text, 2, '0'))::uuid;
$$;
create function pg_temp.sign_in(n int) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated')::text, true);
$$;
-- A workspace with its billing row. Billing owner and payer are user p_owner.
create function pg_temp.billed(p_id bigint, p_owner int, p_status text, p_sub text, p_end interval, p_cancels boolean, p_trial interval)
returns void language sql as $$
  insert into public.workspace_billing (workspace_id, billing_owner_id, status, dodo_subscription_id, dodo_customer_id,
    dodo_payer_user_id, dodo_product_id, current_period_end, cancel_at_period_end, dodo_event_at, trial_started_at, trial_ends_at)
  values (p_id, pg_temp.u(p_owner), p_status, p_sub, case when p_sub is not null then 'cus_' || p_id end,
    case when p_sub is not null then pg_temp.u(p_owner) end, case when p_sub is not null then 'pdt_x' end,
    now() + p_end, p_cancels, case when p_sub is not null then now() end,
    case when p_trial is not null then now() - interval '400 days' end, now() + p_trial);
$$;
create function pg_temp.del(p_id bigint, p_user int, p_name text)
returns jsonb language sql as $$ select public.delete_workspace(p_id, pg_temp.u(p_user), p_name, true, true); $$;
grant execute on all functions in schema pg_temp to authenticated, anon, service_role;

-- ---------------------------------------------------------------------------
-- Fixtures. W1 320001: 1 and 5 owners, 2 admin, 3 Ava and 6 Ben (editors),
-- 4 an archived editor, 7 an admin. W2 320002: 8 the only owner. 9 has none.
-- ---------------------------------------------------------------------------
insert into auth.users (id, email, email_confirmed_at, encrypted_password)
select pg_temp.u(n), 'u' || n || '@lifecycle.test', now(), case when n % 2 = 1 then 'x' else '' end from generate_series(1, 30) n;
insert into public.workspaces (id, name) overriding system value
select 320000 + n, 'W' || n from generate_series(1, 30) n;
insert into public.workspace_members (workspace_id, user_id, role) values
  (320001, pg_temp.u(1), 'owner'), (320001, pg_temp.u(5), 'owner'), (320001, pg_temp.u(2), 'admin'),
  (320001, pg_temp.u(7), 'admin'), (320001, pg_temp.u(3), 'editor'), (320001, pg_temp.u(4), 'editor'),
  (320001, pg_temp.u(6), 'editor'), (320002, pg_temp.u(8), 'owner');
insert into public.editors (id, workspace_id, user_id, display_name, avatar_url, is_active) overriding system value values
  (320201, 320001, pg_temp.u(3), 'Ava', '/api/workspaces/320001/avatars/00000000-0000-4000-8000-0000000000a1.png', true),
  (320202, 320001, pg_temp.u(4), 'Gone', null, false),
  (320203, 320001, pg_temp.u(6), 'Ben', '/api/workspaces/320001/avatars/00000000-0000-4000-8000-0000000000b1.png', true),
  (320204, 320001, null, 'Twin', '/api/workspaces/320001/avatars/00000000-0000-4000-8000-0000000000b1.png', true);

-- ---------------------------------------------------------------------------
-- 1. Privileges
-- ---------------------------------------------------------------------------
select ok(not has_table_privilege('authenticated', 'public.workspaces', 'delete'), 'clients can''t delete a workspace');
select ok(not has_table_privilege('authenticated', 'public.workspaces', 'truncate'), 'or truncate them');
select is((select count(*) from pg_policies where tablename = 'workspaces' and cmd = 'DELETE'), 0::bigint, 'no delete policy is left');
select ok(has_table_privilege('authenticated', 'public.workspaces', 'update'), 'renaming still works');
select ok((select relrowsecurity from pg_class where oid = 'private.pending_cleanup'::regclass), 'RLS is on for the queue');
select ok(not has_table_privilege(r, 'private.pending_cleanup', p), r || ' can''t ' || p || ' the queue')
from unnest(array['anon', 'authenticated', 'service_role']) r, unnest(array['select', 'insert', 'update', 'delete']) p;
select is((select count(*) from pg_constraint where conrelid = 'private.pending_cleanup'::regclass and contype = 'f'), 0::bigint,
  'the queue has no foreign key');
select is(
  (select array_agg(p.proname::text order by p.proname) from pg_proc p
   where p.pronamespace = 'public'::regnamespace
     and p.proname in ('claim_pending_cleanup', 'finish_pending_cleanup', 'get_account_deletion_status', 'delete_account', 'delete_workspace')
     and has_function_privilege('service_role', p.oid, 'execute')
     and not has_function_privilege('authenticated', p.oid, 'execute')
     and not has_function_privilege('anon', p.oid, 'execute')),
  array['claim_pending_cleanup', 'delete_account', 'delete_workspace', 'finish_pending_cleanup', 'get_account_deletion_status'],
  'deleting and cleaning up are for the server only');
select is(
  (select array_agg(p.proname::text order by p.proname) from pg_proc p
   where p.pronamespace = 'public'::regnamespace and p.proname in ('leave_workspace', 'promote_workspace_owner')
     and has_function_privilege('authenticated', p.oid, 'execute') and not has_function_privilege('anon', p.oid, 'execute')),
  array['leave_workspace', 'promote_workspace_owner'], 'leaving and promoting are for signed-in users');

-- ---------------------------------------------------------------------------
-- 2. Make an admin an owner
-- ---------------------------------------------------------------------------
set local role authenticated;
select pg_temp.sign_in(2);
select is(pg_temp.err(format('select public.promote_workspace_owner(320001, %L)', pg_temp.u(7))), '42501:member_owner_only', 'an admin can''t promote');
select is(pg_temp.err(format('select public.promote_workspace_owner(320001, %L)', pg_temp.u(2))), '42501:member_owner_only', 'nor promote themselves');
select pg_temp.sign_in(8);
select is(pg_temp.err(format('select public.promote_workspace_owner(320001, %L)', pg_temp.u(7))), 'P0002:workspace_not_found', 'an outsider finds nothing');
select pg_temp.sign_in(1);
select is(pg_temp.err(format('select public.promote_workspace_owner(320001, %L)', pg_temp.u(3))), '23514:member_not_admin', 'an editor can''t jump to owner');
select is(pg_temp.err(format('select public.promote_workspace_owner(320001, %L)', pg_temp.u(5))), '23514:member_not_admin', 'an owner already is one');
select is(pg_temp.err(format('select public.promote_workspace_owner(320001, %L)', pg_temp.u(8))), 'P0002:member_not_found', 'a stranger isn''t a member');
select results_eq(format('select user_id, role::text from public.promote_workspace_owner(320001, %L)', pg_temp.u(7)),
  format('values (%L::uuid, ''owner'')', pg_temp.u(7)), 'an owner makes an admin an owner');
reset role;
select is((select role::text from public.workspace_members where workspace_id = 320001 and user_id = pg_temp.u(7)), 'owner', 'and it is stored');

-- ---------------------------------------------------------------------------
-- 3. Leave
-- ---------------------------------------------------------------------------
set local role authenticated;
select pg_temp.sign_in(8);
select is(pg_temp.err('select public.leave_workspace(320002)'), '23514:last_owner_required', 'the only owner can''t leave');
select is(pg_temp.err('select public.leave_workspace(320001)'), 'P0002:workspace_not_found', 'an outsider finds nothing to leave');
select pg_temp.sign_in(4);
select is(pg_temp.err('select public.leave_workspace(320001)'), 'P0002:workspace_not_found', 'nor does an archived editor');
select pg_temp.sign_in(7);
select results_eq('select workspace_id, role::text, unlinked_editor_id from public.leave_workspace(320001)',
  'values (320001::bigint, ''owner'', null::bigint)', 'an owner leaves when another one stays');
select pg_temp.sign_in(6);
select results_eq('select workspace_id, role::text, unlinked_editor_id from public.leave_workspace(320001)',
  'values (320001::bigint, ''editor'', 320203::bigint)', 'an editor leaves');
select is(pg_temp.err('select public.leave_workspace(320001)'), 'P0002:workspace_not_found', 'only once');
reset role;
select is((select user_id is null and is_active from public.editors where id = 320203), true, 'the profile stays, unlinked');

-- A payer stays: on the workspace with the plan, and on one it covers.
insert into public.workspace_members (workspace_id, user_id, role)
select w, pg_temp.u(o), 'owner' from (values (320003, 10), (320003, 11), (320004, 10), (320004, 11)) v (w, o);
select pg_temp.billed(320003, 10, 'active', 'sub_3', '20 days', false, null);
select pg_temp.billed(320004, 10, 'expired', null, null, false, null);
set local role authenticated;
select pg_temp.sign_in(10);
select is(pg_temp.err('select public.leave_workspace(320003)'), '23514:active_billing_payer', 'the payer can''t leave the paid workspace');
select is(pg_temp.err('select public.leave_workspace(320004)'), '23514:active_billing_payer', 'nor one their plan covers');
select pg_temp.sign_in(11);
select is(pg_temp.err('select public.leave_workspace(320003)'), null, 'another owner can');
reset role;
select is((select count(*) from public.workspace_members where workspace_id = 320003 and user_id = pg_temp.u(10)), 1::bigint, 'a refused leave changes nothing');

-- ---------------------------------------------------------------------------
-- 4. Account deletion: status and blockers
-- ---------------------------------------------------------------------------
insert into auth.identities (provider_id, user_id, provider, identity_data)
select 'g' || n, pg_temp.u(8), n, '{}' from unnest(array['google', 'email']) n;
insert into auth.sessions (id, user_id, created_at) values
  (pg_temp.u(81), pg_temp.u(8), now() - interval '14 minutes'),
  (pg_temp.u(82), pg_temp.u(8), now() - interval '16 minutes'),
  (pg_temp.u(83), pg_temp.u(9), now());
select is(public.get_account_deletion_status(pg_temp.u(8), pg_temp.u(81), true),
  '{"email": "u8@lifecycle.test", "providers": ["email", "google"], "has_password": false, "signed_in_recently": true,
    "blockers": {"sole_owner_workspaces": [{"id": 320002, "name": "W2"}], "active_billing_workspaces": []}}'::jsonb,
  'the status names what is in the way');
select is(public.get_account_deletion_status(pg_temp.u(8), s, true) ->> 'signed_in_recently', 'false', d)
from (values (pg_temp.u(82), 'an old session isn''t recent'), (pg_temp.u(83), 'nor is someone else''s'), (null, 'nor is none')) v (s, d);
select is(public.get_account_deletion_status(pg_temp.u(9), null, true) ->> 'has_password', 'true', 'a password is reported');
select is(public.get_account_deletion_status(pg_temp.u(99), null, true), null, 'a deleted user has no status');
select is(private.account_deletion_blockers(pg_temp.u(10), true) -> 'active_billing_workspaces', '[{"id": 320003, "name": "W3"}]'::jsonb, 'a renewing plan is in the way');
select is(private.account_deletion_blockers(pg_temp.u(10), false) -> 'active_billing_workspaces', '[]'::jsonb, 'but not while billing is off');
select is(public.delete_account(pg_temp.u(10), true) ->> 'deleted', 'false', 'a payer of a renewing plan isn''t deleted');
select is((select count(*) from auth.users where id = pg_temp.u(10)), 1::bigint, 'and still exists');
select is(public.delete_account(pg_temp.u(8), true) -> 'blockers' -> 'sole_owner_workspaces', '[{"id": 320002, "name": "W2"}]'::jsonb, 'an only owner isn''t deleted');
select is(pg_temp.err(format('select public.delete_account(%L, true)', pg_temp.u(99))), 'P0002:account_not_found', 'an unknown user is not found');

-- ---------------------------------------------------------------------------
-- 5. Account deletion: what goes and what stays
-- ---------------------------------------------------------------------------
insert into public.workspace_invites (workspace_id, email, role, token_hash, expires_at, invited_by)
values (320001, 'u3@lifecycle.test', 'editor', repeat('a', 64), now() + interval '1 day', pg_temp.u(1)),
       (320001, 'other@lifecycle.test', 'editor', repeat('b', 64), now() + interval '1 day', pg_temp.u(1));
set local session_replication_role = replica;
update public.workspace_invites set accepted_by = pg_temp.u(3), accepted_at = created_at where token_hash = repeat('a', 64);
set local session_replication_role = origin;
create temp table gone as select public.delete_account(pg_temp.u(3), true) as r;
select is((select r ->> 'deleted' from gone), 'true', 'an editor deletes their account');
select is((select count(*) from auth.users where id = pg_temp.u(3)), 0::bigint, 'the user is gone');
select is((select count(*) from public.workspace_members where user_id = pg_temp.u(3)), 0::bigint, 'and so is the membership');
select is((select display_name || (user_id is null) || (avatar_url like '/peeps/v1/%') from public.editors where id = 320201), 'Avatruetrue',
  'the profile stays, unlinked, with a generated portrait');
select is((select jsonb_agg(c.payload) from private.pending_cleanup c, gone where c.id in (select x::bigint from jsonb_array_elements_text(r -> 'cleanup_ids') x)),
  '[{"bucket": "editor-avatars", "paths": ["320001/00000000-0000-4000-8000-0000000000a1.png"]}]'::jsonb, 'the photo is queued');
select is((select array_agg(email) from public.workspace_invites where workspace_id = 320001), array['other@lifecycle.test'], 'the used invite goes, others stay');

-- A photo another profile shows stays; an archived membership is no obstacle.
update public.editors set user_id = null where id = 320202;
update public.editors set user_id = pg_temp.u(4) where id = 320203;
select is(public.delete_account(pg_temp.u(4), true), '{"deleted": true, "cleanup_ids": []}'::jsonb, 'a shared photo isn''t queued');
select is((select avatar_url like '%b1.png' from public.editors where id = 320204), true, 'and the other profile keeps it');

-- A plan that ends by itself: the workspace keeps its paid time, without a payer.
insert into public.workspace_members (workspace_id, user_id, role) values (320005, pg_temp.u(12), 'owner'), (320005, pg_temp.u(13), 'owner');
select pg_temp.billed(320005, 12, 'active', 'sub_5', '20 days', true, null);
insert into private.billing_checkout_nonces (nonce_hash, workspace_id, user_id) values (repeat('c', 64), 320005, pg_temp.u(12));
select is(public.delete_account(pg_temp.u(12), true) ->> 'deleted', 'true', 'a plan that already ends doesn''t block');
select is((select status || (dodo_payer_user_id is null) from public.workspace_billing where workspace_id = 320005), 'activetrue', 'the workspace keeps it');
select is((select count(*) from private.billing_checkout_nonces where workspace_id = 320005), 0::bigint, 'an open checkout of theirs is void');

-- ---------------------------------------------------------------------------
-- 6. Delete a workspace: who, and what goes
-- ---------------------------------------------------------------------------
select is(pg_temp.err('select pg_temp.del(320001, 8, ''W1'')'), 'P0002:workspace_not_found', 'an outsider finds nothing to delete');
select is(pg_temp.err('select pg_temp.del(320001, 2, ''W1'')'), '42501:workspace_owner_only', 'an admin can''t delete');
select is(pg_temp.err('select pg_temp.del(320001, 1, ''w1'')'), '23514:confirm_name_mismatch', 'the name must match exactly');
select is(pg_temp.err('select pg_temp.del(320001, 1, null)'), '23514:confirm_name_mismatch', 'and be given');
insert into public.workspace_zernio (workspace_id, external_id, zernio_profile_id, zernio_account_id, removing_account_id)
values (320001, gen_random_uuid(), 'prof1', 'acc1', 'acc2'), (320002, gen_random_uuid(), 'prof2', null, null);
insert into storage.objects (bucket_id, name) select 'editor-avatars', '320001/f' || lpad(n::text, 4, '0') from generate_series(1, 1001) n;
insert into storage.objects (bucket_id, name) values ('editor-avatars', '3200011/other');
create temp table deleted1 as select pg_temp.del(320001, 1, ' W1 ') as r;
select is((select r - 'cleanup_ids' from deleted1),
  '{"cancel_cleanup_id": null, "plan_transferred": false, "transferred_to_workspace_id": null}'::jsonb, 'an owner deletes it; there was no plan');
select is((select count(*) from public.workspaces where id = 320001) + (select count(*) from public.editors where workspace_id = 320001), 0::bigint, 'the workspace and its rows are gone');
create temp table jobs1 as
  select c.* from private.pending_cleanup c, deleted1 where c.id in (select x::bigint from jsonb_array_elements_text(r -> 'cleanup_ids') x);
select is((select payload from jobs1 where kind = 'zernio_profile'), '{"profile_id": "prof1", "account_ids": ["acc1", "acc2"]}'::jsonb, 'both Zernio logins are queued');
select is((select array_agg(jsonb_array_length(payload -> 'paths') order by id) from jobs1 where kind = 'storage_objects'), array[1000, 1], 'files are queued 1000 at a time');
select is((select count(*) from jobs1 where payload::text like '%other%'), 0::bigint, 'and only its own');
select is(public.delete_workspace(320002, pg_temp.u(8), 'W2', false, false) -> 'cleanup_ids', '[]'::jsonb, 'nothing is queued for a service that is off');

-- ---------------------------------------------------------------------------
-- 7. Delete a workspace: the plan
-- ---------------------------------------------------------------------------
insert into public.workspace_members (workspace_id, user_id, role)
select 320000 + w, pg_temp.u(o), r::public.workspace_role from (values
  (10, 14, 'owner'), (11, 14, 'owner'), (12, 14, 'owner'),  -- paid 10; 11 never billed; 12 covered
  (13, 15, 'owner'),                                        -- paid, no other workspace
  (14, 16, 'owner'), (15, 16, 'admin'),                     -- paid 14; only an admin of 15
  (16, 17, 'owner'), (17, 17, 'owner'),                     -- both paid
  (18, 18, 'owner'), (19, 18, 'owner'),                     -- free period on 18
  (20, 19, 'owner'), (21, 20, 'owner'), (20, 20, 'owner'),  -- 20 is billed to 20, deleted by 19
  (22, 21, 'owner'), (23, 21, 'owner')) v (w, o, r);        -- paid 22; 23 on hold
select pg_temp.billed(320010, 14, 'active', 'sub_10', '20 days', false, null);
select pg_temp.billed(320012, 14, 'expired', null, null, false, null);
select is(pg_temp.del(320010, 14, 'W10') - 'cleanup_ids',
  '{"cancel_cleanup_id": null, "plan_transferred": true, "transferred_to_workspace_id": 320012}'::jsonb, 'a plan moves to a workspace it covered, not to a free one');
select is((select status || dodo_subscription_id || dodo_customer_id || (dodo_payer_user_id = pg_temp.u(14)) from public.workspace_billing where workspace_id = 320012),
  'activesub_10cus_320010true', 'with everything the portal and the webhook need');
select is(public.apply_billing_event('evt_l1', 'subscription.renewed', now() + interval '1 minute', 'pdt_x', 'sub_10', 'cus_320010', 'pdt_x',
    'active', false, null, now() + interval '50 days'), 'applied', 'its next renewal finds the new workspace');

select pg_temp.billed(320013, 15, 'active', 'sub_13', '20 days', false, null);
create temp table deleted13 as select pg_temp.del(320013, 15, 'W13') as r;
select is((select c.kind || ' ' || c.payload::text from private.pending_cleanup c, deleted13 where c.id = (r ->> 'cancel_cleanup_id')::bigint),
  'dodo_cancel {"subscription_id": "sub_13"}', 'with no other workspace the plan is queued to be cancelled');
select is(public.apply_billing_event('evt_l2', 'subscription.updated', now(), 'pdt_x', 'sub_13', 'cus_320013', 'pdt_x',
    'active', true, 320013, now() + interval '20 days', null, 'n'), 'ignored', 'a later event for it raises no alarm');

select pg_temp.billed(320014, 16, 'active', 'sub_14', '20 days', true, null);
select pg_temp.billed(320015, 16, 'expired', null, null, false, null);
select is(pg_temp.del(320014, 16, 'W14') - 'cleanup_ids',
  '{"cancel_cleanup_id": null, "plan_transferred": false, "transferred_to_workspace_id": null}'::jsonb,
  'a plan never moves to a workspace they don''t own, and one that already ends isn''t cancelled again');

select pg_temp.billed(320016, 17, 'active', 'sub_16', '20 days', false, null);
select pg_temp.billed(320017, 17, 'active', 'sub_17', '20 days', false, null);
select ok(pg_temp.del(320016, 17, 'W16') ->> 'cancel_cleanup_id' is not null, 'a second plan is cancelled, not moved');
select is((select dodo_subscription_id from public.workspace_billing where workspace_id = 320017), 'sub_17', 'and the first one is untouched');

select pg_temp.billed(320018, 18, 'trialing', null, null, false, '300 days');
update public.workspace_billing set trial_source = 'promo' where workspace_id = 320018;
select pg_temp.billed(320019, 18, 'expired', null, null, false, null);
select is(pg_temp.del(320018, 18, 'W18') ->> 'transferred_to_workspace_id', '320019', 'a free period moves too');
select is((select status || trial_source || (trial_ends_at > now() + interval '299 days') from public.workspace_billing where workspace_id = 320019),
  'trialingpromotrue', 'with its end date');

select pg_temp.billed(320020, 20, 'active', 'sub_20', '20 days', false, null);
select pg_temp.billed(320021, 20, 'expired', null, null, false, null);
select is(pg_temp.del(320020, 19, 'W20') - 'cleanup_ids',
  '{"cancel_cleanup_id": null, "plan_transferred": true, "transferred_to_workspace_id": null}'::jsonb, 'another owner isn''t told where the payer''s plan went');

select pg_temp.billed(320022, 21, 'active', 'sub_22', '20 days', false, null);
select pg_temp.billed(320023, 21, 'past_due', 'sub_23', '-1 day', false, null);
select ok(pg_temp.del(320022, 21, 'W22') ->> 'cancel_cleanup_id' is not null, 'a plan never replaces one that is on hold');
select is((select dodo_subscription_id from public.workspace_billing where workspace_id = 320023), 'sub_23', 'which can still be fixed');

-- On hold with free time left: the free time moves, the plan is cancelled.
insert into public.workspace_members (workspace_id, user_id, role)
select 320000 + w, pg_temp.u(o), 'owner' from (values (24, 22), (25, 22), (26, 23), (27, 23), (26, 24), (28, 25), (29, 25), (28, 26), (30, 27)) v (w, o);
select pg_temp.billed(320024, 22, 'past_due', 'sub_24', '-1 day', false, '100 days');
select pg_temp.billed(320025, 22, 'cancelled', 'sub_25', '-9 days', false, null);
create temp table deleted24 as select pg_temp.del(320024, 22, 'W24') as r;
select is((select r ->> 'transferred_to_workspace_id' from deleted24), '320025', 'free time moves without the plan that is on hold');
select is((select c.payload ->> 'subscription_id' from private.pending_cleanup c, deleted24 where c.id = (r ->> 'cancel_cleanup_id')::bigint),
  'sub_24', 'which is cancelled');
select is((select dodo_subscription_id || dodo_customer_id || status || (trial_ends_at > now() + interval '99 days') from public.workspace_billing where workspace_id = 320025),
  'sub_25cus_320025cancelledtrue', 'and the target keeps its own customer and invoices');

-- The payer (24) doesn't own 27, the billing owner's (23) other workspace.
select pg_temp.billed(320026, 23, 'active', 'sub_26', '20 days', false, null);
update public.workspace_billing set dodo_payer_user_id = pg_temp.u(24) where workspace_id = 320026;
select pg_temp.billed(320027, 23, 'expired', null, null, false, null);
select ok(pg_temp.del(320026, 23, 'W26') ->> 'cancel_cleanup_id' is not null, 'a plan is cancelled when its payer doesn''t own the other workspace');
select is((select status from public.workspace_billing where workspace_id = 320027), 'expired', 'which gets nothing');

-- 26 pays for 28 but is no longer its owner.
select pg_temp.billed(320028, 25, 'active', 'sub_28', '20 days', false, null);
update public.workspace_billing set dodo_payer_user_id = pg_temp.u(26) where workspace_id = 320028;
update public.workspace_members set role = 'admin' where workspace_id = 320028 and user_id = pg_temp.u(26);
select is(private.account_deletion_blockers(pg_temp.u(26), true) -> 'active_billing_workspaces', '[]'::jsonb, 'a plan they can''t manage any more isn''t in the way');
create temp table gone26 as select public.delete_account(pg_temp.u(26), true) as r;
select is((select r ->> 'deleted' from gone26), 'true', 'so the account is deleted');
select is((select jsonb_agg(c.payload) from private.pending_cleanup c, gone26 where c.id in (select x::bigint from jsonb_array_elements_text(r -> 'cleanup_ids') x)),
  '[{"subscription_id": "sub_28"}]'::jsonb, 'and that plan is cancelled');

-- ---------------------------------------------------------------------------
-- 8. A checkout paid after the deletion
-- ---------------------------------------------------------------------------
create function pg_temp.pay(p_event text, p_sub text, p_workspace bigint, p_nonce text)
returns text language sql as $$
  select public.apply_billing_event(p_event, 'subscription.active', now(), 'pdt_x', p_sub, 'cus_' || p_sub, 'pdt_x',
    'active', false, p_workspace, now() + interval '30 days', null, p_nonce);
$$;
create function pg_temp.open_checkout(p_nonce text, p_workspace bigint, p_user int, p_used boolean)
returns void language sql as $$
  insert into private.billing_checkout_nonces (nonce_hash, workspace_id, user_id, consumed_at)
  values (encode(extensions.digest(p_nonce, 'sha256'), 'hex'), p_workspace, pg_temp.u(p_user), case when p_used then now() end);
$$;
create function pg_temp.kept(p_nonce text) returns bigint language sql as $$
  select count(*) from private.abandoned_checkouts where nonce_hash = encode(extensions.digest(p_nonce, 'sha256'), 'hex');
$$;
create function pg_temp.queued(p_sub text) returns bigint language sql as $$
  select count(*) from private.pending_cleanup where kind = 'dodo_cancel' and payload ->> 'subscription_id' = p_sub;
$$;
select pg_temp.billed(320030, 27, 'expired', null, null, false, null);
select pg_temp.open_checkout('open30', 320030, 27, false);
select pg_temp.open_checkout('used30', 320030, 27, true);
select pg_temp.del(320030, 27, 'W30');
select is(pg_temp.kept('open30'), 1::bigint, 'an open checkout of a deleted workspace is remembered');
select is(pg_temp.kept('used30'), 0::bigint, 'a used one isn''t');
select is(pg_temp.pay('evt_a1', 'sub_a1', 320030, 'open30'), 'abandoned', 'paying it starts no plan');
select is(pg_temp.queued('sub_a1'), 1::bigint, 'the subscription is queued to be cancelled');
select is(pg_temp.pay('evt_a1', 'sub_a1', 320030, 'open30'), 'duplicate', 'a repeated delivery');
select is(pg_temp.pay('evt_a2', 'sub_a1', 320030, 'open30'), 'ignored', 'and a later event');
select is(pg_temp.queued('sub_a1'), 1::bigint, 'queue nothing more');
select is(pg_temp.pay('evt_a3', 'sub_a3', 320030, 'never made'), 'unknown_workspace', 'a made-up checkout cancels nothing');

-- 28, a second owner of 29, opened its checkout and then deletes the account.
insert into public.workspace_members (workspace_id, user_id, role) values (320029, pg_temp.u(28), 'owner');
select pg_temp.billed(320029, 25, 'expired', null, null, false, null);
select pg_temp.open_checkout('open29', 320029, 28, false);
select public.delete_account(pg_temp.u(28), true);
select is(pg_temp.pay('evt_a4', 'sub_a4', 320029, 'open29'), 'abandoned', 'nor does the checkout of a deleted account');
select is((select status from public.workspace_billing where workspace_id = 320029), 'expired', 'the workspace is unchanged');

set local role service_role;
select is((select array_agg(payload ->> 'subscription_id' order by payload ->> 'subscription_id') from public.claim_pending_cleanup()),
  array['sub_a1', 'sub_a4'], 'the webhook''s own cleanup takes these at once');
reset role;
select ok(not has_table_privilege(r, 'private.abandoned_checkouts', 'select, insert, update, delete'), r || ' can''t reach the remembered checkouts')
from unnest(array['anon', 'authenticated', 'service_role']) r;
select ok('statement_timeout=50s' = any (proconfig), 'a large workspace has time to go') from pg_proc where oid = 'public.delete_workspace'::regproc;

-- ---------------------------------------------------------------------------
-- 9. The queue
-- ---------------------------------------------------------------------------
delete from private.pending_cleanup;
insert into private.pending_cleanup (id, kind, payload, updated_at, attempts) overriding system value values
  (320001, 'dodo_cancel', '{}', now(), 0), (320002, 'dodo_cancel', '{}', now() - interval '11 minutes', 1),
  (320003, 'dodo_cancel', '{}', now() - interval '11 minutes', 5);
set local role service_role;
select is((select array_agg(id) from public.claim_pending_cleanup()), array[320002::bigint], 'only a job that waited long enough is due');
select is((select array_agg(id) from public.claim_pending_cleanup()), null, 'and is not taken twice');
select is((select attempts from public.claim_pending_cleanup(array[320001])), 1, 'a new job is taken by id, and counts the try');
select public.finish_pending_cleanup(320001, 'provider_failed');
select public.finish_pending_cleanup(320002);
select is(pg_temp.err('select public.finish_pending_cleanup(320003, ''Error: sub_1 not found'')'), '23514:', 'a provider''s text is refused');
reset role;
select results_eq('select id, attempts, last_error from private.pending_cleanup order by id',
  $$values (320001::bigint, 1, 'provider_failed'), (320003::bigint, 5, null)$$, 'a failed job stays, a finished one goes');

select * from finish();
rollback;
