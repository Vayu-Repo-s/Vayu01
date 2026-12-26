#!/usr/bin/env bash
# Two-session races for leaving, account deletion and workspace deletion, which
# a single pgTAP transaction can't show. LOCAL Docker database only.
#   1. both owners delete their account, or one leaves meanwhile: one owner stays;
#   2. two owners delete the same workspace: it is deleted once;
#   3. an owner deletes two workspaces at once and a plan could move between
#      them: no deadlock, and the plan is queued to be cancelled exactly once;
#   4. a renewal arrives during the deletion: the plan still ends up either in
#      the other workspace or in the queue;
#   5. a first payment arrives while its account or workspace is deleted: no
#      deadlock, and the plan is either attached (and the deletion refused) or
#      queued to be cancelled;
#   6. two workers claim the same job: one gets it.
# Uses its own random users and workspaces and deletes them, also on failure.
set -euo pipefail

DB="${SUPABASE_DB_CONTAINER:-supabase_db_vayu_performance.tracker}"
run() { docker exec -i "$DB" psql -U postgres -d postgres -X -At -q -v ON_ERROR_STOP=1 -v VERBOSITY=verbose "$@"; }

SUFFIX="$(openssl rand -hex 6)"
WORK="$(mktemp -d)"
cleanup() {
  run >/dev/null <<SQL
delete from private.billing_checkout_nonces n using public.workspaces w where w.id = n.workspace_id and w.name = 'Race $SUFFIX';
delete from public.workspaces where name = 'Race $SUFFIX';
delete from private.abandoned_checkouts where nonce_hash in (
  select encode(extensions.digest('$SUFFIX-' || k || '-' || o || '-' || r, 'sha256'), 'hex')
  from unnest(array['account', 'workspace']) k, unnest(array['deletion', 'payment']) o, generate_series(1, 3) r);
delete from auth.users where email like 'race-%-$SUFFIX@example.test';
delete from private.pending_cleanup where payload->>'subscription_id' like 'sub_race_${SUFFIX}%';
delete from private.billing_ended_subscriptions where subscription_id like 'sub_race_${SUFFIX}%';
delete from private.billing_webhook_events where event_id like 'evt_race_${SUFFIX}%';
SQL
  rm -rf "$WORK"
}
trap cleanup EXIT

user() {
  run -c "insert into auth.users (id, email, email_confirmed_at)
          values (gen_random_uuid(), 'race-' || gen_random_uuid() || '-$SUFFIX@example.test', now()) returning id"
}
# workspace OWNER...
workspace() {
  local id
  id="$(run -c "insert into public.workspaces (name) values ('Race $SUFFIX') returning id")"
  for owner in "$@"; do
    run -c "insert into public.workspace_members (workspace_id, user_id, role) values ($id, '$owner', 'owner')"
  done
  echo "$id"
}
# billing WORKSPACE OWNER [SUBSCRIPTION]
billing() {
  if [ -n "${3:-}" ]; then
    run -c "insert into public.workspace_billing (workspace_id, billing_owner_id, status, dodo_customer_id, dodo_payer_user_id, dodo_subscription_id, dodo_product_id, current_period_end, dodo_event_at)
            values ($1, '$2', 'active', 'cus_$3', '$2', '$3', 'pdt_x', now() + interval '20 days', now() - interval '1 day')"
  else
    run -c "insert into public.workspace_billing (workspace_id, billing_owner_id, status) values ($1, '$2', 'expired')"
  fi
}
# Runs a statement as a signed-in user (or as the server with "-"), then keeps
# the transaction open.
as() {
  local role=""
  if [ "$1" != "-" ]; then
    role="set local role authenticated; select set_config('request.jwt.claims', '{\"sub\":\"$1\",\"role\":\"authenticated\"}', true) \\g /dev/null"
  fi
  run <<SQL
begin;
$role
$2;
select pg_sleep(0.4) \\g /dev/null
commit;
\\echo done
SQL
}
# both USER_1 STATEMENT_1 USER_2 STATEMENT_2
both() {
  as "$1" "$2" >"$WORK/first" 2>&1 & as "$3" "$4" >"$WORK/second" 2>&1 &
  wait
}
out() { cat "$WORK/first" "$WORK/second"; }
check() { if [ "$2" = "$3" ]; then echo "ok - $1"; else echo "not ok - $1 (expected $3, got $2)"; out; exit 1; fi; }
owners() { run -c "select count(*) from public.workspace_members where workspace_id = $1 and role = 'owner'"; }
delete_account() { echo "select 'deleted=' || (public.delete_account('$1', true)->>'deleted')"; }
delete_workspace() { echo "select 'cancel=' || (public.delete_workspace($1, '$2', 'Race $SUFFIX', true, true)->>'cancel_cleanup_id' is not null)"; }
jobs_for() { run -c "select count(*) from private.pending_cleanup where payload->>'subscription_id' = '$1'"; }

A="$(user)"; B="$(user)"; W="$(workspace "$A" "$B")"
both - "$(delete_account "$A")" - "$(delete_account "$B")"
check "both owners delete their account: one goes" "$(out | grep -c '^deleted=true$')" 1
check "both owners delete their account: the other is told why" "$(out | grep -c '^deleted=false$')" 1
check "both owners delete their account: one owner is left" "$(owners "$W")" 1

