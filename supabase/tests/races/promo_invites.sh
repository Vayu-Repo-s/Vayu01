#!/usr/bin/env bash
# Two-session races for promo invites, which a single pgTAP transaction can't
# show. LOCAL Docker database only.
#   1. eight users on one invite for three: exactly three get the free year;
#   2. one user, eight tries at once, on two invites: one free year, one use;
#   3. a revocation during a redemption: the invite ends revoked, uses in limit;
#   4. twenty wrong codes at once from one visitor: ten are answered.
# Uses its own random users and deletes everything it made, also on failure.
set -euo pipefail

DB="${SUPABASE_DB_CONTAINER:-supabase_db_vayu_performance.tracker}"
run() { docker exec -i "$DB" psql -U postgres -d postgres -X -At -q -v ON_ERROR_STOP=1 "$@"; }

SUFFIX="$(openssl rand -hex 6)"
WORK="$(mktemp -d)"
USERS="select id from auth.users where email like 'race-$SUFFIX-%@example.test'"

cleanup() {
  run >/dev/null <<SQL
delete from public.workspaces where created_by in ($USERS);
delete from private.user_trial_claims where user_id in ($USERS);
delete from private.promo_invites where label = 'race-$SUFFIX';
delete from private.promo_code_attempts where client_key = 'race-$SUFFIX';
delete from auth.users where id in ($USERS);
SQL
  rm -rf "$WORK"
}
trap cleanup EXIT

run -c "insert into auth.users (id, email, email_confirmed_at)
  select gen_random_uuid(), 'race-$SUFFIX-' || n || '@example.test', now() from generate_series(1, 10) n"
for invite in "three 3" "one-a 1" "one-b 8" "stop 5"; do
  read -r name uses <<<"$invite"
  run -c "select id from public.create_promo_invite('race-$SUFFIX-$name', 'race-$SUFFIX', 365, $uses)" >/dev/null
done

# redeem USER_ID INVITE
redeem() {
  run <<SQL
begin;
set local role service_role;
select 'created ' || workspace_id from public.create_self_serve_workspace('$1', 'Race', 'race-$SUFFIX-$2');
select pg_sleep(0.3) \\g /dev/null
commit;
SQL
}
user() { run -c "select id from auth.users where email = 'race-$SUFFIX-$1@example.test'"; }
invite() { run -c "select $2 from private.promo_invites where code_hash = private.promo_code_hash('race-$SUFFIX-$1')"; }
check() { if [ "$2" = "$3" ]; then echo "ok - $1"; else echo "not ok - $1 (expected $3, got $2)"; exit 1; fi; }
# lines PATTERN FILES...
lines() { local pattern="$1"; shift; cat "$@" | grep -c "$pattern" || true; }

for i in 1 2 3 4 5 6 7 8; do U[i]="$(user "$i")"; done
for i in 1 2 3 4 5 6 7 8; do redeem "${U[i]}" three >"$WORK/many.$i" 2>&1 & done
wait
check "three of eight users get the free year" "$(lines '^created' "$WORK"/many.*)" 3
check "the other five hear that it is used up" "$(lines 'this promo code can.t be used' "$WORK"/many.*)" 5
check "the invite counts three uses" "$(invite three uses_count)" 3
check "the refused users keep their right to a trial" \
  "$(run -c "select count(*) from private.user_trial_claims where user_id in ($USERS)")" 3

NINE="$(user 9)"
for i in 1 2 3 4 5 6 7 8; do
  if [ $((i % 2)) = 0 ]; then name=one-a; else name=one-b; fi
  redeem "$NINE" "$name" >"$WORK/same.$i" 2>&1 &
done
wait
check "one user gets one free year out of eight tries" "$(lines '^created' "$WORK"/same.*)" 1
check "the other tries are refused" "$(lines 'already had its free period' "$WORK"/same.*)" 7
check "only one use is counted" "$(($(invite one-a uses_count) + $(invite one-b uses_count)))" 1
check "and one workspace exists" "$(run -c "select count(*) from public.workspaces where created_by = '$NINE'")" 1

STOP="$(invite stop id)" TEN="$(user 10)"
redeem "$TEN" stop >"$WORK/redeem" 2>&1 &
run -c "select public.revoke_promo_invite($STOP)" >"$WORK/revoke" 2>&1 &
wait
check "the revocation holds" "$(invite stop 'private.promo_invite_status(promo_invites)')" revoked
check "a use is counted only when it was given" "$(invite stop uses_count)" "$(lines '^created' "$WORK/redeem")"

for i in $(seq 1 20); do
  run -c "select reason from public.preview_promo_invite('race-wrong-$i', 'race-$SUFFIX')" >"$WORK/guess.$i" 2>&1 &
done
wait
check "ten wrong codes are answered" "$(lines '^invalid$' "$WORK"/guess.*)" 10
check "the rest are held back" "$(lines '^throttled$' "$WORK"/guess.*)" 10
