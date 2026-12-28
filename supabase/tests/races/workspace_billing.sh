#!/usr/bin/env bash
# Two-session races for workspace billing, which a single pgTAP transaction
# can't show. LOCAL Docker database only.
#   1. eight concurrent self-serve creations give exactly one Free workspace;
#   2. eight concurrent deliveries of one webhook event apply it once;
#   3. two subscriptions activating at once: one is taken on, one is reported;
#   4. two subscriptions with one checkout nonce: it is used once;
#   5. a subscription's end and late start arriving together: no access is left.
# Uses its own random user and deletes everything it made, also on failure.
set -euo pipefail

DB="${SUPABASE_DB_CONTAINER:-supabase_db_vayu_performance.tracker}"
run() { docker exec -i "$DB" psql -U postgres -d postgres -X -At -q -v ON_ERROR_STOP=1 "$@"; }

SUFFIX="$(openssl rand -hex 6)"
USER_ID="$(run -c 'select gen_random_uuid()')"
WORK="$(mktemp -d)"

cleanup() {
  run >/dev/null <<SQL
-- A used checkout isn't kept in private.abandoned_checkouts.
update private.billing_checkout_nonces set consumed_at = now() where user_id = '$USER_ID' and consumed_at is null;
delete from public.workspaces where created_by = '$USER_ID';
delete from private.user_trial_claims where user_id = '$USER_ID';
delete from private.billing_webhook_events where event_id like 'race-$SUFFIX-%';
delete from private.billing_ended_subscriptions where subscription_id like 'race-$SUFFIX-%';
delete from auth.users where id = '$USER_ID';
SQL
  rm -rf "$WORK"
}
trap cleanup EXIT

run -c "insert into auth.users (id, email, email_confirmed_at) values ('$USER_ID', 'race-$SUFFIX@example.test', now())"

create() {
  run <<SQL
begin;
set local role service_role;
select 'created ' || workspace_id from public.create_self_serve_workspace('$USER_ID', 'Race');
select pg_sleep(0.3) \\g /dev/null
commit;
SQL
}
nonce() { run -c "select public.create_billing_checkout_nonce($1, '$USER_ID')"; }
# event ID SUBSCRIPTION WORKSPACE NONCE [STATUS]
event() {
  run <<SQL
begin;
set local role service_role;
select public.apply_billing_event('race-$SUFFIX-$1', 'subscription.active', now(), 'pdt',
  'race-$SUFFIX-$2', 'cus', 'pdt', '${5:-active}', false, $3, now() + interval '30 days', null, '$4');
select pg_sleep(0.3) \\g /dev/null
commit;
SQL
}
check() { if [ "$2" = "$3" ]; then echo "ok - $1"; else echo "not ok - $1 (expected $3, got $2)"; exit 1; fi; }

for i in 1 2 3 4 5 6 7 8; do create >"$WORK/create.$i" 2>&1 & done
wait
check "only one Free creation succeeds" "$(cat "$WORK"/create.* | grep -c '^created')" 1
check "none has a trial" "$(run -c "select count(*) from public.workspace_billing where billing_owner_id = '$USER_ID' and trial_ends_at is not null")" 0

check "seven refusals" "$(cat "$WORK"/create.* | grep -c "subscribe before adding")" 7
WS="$(run -c "select workspace_id from public.workspace_billing where billing_owner_id = '$USER_ID'")"
NONCE="$(nonce "$WS")"
for i in 1 2 3 4 5 6 7 8; do event same s1 "$WS" "$NONCE" >"$WORK/event.$i" 2>&1 & done
wait
check "one delivery is applied" "$(cat "$WORK"/event.* | grep -c '^applied')" 1
check "the other seven are duplicates" "$(cat "$WORK"/event.* | grep -c '^duplicate$')" 7

for i in 1 2 3; do create >/dev/null; done
other() { run -c "select workspace_id from public.workspace_billing where billing_owner_id = '$USER_ID' and workspace_id <> $WS order by 1 limit 1 offset $1"; }
OTHER="$(other 0)" N1="$(nonce "$OTHER")" N2="$(nonce "$OTHER")"
event x s2 "$OTHER" "$N1" >"$WORK/first" 2>&1 & event y s3 "$OTHER" "$N2" >"$WORK/second" 2>&1 &
wait
check "of two subscriptions one is taken on and one reported" \
  "$(cat "$WORK/first" "$WORK/second" | sort | paste -sd/ -)" "applied/duplicate_subscription"

OTHER="$(other 1)" N1="$(nonce "$OTHER")"
event n1 s4 "$OTHER" "$N1" >"$WORK/first" 2>&1 & event n2 s5 "$OTHER" "$N1" >"$WORK/second" 2>&1 &
wait
check "one nonce attaches one subscription" \
  "$(cat "$WORK/first" "$WORK/second" | sort | paste -sd/ -)" "applied/invalid_nonce"

OTHER="$(other 2)" N1="$(nonce "$OTHER")"
event o1 s6 "$OTHER" "$N1" >"$WORK/first" 2>&1 & event o2 s6 "$OTHER" "$N1" cancelled >"$WORK/second" 2>&1 &
wait
check "both events are handled" "$(cat "$WORK/first" "$WORK/second" | grep -Ec '^(applied|ignored|stale)$')" 2
check "an end and a start together leave no plan" \
  "$(run -c "select count(*) from public.workspace_billing where workspace_id = $OTHER and status = 'active'")" 0