A="$(user)"; B="$(user)"; W="$(workspace "$A" "$B")"
both "$A" "select * from public.leave_workspace($W)" - "$(delete_account "$B")"
check "one leaves, one deletes the account: one owner is left" "$(owners "$W")" 1

A="$(user)"; B="$(user)"; W="$(workspace "$A" "$B")"
both - "$(delete_workspace "$W" "$A")" - "$(delete_workspace "$W" "$B")"
check "two owners delete one workspace: it works once" "$(out | grep -c '^done$')" 1
check "two owners delete one workspace: the other finds nothing" "$(out | grep -c 'ERROR:  P0002: workspace not found')" 1

for round in 1 2 3; do
  A="$(user)"; W="$(workspace "$A")"; V="$(workspace "$A")"; SUB="sub_race_${SUFFIX}_two_$round"
  billing "$W" "$A" "$SUB"; billing "$V" "$A"
  both - "$(delete_workspace "$W" "$A")" - "$(delete_workspace "$V" "$A")"
  check "deleting two workspaces at once, round $round: both go" "$(out | grep -c '^done$')" 2
  check "deleting two workspaces at once, round $round: the plan is cancelled once" "$(jobs_for "$SUB")" 1
done

for other in yes no; do
  A="$(user)"; W="$(workspace "$A")"; SUB="sub_race_${SUFFIX}_event_$other"
  billing "$W" "$A" "$SUB"
  if [ "$other" = yes ]; then billing "$(workspace "$A")" "$A"; fi
  both - "$(delete_workspace "$W" "$A")" - "select 'event=' || public.apply_billing_event(p_event_id => 'evt_race_${SUFFIX}_$other',
    p_event_type => 'subscription.renewed', p_event_at => now(), p_expected_product_id => 'pdt_x', p_subscription_id => '$SUB',
    p_customer_id => 'cus_$SUB', p_product_id => 'pdt_x', p_status => 'active', p_cancel_at_period_end => false,
    p_next_billing_at => now() + interval '50 days')"
  check "a renewal meanwhile (another workspace: $other): both finish" "$(out | grep -c '^done$')" 2
  check "a renewal meanwhile (another workspace: $other): the event is understood" "$(out | grep -Ec '^event=(applied|ignored)$')" 1
  check "a renewal meanwhile (another workspace: $other): the plan is in one place" \
    "$(run -c "select (select count(*) from public.workspace_billing where dodo_subscription_id = '$SUB') || '+' || (select count(*) from private.pending_cleanup where payload->>'subscription_id' = '$SUB')")" \
    "$([ "$other" = yes ] && echo '1+0' || echo '0+1')"
done

# Whoever starts first gets a head start, so both orders really happen.
for kind in account workspace; do for first in deletion payment; do for round in 1 2 3; do
  A="$(user)"; B="$(user)"; W="$(workspace "$A" "$B")"; KEY="${kind}_${first}_$round"
  SUB="sub_race_${SUFFIX}_$KEY"; NONCE="$SUFFIX-$kind-$first-$round"
  billing "$W" "$A"
  run -c "insert into private.billing_checkout_nonces (nonce_hash, workspace_id, user_id) values (encode(extensions.digest('$NONCE', 'sha256'), 'hex'), $W, '$A')"
  if [ "$kind" = account ]; then DELETION="$(delete_account "$A")"; else DELETION="$(delete_workspace "$W" "$A")"; fi
  PAYMENT="select 'event=' || public.apply_billing_event(p_event_id => 'evt_race_${SUFFIX}_$KEY',
    p_event_type => 'subscription.active', p_event_at => now(), p_expected_product_id => 'pdt_x', p_subscription_id => '$SUB',
    p_customer_id => 'cus_$SUB', p_product_id => 'pdt_x', p_status => 'active', p_cancel_at_period_end => false,
    p_workspace_id => $W, p_next_billing_at => now() + interval '30 days', p_checkout_nonce => '$NONCE')"
  if [ "$first" = deletion ]; then ONE="$DELETION"; TWO="$PAYMENT"; else ONE="$PAYMENT"; TWO="$DELETION"; fi
  # Round 3 starts both at once.
  as - "$ONE" >"$WORK/first" 2>&1 & if [ "$round" != 3 ]; then sleep 0.15; fi
  as - "$TWO" >"$WORK/second" 2>&1 & wait
  check "a first payment and the $kind, $first first, round $round: no deadlock" "$(out | grep -c '40P01' || true)" 0
  check "a first payment and the $kind, $first first, round $round: attached or cancelled" \
    "$(run -c "select (select count(*) from public.workspace_billing where dodo_subscription_id = '$SUB') + (select count(*) from private.pending_cleanup where payload->>'subscription_id' = '$SUB')")" 1
done; done; done

JOB="$(run -c "insert into private.pending_cleanup (kind, payload) values ('dodo_cancel', '{\"subscription_id\": \"sub_race_${SUFFIX}_job\"}') returning id")"
both - "select 'claimed=' || id from public.claim_pending_cleanup(array[$JOB]::bigint[])" - "select 'claimed=' || id from public.claim_pending_cleanup(array[$JOB]::bigint[])"
check "two workers, one job: one gets it" "$(out | grep -c "^claimed=$JOB$")" 1
