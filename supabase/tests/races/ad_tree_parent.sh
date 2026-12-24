#!/usr/bin/env bash
# Two-session races for the ad tree's parent guard (Migration 15), which a
# single pgTAP transaction can't show. LOCAL Docker database only.
# At each level the second writer starts before the first commits, so it can't
# see the first one's row and has to wait for it:
#   1. a writer with another parent is refused and the first parent stays;
#   2. a writer with the same parent succeeds.
# Uses its own workspace and deletes everything it made, also on failure.
set -euo pipefail

DB="${SUPABASE_DB_CONTAINER:-supabase_db_vayu_performance.tracker}"
run() { docker exec -i "$DB" psql -U postgres -d postgres -X -At -q -v ON_ERROR_STOP=1 -v VERBOSITY=verbose "$@"; }

WS=""
WORK="$(mktemp -d)"
cleanup() {
  if [ -n "$WS" ]; then run -c "delete from public.workspaces where id = $WS" >/dev/null; fi
  rm -rf "$WORK"
}
trap cleanup EXIT

WS="$(run -c "insert into public.workspaces (name) values ('Race $(openssl rand -hex 6)') returning id")"
connection() { run -c "insert into public.meta_connections (workspace_id, ad_account_id) values ($WS, '$1') returning id"; }
campaign() { run -c "insert into public.campaigns (workspace_id, connection_id, meta_campaign_id, name) values ($WS, $1, '$2', 'C') returning id"; }
ad_set() { run -c "insert into public.ad_sets (workspace_id, campaign_id, meta_adset_id, name) values ($WS, $1, '$2', 'S') returning id"; }

A="$(connection act_1)"; B="$(connection act_2)"
CA="$(campaign "$A" 1)"; CB="$(campaign "$B" 2)"
SA="$(ad_set "$CA" 11)"; SB="$(ad_set "$CB" 22)"

# The upserts the importer sends: META_ID PARENT NAME. An ad's parent is "campaign, ad set".
upsert_campaign() { echo "insert into public.campaigns (workspace_id, connection_id, meta_campaign_id, name) values ($WS, $2, '$1', '$3')
  on conflict (workspace_id, meta_campaign_id) do update set connection_id = excluded.connection_id, name = excluded.name;"; }
upsert_ad_set() { echo "insert into public.ad_sets (workspace_id, campaign_id, meta_adset_id, name) values ($WS, $2, '$1', '$3')
  on conflict (workspace_id, meta_adset_id) do update set campaign_id = excluded.campaign_id, name = excluded.name;"; }
upsert_ad() { echo "insert into public.ads (workspace_id, campaign_id, ad_set_id, meta_ad_id, name) values ($WS, $2, '$1', '$3')
  on conflict (workspace_id, meta_ad_id) do update set campaign_id = excluded.campaign_id, ad_set_id = excluded.ad_set_id, name = excluded.name;"; }

# write SECONDS SQL: run it as service_role, hold the transaction open, commit.
write() {
  run <<SQL
begin;
set local role service_role;
$2
select 'saved';
select pg_sleep($1) \\g /dev/null
commit;
SQL
}
check() { if [ "$2" = "$3" ]; then echo "ok - $1"; else echo "not ok - $1 (expected $3, got $2)"; exit 1; fi; }

# race LEVEL TABLE ID_COLUMN PARENT_COLUMN FIRST_PARENT OTHER_PARENT
race() {
  local level="$1" where="from public.$2 where workspace_id = $WS and $3" started
  write 1 "$("upsert_$level" 901 "$5" first)" >"$WORK/first" 2>&1 & sleep 0.4
  started="$(run -c "select count(*) $where = '901'")"
  write 0 "$("upsert_$level" 901 "$6" second)" >"$WORK/second" 2>&1 || true
  wait
  check "$level: the second writer started before the first committed" "$started" 0
  check "$level: the first writer wins, the other parent is refused" \
    "$(grep -c '^saved' "$WORK/first")/$(grep -c '23514' "$WORK/second")/$(grep -c 'ad_parent_immutable' "$WORK/second")" 1/1/1
  check "$level: the first parent and name stay" "$(run -c "select $4 || ':' || name $where = '901'")" "${5##*, }:first"

  write 1 "$("upsert_$level" 902 "$5" first)" >"$WORK/first" 2>&1 & sleep 0.4
  write 0 "$("upsert_$level" 902 "$5" second)" >"$WORK/second" 2>&1 || true
  wait
  check "$level: both same-parent writers succeed" "$(cat "$WORK/first" "$WORK/second" | grep -c '^saved')" 2
  check "$level: the later same-parent write is kept" "$(run -c "select $4 || ':' || name $where = '902'")" "${5##*, }:second"
}

race campaign campaigns meta_campaign_id connection_id "$A" "$B"
race ad_set ad_sets meta_adset_id campaign_id "$CA" "$CB"
race ad ads meta_ad_id ad_set_id "$CA, $SA" "$CB, $SB"
