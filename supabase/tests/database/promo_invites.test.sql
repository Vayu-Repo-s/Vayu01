-- pgTAP: migration 20261225120543_promo_invites.
--   - privileges: every promo RPC is service_role only, the tables are closed;
--   - codes are stored hashed; limits on codes, days, uses, label and expiry;
--   - preview: only valid/free_days/reason, never uses an invite, throttles
--     guessing;
--   - redemption: 365 days, uses limit, one per user for good, all or nothing,
--     never the 3-day trial instead;
--   - trial_source: Owner/Admin only, an editor gets NULL;
--   - the free period covers the user's other workspaces.
-- Two-session races: supabase/tests/races/promo_invites.sh.
begin;
create extension if not exists pgtap with schema extensions;
select plan(77);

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
create function pg_temp.uid(n integer)
returns uuid language sql immutable as $$ select ('00000000-0000-4000-8000-00000098' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.sign_in(n integer)
returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', pg_temp.uid(n), 'role', 'authenticated')::text, true);
$$;
-- 'valid/free_days/reason' of a code.
create function pg_temp.preview(p_code text, p_client text default null)
returns text language sql as $$
  select concat_ws('/', p.valid, coalesce(p.free_days::text, '-'), p.reason) from public.preview_promo_invite(p_code, p_client) p;
$$;
-- What a redemption by user n answers: 'created' or 'SQLSTATE:HINT'.
create function pg_temp.redeem(n integer, p_code text, p_name text default 'Promo')
returns text language sql as $$
  select coalesce(pg_temp.error_hint(format('select * from public.create_self_serve_workspace(%L, %L, %L)', pg_temp.uid(n), p_name, p_code)), 'created');
$$;
-- 'claims/redemptions/workspaces/billing rows' of user n.
create function pg_temp.traces(n integer)
returns text language sql as $$
  select concat_ws('/',
    (select count(*) from private.user_trial_claims where user_id = pg_temp.uid(n)),
    (select count(*) from private.promo_invite_redemptions where user_id = pg_temp.uid(n)),
    (select count(*) from public.workspaces where created_by = pg_temp.uid(n)),
    (select count(*) from public.workspace_billing where billing_owner_id = pg_temp.uid(n)));
$$;
create function pg_temp.uses(p_code text)
returns integer language sql as $$
  select uses_count from private.promo_invites where code_hash = private.promo_code_hash(p_code);
$$;
grant execute on function pg_temp.error_hint(text), pg_temp.uid(integer), pg_temp.sign_in(integer) to authenticated, service_role, anon;

insert into auth.users (id, email, email_confirmed_at)
select pg_temp.uid(n), 'user' || n || '@promo.test', case when n <> 9 then now() end from generate_series(1, 12) n;

-- Start from an empty state (rolled back at the end).
delete from public.workspaces;
delete from private.promo_invites;
delete from private.promo_code_attempts;

-- ===========================================================================
-- 1. Privileges
-- ===========================================================================
select ok(
  not has_function_privilege('authenticated', f, 'execute')
  and not has_function_privilege('anon', f, 'execute')
  and has_function_privilege('service_role', f, 'execute'), f || ' is service_role only')
from unnest(array[
  'public.create_promo_invite(text, text, integer, integer, timestamptz)',
  'public.list_promo_invites()',
  'public.revoke_promo_invite(bigint)',
  'public.preview_promo_invite(text, text)',
  'public.create_self_serve_workspace(uuid, text, text)']) f;
select is((select count(*) from pg_proc where proname = 'create_self_serve_workspace'), 1::bigint,
  'the version without a promo code is gone, so no call is ambiguous');
select ok(
  bool_and(not has_table_privilege(r, t, p)), 'nobody but the RPCs reaches the promo tables')
from unnest(array['anon', 'authenticated', 'service_role']) r,
     unnest(array['private.promo_invites', 'private.promo_invite_redemptions', 'private.promo_code_attempts']) t,
     unnest(array['select', 'insert', 'update', 'delete', 'truncate']) p;
select ok(bool_and(relrowsecurity), 'RLS is on for the promo tables')
from pg_class
where oid in ('private.promo_invites'::regclass, 'private.promo_invite_redemptions'::regclass, 'private.promo_code_attempts'::regclass);
select ok(
  bool_and(not has_function_privilege(r, f, 'execute')), 'the helpers are not callable by clients')
from unnest(array['anon', 'authenticated']) r,
     unnest(array['private.normalize_promo_code(text)', 'private.promo_code_hash(text)',
                  'private.promo_invite_status(private.promo_invites)']) f;

-- ===========================================================================
-- 2. Making invites
-- ===========================================================================
create temp table minted as select * from public.create_promo_invite(p_label => '  Launch list  ');
select ok((select code ~ '^[0-9a-f]{32}$' from minted), 'a generated code has 128 random bits');
select is((select concat_ws('/', free_days, max_uses, coalesce(expires_at::text, '-')) from minted), '365/1/-',
  'an invite is 365 days for one user, with no expiry, unless told otherwise');
select is((select concat_ws('/', i.code_hash, i.code_prefix, i.label) from private.promo_invites i),
  (select concat_ws('/', encode(extensions.digest(code, 'sha256'), 'hex'), left(code, 4), 'Launch list') from minted),
  'only the hash and the first four characters are stored');
select is((select code from public.create_promo_invite(' Summer-Launch ', null, 30, 2)), 'summer-launch',
  'a chosen code is trimmed and lower-cased');
select is(pg_temp.error_hint($$select * from public.create_promo_invite('SUMMER-launch')$$), '23505:promo_code_taken',
  'a code exists once, whatever its case');
select is(pg_temp.error_hint(format('select * from public.create_promo_invite(%L)', c)), '22023:invalid_promo_code',
  'no code ' || quote_literal(left(c, 12)))
from unnest(array['short12', repeat('a', 65), 'with space', 'double--hyphen', '-leading1', 'trailing-', 'sl/ash123', '']) c;
select is(pg_temp.error_hint(format('select * from public.create_promo_invite(%s)', a)), '22023:invalid_promo_invite',
  'no invite with ' || a)
from unnest(array[
  'p_free_days => 0', 'p_free_days => 3651', 'p_free_days => null', 'p_max_uses => 0', 'p_max_uses => 10001',
  'p_max_uses => null', 'p_expires_at => now()', $$p_label => repeat('x', 201)$$]) a;
select is((select count(*) from private.promo_invites), 2::bigint, 'a refused invite leaves nothing');

-- ===========================================================================
-- 3. Preview
-- ===========================================================================
select is(pg_temp.preview(' SUMMER-Launch '), 't/30/ok', 'a preview reads the code in any case');
select is((select array_agg(k order by k) from public.preview_promo_invite('summer-launch') p, jsonb_object_keys(to_jsonb(p)) k),
  array['free_days', 'reason', 'valid'], 'and tells nothing else');
select is(pg_temp.uses('summer-launch'), 0, 'and uses nothing');
select is(pg_temp.preview(null), 'f/-/invalid', 'no code is invalid');

do $$ begin perform pg_temp.preview('guess-' || n || '-code', 'visitor-a') from generate_series(1, 9) n; end $$;
select is(pg_temp.preview('summer-launch', 'visitor-a'), 't/30/ok', 'nine wrong codes still leave an answer');
select is((select count(*) from private.promo_code_attempts), 9::bigint, 'and a real code is not counted');
select is(pg_temp.preview('guess-10-code', 'visitor-a'), 'f/-/invalid', 'the tenth wrong code is answered');
select is(pg_temp.preview('summer-launch', 'visitor-a'), 'f/-/throttled', 'then not even a real code is');
select is(pg_temp.preview('summer-launch', 'visitor-b'), 't/30/ok', 'another visitor is not held back');
update private.promo_code_attempts set attempted_at = attempted_at - interval '16 minutes';
select is(pg_temp.preview('guess-11-code', 'visitor-a'), 'f/-/invalid', 'after 15 minutes the visitor may try again');
select is((select count(*) from private.promo_code_attempts), 1::bigint, 'and the old attempts are deleted');

-- ===========================================================================
-- 4. Redemption
-- ===========================================================================
create temp table first_ws as
  select r.* from minted m, public.create_self_serve_workspace(pg_temp.uid(1), 'Promo', upper(m.code)) r;
select is((select access from first_ws), 'full', 'a promo code opens a workspace with full access');
select is((select concat_ws('/', b.status, b.trial_source, b.trial_ends_at - b.trial_started_at, b.trial_started_at = now(),
                                 b.dodo_customer_id is null and b.dodo_subscription_id is null)
           from public.workspace_billing b join first_ws w on w.workspace_id = b.workspace_id),
  'trialing/promo/365 days/t/t', 'for 365 days from now, with nothing at the payment provider');
select is((select concat_ws('/', i.uses_count, r.free_days, r.workspace_id = w.workspace_id, c.workspace_id = w.workspace_id)
           from first_ws w, minted m
           join private.promo_invites i on i.id = m.id
           join private.promo_invite_redemptions r on r.invite_id = i.id and r.user_id = pg_temp.uid(1)
           join private.user_trial_claims c on c.user_id = r.user_id),
  '1/365/t/t', 'the use, the redemption and the trial claim are recorded');
select is((select pg_temp.preview(code) from minted), 'f/-/exhausted', 'its only use is gone');
select is((select pg_temp.redeem(2, code) from minted), 'PT409:promo_exhausted', 'a second user is refused');
select is(pg_temp.traces(2), '0/0/0/0', 'and keeps the right to a trial: nothing was written');

select is(pg_temp.redeem(1, 'summer-launch'), 'PT409:promo_already_claimed', 'one promo per user');
delete from public.workspaces where created_by = pg_temp.uid(1);
select is(pg_temp.redeem(1, 'summer-launch'), 'PT409:promo_already_claimed', 'also after deleting the workspace');
select is(pg_temp.uses('summer-launch'), 0, 'a refusal never uses the invite');

select is((select trial_ends_at from public.create_self_serve_workspace(pg_temp.uid(3), 'Plain')), null::timestamptz,
  'without a code there is no trial');
select is((select trial_source from public.workspace_billing where billing_owner_id = pg_temp.uid(3)), 'standard', 'and standard');
delete from public.workspaces where created_by = pg_temp.uid(3);
select is(pg_temp.redeem(3, 'summer-launch'), 'PT409:promo_already_claimed', 'a Free workspace creator can''t add a promo');
insert into public.workspaces (name, created_by) values ('Paid', pg_temp.uid(4));
insert into public.workspace_billing (workspace_id, billing_owner_id, status)
select id, pg_temp.uid(4), 'expired' from public.workspaces where created_by = pg_temp.uid(4);
select is(pg_temp.redeem(4, 'summer-launch'), 'PT409:promo_already_claimed', 'nor can a user who had a plan without a trial');

select is(pg_temp.redeem(5, 'never-made-this'), 'PT409:promo_invalid', 'an unknown code is refused');
select is(pg_temp.redeem(5, ''), 'PT409:promo_invalid', 'an empty code too, it is no request for the 3-day trial');
do $$ begin perform public.create_promo_invite('expiring-code', p_expires_at => now() + interval '1 day'); end $$;
update private.promo_invites set expires_at = now() where code_prefix = 'expi';
select is(pg_temp.preview('expiring-code') || ' ' || pg_temp.redeem(5, 'expiring-code'), 'f/-/expired PT409:promo_expired',
  'an invite ends at its expiry');
select is(pg_temp.redeem(9, 'summer-launch'), '42501:email_unconfirmed', 'an unconfirmed email can''t redeem');
select is(pg_temp.traces(5) || ' ' || pg_temp.uses('summer-launch'), '0/0/0/0 0', 'none of these wrote anything');

select is(pg_temp.redeem(5, 'summer-launch') || ' ' || pg_temp.redeem(6, 'summer-launch') || ' ' || pg_temp.redeem(7, 'summer-launch'),
  'created created PT409:promo_exhausted', 'an invite for two works twice');
select is(pg_temp.error_hint($$update private.promo_invites set uses_count = 3 where code_prefix = 'summ'$$), '23514:',
  'the table itself refuses a use over the limit');

do $$ begin perform public.create_promo_invite('to-be-revoked', p_max_uses => 5); end $$;
select is(pg_temp.redeem(7, 'to-be-revoked'), 'created', 'an open invite works');
select is(public.revoke_promo_invite(id)::text || public.revoke_promo_invite(id)::text, 'truefalse', 'revoking says whether it was still open')
from private.promo_invites where code_prefix = 'to-b';
select is(pg_temp.preview('to-be-revoked') || ' ' || pg_temp.redeem(8, 'to-be-revoked'), 'f/-/revoked PT409:promo_revoked',
  'a revoked invite gives nothing');
select ok((select trial_ends_at = now() + interval '365 days' from public.workspace_billing where billing_owner_id = pg_temp.uid(7)),
  'a free period already given stays');
select is(pg_temp.error_hint('select public.revoke_promo_invite(0)'), 'P0002:promo_invite_not_found', 'an unknown invite is not found');
select is((select string_agg(concat_ws(':', code_prefix, status, uses_count, max_uses), ' ' order by id) from public.list_promo_invites()
           where code_prefix in ('summ', 'expi', 'to-b')),
  'summ:exhausted:2:2 expi:expired:0:1 to-b:revoked:1:5', 'the list shows what became of each invite');

-- ===========================================================================
-- 5. Who sees trial_source, and coverage of other workspaces
-- ===========================================================================
create temp table seen (n integer, ws bigint);
insert into seen select 7, id from public.workspaces where created_by = pg_temp.uid(7);
insert into public.workspace_members (workspace_id, user_id, role)
select ws, pg_temp.uid(10), 'admin'::public.workspace_role from seen union all
select ws, pg_temp.uid(11), 'editor' from seen;
grant select on seen to authenticated;

set local role authenticated;
select pg_temp.sign_in(7) \g /dev/null
select is((select b.trial_source from seen, public.get_workspace_billing_v2(ws) b), 'promo', 'the owner sees where the free period comes from');
select pg_temp.sign_in(10) \g /dev/null
select is((select b.trial_source from seen, public.get_workspace_billing_v2(ws) b), 'promo', 'so does an admin');
select pg_temp.sign_in(11) \g /dev/null
select is((select to_jsonb(b) - 'access' from seen, public.get_workspace_billing_v2(ws) b),
  (select jsonb_object_agg(k, null) from unnest(array['can_manage', 'billed', 'status', 'trial_ends_at', 'current_period_end',
     'cancel_at_period_end', 'has_portal', 'billed_in_other_workspace', 'trial_source', 'has_cloud']) k),
  'an editor gets NULL for it and for everything but access');
select pg_temp.sign_in(12) \g /dev/null
select is(pg_temp.error_hint(format('select * from public.get_workspace_billing_v2(%s)', ws)), 'P0002:workspace_not_found',
  'an outsider learns nothing') from seen;
reset role;

create temp table second_ws as select * from public.create_self_serve_workspace(pg_temp.uid(7), 'Second brand');
select is((select concat_ws('/', access, trial_ends_at = now() + interval '365 days') from second_ws), 'full/t',
  'the free year covers the user''s next workspace');
grant select on second_ws to authenticated;
set local role authenticated;
select pg_temp.sign_in(7) \g /dev/null
select is((select concat_ws('/', b.access, b.status, b.trial_source, b.billed_in_other_workspace)
           from second_ws, public.get_workspace_billing_v2(workspace_id) b), 'full/trialing/promo/t', 'which says so');
reset role;
update public.workspace_billing set trial_started_at = now() - interval '366 days', trial_ends_at = now() - interval '1 day'
where billing_owner_id = pg_temp.uid(7) and trial_source = 'promo';
select is((select string_agg(case when private.billing_is_live(e) then 'cloud' else 'free' end, '/')
           from public.workspaces w, private.effective_billing(w.id) e where w.created_by = pg_temp.uid(7)), 'free/free',
  'when the year is over both pause');
select is(pg_temp.error_hint(format('update public.workspace_billing set trial_source = %L', 'gift')), '23514:', 'trial_source has two values');

-- A workspace made before billing: no row, so no source either.
insert into public.workspaces (name, created_by) values ('Old', pg_temp.uid(8));
insert into public.workspace_members (workspace_id, user_id, role)
select id, pg_temp.uid(8), 'owner' from public.workspaces where created_by = pg_temp.uid(8);
select pg_temp.sign_in(8) \g /dev/null
select is((select concat_ws('/', b.access, b.billed, coalesce(b.trial_source, '-'))
           from public.workspaces w, public.get_workspace_billing_v2(w.id) b where w.created_by = pg_temp.uid(8)), 'full/f/-',
  'a workspace that was never billed has none');

select * from finish();
rollback;
