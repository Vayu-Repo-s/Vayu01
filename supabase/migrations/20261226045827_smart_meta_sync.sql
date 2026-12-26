-- Migration 31: Smart Meta Sync.
--
--   1. workspace_settings.meta_sync_days: how many calendar days, today
--      included, a Meta sync keeps up to date (1 to 365, default 7). The
--      existing Owner/Admin row policies cover it.
--   2. meta_synced_days: which days of an ad account were already read from
--      Meta, so a wider window only fetches the days that are missing. A day
--      without any ad is recorded too. CSV imports never write here.
--   3. Days covered by past successful Insights runs are filled in, so
--      accounts that already sync don't read them all again.

-- ---------------------------------------------------------------------------
-- 1. The sync window
-- ---------------------------------------------------------------------------
alter table public.workspace_settings
  add column meta_sync_days integer not null default 7,
  add constraint workspace_settings_meta_sync_days_range check (meta_sync_days between 1 and 365);

comment on column public.workspace_settings.meta_sync_days is
  'Calendar days, today included, that a Meta sync covers, in the ad account''s time zone.';

-- ---------------------------------------------------------------------------
-- 2. The ledger
-- ---------------------------------------------------------------------------
-- The primary key also serves the foreign key's cascade and every read
-- (one connection, a range of days).
create table public.meta_synced_days (
  connection_id        bigint not null,
  workspace_id         bigint not null,
  metric_date          date not null,
  synced_at            timestamptz not null default now(),
  purchase_action_type text not null,
  primary key (connection_id, metric_date),
  foreign key (connection_id, workspace_id)
    references public.meta_connections (id, workspace_id) on delete cascade
);

comment on table public.meta_synced_days is
  'One row per day read from Meta for a connection, also when the day had no ads. Written only by the server (service_role): a sync adds days, a CSV import removes the days it overwrites.';
comment on column public.meta_synced_days.metric_date is
  'Calendar day in the ad account''s time zone.';
comment on column public.meta_synced_days.synced_at is
  'When the last read of this day started.';
comment on column public.meta_synced_days.purchase_action_type is
  'workspace_settings.purchase_action_type used for that read. After the setting changes the stored purchases are of the old type, so the day counts as missing.';

alter table public.meta_synced_days enable row level security;
revoke all on public.meta_synced_days from public, anon, authenticated;
grant select on public.meta_synced_days to authenticated;
grant select, insert, update, delete on public.meta_synced_days to service_role;

create policy meta_synced_days_select on public.meta_synced_days
  for select to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));

-- ---------------------------------------------------------------------------
-- 3. Days that past syncs already read
-- ---------------------------------------------------------------------------
-- synced_at is when the latest run over the day started, not now(): a day
-- read before its conversions settled must still be refreshed.
insert into public.meta_synced_days (connection_id, workspace_id, metric_date, synced_at, purchase_action_type)
select r.connection_id, r.workspace_id, d.day::date, max(r.started_at), ws.purchase_action_type
  from public.sync_runs r
  join public.workspace_settings ws on ws.workspace_id = r.workspace_id
 cross join lateral generate_series(r.date_from::timestamp, r.date_to::timestamp, interval '1 day') as d(day)
 where r.status = 'succeeded'
   and r.kind in ('insights_hot', 'insights_backfill')
   and r.date_from is not null
   and r.date_to is not null
 group by r.connection_id, r.workspace_id, d.day, ws.purchase_action_type;
