#!/usr/bin/env bash
# Two-session races for the last-owner rule, which a single pgTAP transaction
# can't show. LOCAL Docker database only. Each round starts with two owners:
#   1. each removes the other through remove_workspace_member;
#   2. both rows are deleted directly;
#   3. both are demoted directly;
#   4. one is deleted while the other is demoted.
# One of the two always fails and one owner is left.
# Uses its own random users and workspaces and deletes them, also on failure.
set -euo pipefail

DB="${SUPABASE_DB_CONTAINER:-supabase_db_vayu_performance.tracker}"
run() { docker exec -i "$DB" psql -U postgres -d postgres -X -At -q -v ON_ERROR_STOP=1 -v VERBOSITY=verbose "$@"; }

SUFFIX="$(openssl rand -hex 6)"
A="$(run -c 'select gen_random_uuid()')"
B="$(run -c 'select gen_random_uuid()')"
WORK="$(mktemp -d)"

cleanup() {
  run >/dev/null <<SQL
delete from public.workspaces where created_by = '$A';
delete from auth.users where id in ('$A', '$B');
SQL
  rm -rf "$WORK"
}
trap cleanup EXIT

run -c "insert into auth.users (id, email, email_confirmed_at) values
  ('$A', 'race-a-$SUFFIX@example.test', now()), ('$B', 'race-b-$SUFFIX@example.test', now())"

two_owners() {
  local id
  id="$(run -c "insert into public.workspaces (name, created_by) values ('Race', '$A') returning id")"
  run -c "insert into public.workspace_members (workspace_id, user_id, role) values ($id, '$A', 'owner'), ($id, '$B', 'owner')"
  echo "$id"
}
# Runs a statement as a signed-in user, then keeps the transaction open.
as() {
  run <<SQL
begin;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"$1","role":"authenticated"}', true) \\g /dev/null
$2 \\g /dev/null
select pg_sleep(0.4) \\g /dev/null
commit;
\\echo done
SQL
}
check() { if [ "$2" = "$3" ]; then echo "ok - $1"; else echo "not ok - $1 (expected $3, got $2)"; cat "$WORK"/*; exit 1; fi; }
# race NAME WORKSPACE USER_1 STATEMENT_1 USER_2 STATEMENT_2 ERROR
race() {
  as "$3" "$4" >"$WORK/first" 2>&1 & as "$5" "$6" >"$WORK/second" 2>&1 &
  wait
  check "$1: one succeeds" "$(cat "$WORK/first" "$WORK/second" | grep -c '^done$')" 1
  check "$1: the other is refused" "$(cat "$WORK/first" "$WORK/second" | grep -Ec "$7")" 1
  check "$1: one owner is left" "$(run -c "select count(*) from public.workspace_members where workspace_id = $2 and role = 'owner'")" 1
}

LAST='ERROR:  23514: a workspace needs at least one owner'
W="$(two_owners)"
# The slower caller is no longer an owner once the first one commits.
race "removing each other" "$W" \
  "$A" "select * from public.remove_workspace_member($W, '$B')" \
  "$B" "select * from public.remove_workspace_member($W, '$A')" 'ERROR:  P0002: (workspace|member) not found'

W="$(two_owners)"
race "deleting both" "$W" \
  "$A" "delete from public.workspace_members where workspace_id = $W and user_id = '$A'" \
  "$B" "delete from public.workspace_members where workspace_id = $W and user_id = '$B'" "$LAST"

W="$(two_owners)"
race "demoting both" "$W" \
  "$A" "update public.workspace_members set role = 'editor' where workspace_id = $W and user_id = '$A'" \
  "$B" "update public.workspace_members set role = 'editor' where workspace_id = $W and user_id = '$B'" "$LAST"

W="$(two_owners)"
race "deleting one, demoting the other" "$W" \
  "$A" "delete from public.workspace_members where workspace_id = $W and user_id = '$A'" \
  "$B" "update public.workspace_members set role = 'admin' where workspace_id = $W and user_id = '$B'" "$LAST"
