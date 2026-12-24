-- =============================================================================
-- Migration 1: core schema
--   workspaces + members + settings, Meta connection + sync tables,
--   editors / products / editor_ad_links (+ audit), the resolved
--   ad_editor_assignments view, Vault token helpers, RLS, and Realtime auth.
--
-- Briefs / revisions (Operations tracking) come in Migration 2.
--
-- RLS notes
--   * RLS is ENABLED on every table but NOT FORCED. FORCE only affects the
--     table owner (postgres, which already has BYPASSRLS), and forcing tables
--     that the SECURITY DEFINER helpers below read would make the membership
--     policies re-evaluate inside those helpers and recurse. service_role
--     bypasses RLS either way.
--   * Financial privacy (docs/evaluation-rules.md §5): editors get NO direct
--     read access to ad_daily_metrics, sync_runs, meta_connections, campaigns,
--     ad_sets, products or workspace_settings. They will read their own
--     non-financial scores through a dedicated SECURITY DEFINER RPC (later).
--   * Every auth.uid() / helper call in a policy is wrapped in (select ...)
--     so Postgres evaluates it once per statement, not once per row.
--   * Audit-actor columns (created_by, assigned_by, ...) are plain uuids with
--     no FK, so deleting an auth user never fails on or rewrites history.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Private schema for SECURITY DEFINER helpers (not exposed through the API)
-- -----------------------------------------------------------------------------
create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Enums (small, stable sets)
-- -----------------------------------------------------------------------------
create type public.workspace_role as enum ('owner', 'admin', 'editor');
create type public.editor_role as enum ('full', 'hook', 'body', 'cta');
create type public.link_scope as enum ('campaign', 'ad_set', 'ad');
create type public.sync_status as enum ('never_synced', 'syncing', 'ok', 'delayed', 'error');
create type public.sync_run_kind as enum ('tree', 'insights_hot', 'insights_backfill');
create type public.sync_run_status as enum ('running', 'succeeded', 'failed', 'throttled');

-- -----------------------------------------------------------------------------
-- Shared trigger: updated_at
-- -----------------------------------------------------------------------------
create function private.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- =============================================================================
-- Workspaces & membership
-- =============================================================================
create table public.workspaces (
  id          bigint generated always as identity primary key,
  name        text not null check (char_length(btrim(name)) between 1 and 120),
  created_by  uuid,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create trigger workspaces_set_updated_at
  before update on public.workspaces
  for each row execute function private.set_updated_at();

create table public.workspace_members (
  workspace_id bigint not null references public.workspaces (id) on delete cascade,
  user_id      uuid   not null references auth.users (id) on delete cascade,
  role         public.workspace_role not null,
  created_at   timestamptz not null default now(),
  primary key (workspace_id, user_id)
);
-- PK covers workspace_id lookups; user_id drives every RLS helper.
create index workspace_members_user_id_idx on public.workspace_members (user_id, workspace_id);

-- -----------------------------------------------------------------------------
-- RLS helper functions. SECURITY DEFINER + owned by postgres (BYPASSRLS), so
-- they read workspace_members / editors without re-entering those policies.
-- -----------------------------------------------------------------------------
create function private.user_workspace_ids()
returns setof bigint
language sql
stable
security definer
set search_path = ''
as $$
  select m.workspace_id
  from public.workspace_members m
  where m.user_id = (select auth.uid());
$$;

create function private.workspace_ids_with_role(p_roles public.workspace_role[])
returns setof bigint
language sql
stable
security definer
set search_path = ''
as $$
  select m.workspace_id
  from public.workspace_members m
  where m.user_id = (select auth.uid())
    and m.role = any (p_roles);
$$;

create function private.has_workspace_role(p_workspace_id bigint, p_roles public.workspace_role[])
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.workspace_members m
    where m.workspace_id = p_workspace_id
      and m.user_id = (select auth.uid())
      and m.role = any (p_roles)
  );
$$;

-- =============================================================================
-- Workspace settings (one row per workspace; §7 starter defaults)
-- =============================================================================
create table public.workspace_settings (
  workspace_id bigint primary key references public.workspaces (id) on delete cascade,

  -- Meta data rules
  purchase_action_type text not null default 'omni_purchase'
    check (purchase_action_type in ('omni_purchase', 'offsite_conversion.fb_pixel_purchase')),
  attribution_setting  text not null default 'unified_adset'
    check (char_length(attribution_setting) between 1 and 64),
  attribution_settling_days integer not null default 7
    check (attribution_settling_days between 0 and 28),

  -- Win rule
  win_unit_mode text not null default 'unique_video_id'
    check (win_unit_mode in ('unique_video_id', 'ad_id')),
  win_rule      text not null default 'roas'
    check (win_rule in ('roas', 'cpa', 'min_purchases')),
  target_cpa            numeric(18,4) check (target_cpa > 0),
  min_purchases_for_win integer       check (min_purchases_for_win > 0),

  -- Sample-size gates
  min_spend_qualified           numeric(18,4) not null default 100  check (min_spend_qualified >= 0),
  min_impressions_hook          integer       not null default 1000 check (min_impressions_hook >= 0),
  min_3s_views_hold             integer       not null default 300  check (min_3s_views_hold >= 0),
  min_qualified_videos_for_tier integer       not null default 5    check (min_qualified_videos_for_tier >= 0),

  -- Creative targets (all are score denominators, so > 0)
  breakeven_roas          numeric(10,4) not null default 1.5 check (breakeven_roas > 0),
  target_roas             numeric(10,4) not null default 2.5 check (target_roas > 0),
  target_hook_rate_pct    numeric(6,3)  not null default 30  check (target_hook_rate_pct > 0),
  target_hold_rate_pct    numeric(6,3)  not null default 25  check (target_hold_rate_pct > 0),
  target_outbound_ctr_pct numeric(6,3)  not null default 1.0 check (target_outbound_ctr_pct > 0),
  target_win_rate_pct     numeric(6,3)  not null default 30  check (target_win_rate_pct > 0),

  -- Operations targets (lower is better; inverse scores divide by actual)
  target_avg_revisions  numeric(6,3) not null default 1.5 check (target_avg_revisions > 0),
  target_response_hours numeric(8,3) not null default 2   check (target_response_hours > 0),
  target_creation_hours numeric(8,3) not null default 24  check (target_creation_hours > 0),
  target_revision_hours numeric(8,3) not null default 6   check (target_revision_hours > 0),

  -- Creative Score weights (§2.3)
  w_creative_roas         numeric(4,3) not null default 0.35 check (w_creative_roas between 0 and 1),
  w_creative_win_rate     numeric(4,3) not null default 0.25 check (w_creative_win_rate between 0 and 1),
  w_creative_hook_rate    numeric(4,3) not null default 0.15 check (w_creative_hook_rate between 0 and 1),
  w_creative_hold_rate    numeric(4,3) not null default 0.15 check (w_creative_hold_rate between 0 and 1),
  w_creative_outbound_ctr numeric(4,3) not null default 0.10 check (w_creative_outbound_ctr between 0 and 1),

  -- Operations Score weights (§3.3)
  w_ops_creation_time numeric(4,3) not null default 0.35 check (w_ops_creation_time between 0 and 1),
  w_ops_revisions     numeric(4,3) not null default 0.30 check (w_ops_revisions between 0 and 1),
  w_ops_revision_time numeric(4,3) not null default 0.20 check (w_ops_revision_time between 0 and 1),
  w_ops_response_time numeric(4,3) not null default 0.15 check (w_ops_response_time between 0 and 1),

  -- Overall score + matrix + tiers (§4)
  creative_weight      numeric(4,3) not null default 0.70 check (creative_weight between 0 and 1),
  operations_weight    numeric(4,3) not null default 0.30 check (operations_weight between 0 and 1),
  matrix_split_score   numeric(5,2) not null default 70 check (matrix_split_score between 0 and 100),
  tier_excellent_score numeric(5,2) not null default 80 check (tier_excellent_score between 0 and 100),
  tier_strong_score    numeric(5,2) not null default 65 check (tier_strong_score between 0 and 100),

  updated_at timestamptz not null default now(),
  updated_by uuid,

  constraint workspace_settings_creative_weights_sum check (
    w_creative_roas + w_creative_win_rate + w_creative_hook_rate
      + w_creative_hold_rate + w_creative_outbound_ctr = 1
  ),
  constraint workspace_settings_ops_weights_sum check (
    w_ops_creation_time + w_ops_revisions + w_ops_revision_time + w_ops_response_time = 1
  ),
  constraint workspace_settings_overall_weights_sum check (
    creative_weight + operations_weight = 1
  ),
  constraint workspace_settings_tier_order check (tier_excellent_score >= tier_strong_score),
  constraint workspace_settings_roas_order check (target_roas >= breakeven_roas),
  constraint workspace_settings_win_rule_inputs check (
    (win_rule <> 'cpa' or target_cpa is not null)
    and (win_rule <> 'min_purchases' or min_purchases_for_win is not null)
  )
);

create function private.workspace_settings_touch()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  new.updated_by := coalesce((select auth.uid()), new.updated_by);
  return new;
end;
$$;

create trigger workspace_settings_touch
  before update on public.workspace_settings
  for each row execute function private.workspace_settings_touch();

-- Every workspace gets its settings row with the starter defaults.
create function private.create_workspace_settings()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.workspace_settings (workspace_id) values (new.id);
  return new;
end;
$$;

create trigger workspaces_create_settings
  after insert on public.workspaces
  for each row execute function private.create_workspace_settings();

-- =============================================================================
-- Meta connection + sync bookkeeping (one currency per connection)
-- =============================================================================
create table public.meta_connections (
  id            bigint generated always as identity primary key,
  workspace_id  bigint not null references public.workspaces (id) on delete cascade,
  ad_account_id text   not null check (ad_account_id ~ '^act_[0-9]+$'),
  display_name  text check (char_length(display_name) <= 200),
  currency      text check (currency ~ '^[A-Z]{3}$'),       -- filled by first sync if not given
  timezone_name text check (char_length(timezone_name) <= 64),

  -- Token lives in Supabase Vault; this is only the secret's id.
  access_token_secret_id uuid,
  token_expires_at       timestamptz,

  status                  public.sync_status not null default 'never_synced',
  last_synced_at          timestamptz,
  last_sync_error         text,
  next_sync_allowed_at    timestamptz,   -- rate-limit backoff
  last_manual_sync_at     timestamptz,   -- "Sync now" 5-minute cooldown

  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  unique (workspace_id, ad_account_id),
  unique (id, workspace_id)
);

create trigger meta_connections_set_updated_at
  before update on public.meta_connections
  for each row execute function private.set_updated_at();

create table public.sync_runs (
  id            bigint generated always as identity primary key,
  workspace_id  bigint not null,
  connection_id bigint not null,
  kind          public.sync_run_kind not null,
  status        public.sync_run_status not null default 'running',
  date_from     date,
  date_to       date,
  started_at    timestamptz not null default now(),
  finished_at   timestamptz,
  rows_upserted integer not null default 0 check (rows_upserted >= 0),
  error         text,
  usage_headers jsonb,     -- X-Business-Use-Case-Usage / X-FB-Ads-Insights-Throttle snapshot
  foreign key (connection_id, workspace_id)
    references public.meta_connections (id, workspace_id) on delete cascade,
  check (date_to is null or date_from is null or date_to >= date_from),
  check (finished_at is null or finished_at >= started_at)
);
create index sync_runs_connection_started_idx on public.sync_runs (connection_id, started_at desc);
create index sync_runs_workspace_started_idx  on public.sync_runs (workspace_id, started_at desc);

-- =============================================================================
-- Meta ad tree: campaigns -> ad sets -> ads
-- Composite FKs keep every child in its parent's workspace.
-- =============================================================================
create table public.campaigns (
  id               bigint generated always as identity primary key,
  workspace_id     bigint not null,
  connection_id    bigint not null,
  meta_campaign_id text   not null check (meta_campaign_id ~ '^[0-9]+$'),
  name             text   not null,
  status           text,
  effective_status text,
  objective        text,
  meta_created_at  timestamptz,
  synced_at        timestamptz not null default now(),
  foreign key (connection_id, workspace_id)
    references public.meta_connections (id, workspace_id) on delete cascade,
  unique (workspace_id, meta_campaign_id),
  unique (id, workspace_id)
);
create index campaigns_connection_id_idx on public.campaigns (connection_id);

create table public.ad_sets (
  id               bigint generated always as identity primary key,
  workspace_id     bigint not null,
  campaign_id      bigint not null,
  meta_adset_id    text   not null check (meta_adset_id ~ '^[0-9]+$'),
  name             text   not null,
  status           text,
  effective_status text,
  meta_created_at  timestamptz,
  synced_at        timestamptz not null default now(),
  foreign key (campaign_id, workspace_id)
    references public.campaigns (id, workspace_id) on delete cascade,
  unique (workspace_id, meta_adset_id),
  unique (id, workspace_id),
  unique (id, campaign_id)
);
create index ad_sets_campaign_id_idx on public.ad_sets (campaign_id);

create table public.ads (
  id               bigint generated always as identity primary key,
  workspace_id     bigint not null,
  campaign_id      bigint not null,
  ad_set_id        bigint not null,
  meta_ad_id       text   not null check (meta_ad_id ~ '^[0-9]+$'),
  name             text   not null,
  status           text,
  effective_status text,
  creative_id      text,
  video_id         text,
  thumbnail_url    text,
  video_length_sec numeric(8,2) check (video_length_sec >= 0),
  -- Meta ad diagnostics (strings; unavailable under ~500 impressions)
  quality_ranking         text,
  engagement_rate_ranking text,
  conversion_rate_ranking text,
  meta_created_at  timestamptz,
  synced_at        timestamptz not null default now(),
  -- Win Rate dedup unit (§2.2): the video, or the ad when there is no video.
  creative_unit_key text generated always as (
    coalesce('v:' || video_id, 'a:' || meta_ad_id)
  ) stored,
  foreign key (campaign_id, workspace_id)
    references public.campaigns (id, workspace_id) on delete cascade,
  foreign key (ad_set_id, campaign_id)
    references public.ad_sets (id, campaign_id) on delete cascade,
  unique (workspace_id, meta_ad_id),
  unique (id, workspace_id)
);
create index ads_campaign_id_idx on public.ads (campaign_id);
create index ads_ad_set_id_idx   on public.ads (ad_set_id);
create index ads_workspace_creative_unit_idx on public.ads (workspace_id, creative_unit_key);

-- =============================================================================
-- Daily insights at ad_id + date grain (financial: owner/admin only)
-- =============================================================================
create table public.ad_daily_metrics (
  workspace_id bigint not null,
  ad_id        bigint not null,
  date         date   not null,

  spend          numeric(18,4) not null default 0 check (spend >= 0),
  impressions    bigint not null default 0 check (impressions >= 0),
  reach          bigint not null default 0 check (reach >= 0),
  video_3s_views bigint not null default 0 check (video_3s_views >= 0),
  thruplays      bigint not null default 0 check (thruplays >= 0),
  video_plays    bigint not null default 0 check (video_plays >= 0),
  video_p25_views  bigint not null default 0 check (video_p25_views >= 0),
  video_p50_views  bigint not null default 0 check (video_p50_views >= 0),
  video_p75_views  bigint not null default 0 check (video_p75_views >= 0),
  video_p95_views  bigint not null default 0 check (video_p95_views >= 0),
  video_p100_views bigint not null default 0 check (video_p100_views >= 0),
  -- avg_watch_time x video_plays, so averages can be re-weighted correctly
  watch_time_sec_total numeric(18,3) not null default 0 check (watch_time_sec_total >= 0),
  outbound_clicks    bigint not null default 0 check (outbound_clicks >= 0),
  inline_link_clicks bigint not null default 0 check (inline_link_clicks >= 0),
  landing_page_views bigint not null default 0 check (landing_page_views >= 0),
  add_to_cart        bigint not null default 0 check (add_to_cart >= 0),
  purchases          bigint not null default 0 check (purchases >= 0),
  purchase_value     numeric(18,4) not null default 0 check (purchase_value >= 0),

  -- Raw Meta arrays, kept for audit / re-derivation
  actions       jsonb,
  action_values jsonb,

  synced_at timestamptz not null default now(),

  primary key (ad_id, date),
  foreign key (ad_id, workspace_id)
    references public.ads (id, workspace_id) on delete cascade
);
-- Scoreboard scans: workspace + date range. PK covers per-ad ranges.
create index ad_daily_metrics_workspace_date_idx on public.ad_daily_metrics (workspace_id, date);

-- =============================================================================
-- Editors & products
-- =============================================================================
create table public.editors (
  id           bigint generated always as identity primary key,
  workspace_id bigint not null references public.workspaces (id) on delete cascade,
  user_id      uuid references auth.users (id) on delete set null,  -- null until they get a login
  display_name text   not null check (char_length(btrim(display_name)) between 1 and 120),
  is_active    boolean not null default true,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (workspace_id, user_id),
  unique (id, workspace_id)
);
create index editors_user_id_idx on public.editors (user_id) where user_id is not null;

create trigger editors_set_updated_at
  before update on public.editors
  for each row execute function private.set_updated_at();

create table public.products (
  id           bigint generated always as identity primary key,
  workspace_id bigint not null references public.workspaces (id) on delete cascade,
  name         text   not null check (char_length(btrim(name)) between 1 and 120),
  is_active    boolean not null default true,
  -- Optional per-product overrides of workspace targets (null = use workspace)
  breakeven_roas          numeric(10,4) check (breakeven_roas > 0),
  target_roas             numeric(10,4) check (target_roas > 0),
  target_cpa              numeric(18,4) check (target_cpa > 0),
  target_hook_rate_pct    numeric(6,3)  check (target_hook_rate_pct > 0),
  target_hold_rate_pct    numeric(6,3)  check (target_hold_rate_pct > 0),
  target_outbound_ctr_pct numeric(6,3)  check (target_outbound_ctr_pct > 0),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (id, workspace_id)
);
create unique index products_workspace_name_key on public.products (workspace_id, lower(name));

create trigger products_set_updated_at
  before update on public.products
  for each row execute function private.set_updated_at();

-- =============================================================================
-- Editor <-> ad links (Campaign / Ad Set / Ad scope) + audit log
-- Links are never edited or deleted by users: they are unlinked (soft delete)
-- and a new link is created. Every change is written to editor_ad_link_events.
-- =============================================================================
create table public.editor_ad_links (
  id           bigint generated always as identity primary key,
  workspace_id bigint not null references public.workspaces (id) on delete cascade,
  editor_id    bigint not null,
  product_id   bigint not null,
  role         public.editor_role not null,
  scope        public.link_scope  not null,
  campaign_id  bigint,
  ad_set_id    bigint,
  ad_id        bigint,
  assigned_by  uuid default auth.uid(),
  assigned_at  timestamptz not null default now(),
  unlinked_at  timestamptz,
  unlinked_by  uuid,

  foreign key (editor_id, workspace_id)   references public.editors  (id, workspace_id) on delete cascade,
  foreign key (product_id, workspace_id)  references public.products (id, workspace_id) on delete cascade,
  foreign key (campaign_id, workspace_id) references public.campaigns (id, workspace_id) on delete cascade,
  foreign key (ad_set_id, workspace_id)   references public.ad_sets  (id, workspace_id) on delete cascade,
  foreign key (ad_id, workspace_id)       references public.ads      (id, workspace_id) on delete cascade,

  -- Exactly one target, and it matches the scope.
  constraint editor_ad_links_scope_target check (
    (scope = 'campaign' and campaign_id is not null and ad_set_id is null and ad_id is null)
    or (scope = 'ad_set' and ad_set_id is not null and campaign_id is null and ad_id is null)
    or (scope = 'ad' and ad_id is not null and campaign_id is null and ad_set_id is null)
  ),
  constraint editor_ad_links_unlink_pair check (unlinked_by is null or unlinked_at is not null),
  unique (id, workspace_id)
);

-- One active editor per (target, role).
create unique index editor_ad_links_active_campaign_key
  on public.editor_ad_links (campaign_id, role) where unlinked_at is null and scope = 'campaign';
create unique index editor_ad_links_active_ad_set_key
  on public.editor_ad_links (ad_set_id, role)   where unlinked_at is null and scope = 'ad_set';
create unique index editor_ad_links_active_ad_key
  on public.editor_ad_links (ad_id, role)       where unlinked_at is null and scope = 'ad';

-- FK indexes (the partial uniques above only cover active rows).
create index editor_ad_links_workspace_id_idx on public.editor_ad_links (workspace_id);
create index editor_ad_links_editor_id_idx    on public.editor_ad_links (editor_id);
create index editor_ad_links_product_id_idx   on public.editor_ad_links (product_id);
create index editor_ad_links_campaign_id_idx  on public.editor_ad_links (campaign_id) where campaign_id is not null;
create index editor_ad_links_ad_set_id_idx    on public.editor_ad_links (ad_set_id)   where ad_set_id is not null;
create index editor_ad_links_ad_id_idx        on public.editor_ad_links (ad_id)       where ad_id is not null;

create table public.editor_ad_link_events (
  id           bigint generated always as identity primary key,
  workspace_id bigint not null,
  link_id      bigint not null,
  action       text   not null check (action in ('linked', 'unlinked')),
  actor        uuid,
  snapshot     jsonb  not null,
  created_at   timestamptz not null default now(),
  foreign key (link_id, workspace_id)
    references public.editor_ad_links (id, workspace_id) on delete cascade
);
create index editor_ad_link_events_link_id_idx on public.editor_ad_link_events (link_id);
create index editor_ad_link_events_workspace_created_idx
  on public.editor_ad_link_events (workspace_id, created_at desc);

-- Links are immutable except for a one-way unlink.
create function private.editor_ad_links_guard_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.unlinked_at is not null then
    raise exception 'editor_ad_links % is already unlinked and cannot change', old.id
      using errcode = 'check_violation';
  end if;

  if (new.workspace_id, new.editor_id, new.product_id, new.role, new.scope,
      new.campaign_id, new.ad_set_id, new.ad_id, new.assigned_by, new.assigned_at)
     is distinct from
     (old.workspace_id, old.editor_id, old.product_id, old.role, old.scope,
      old.campaign_id, old.ad_set_id, old.ad_id, old.assigned_by, old.assigned_at)
  then
    raise exception 'editor_ad_links can only be unlinked; create a new link instead'
      using errcode = 'check_violation';
  end if;

  if new.unlinked_at is not null then
    new.unlinked_by := coalesce((select auth.uid()), new.unlinked_by);
  end if;
  return new;
end;
$$;

create trigger editor_ad_links_guard_update
  before update on public.editor_ad_links
  for each row execute function private.editor_ad_links_guard_update();

-- Audit log writer (SECURITY DEFINER: users have no insert on the events table).
create function private.editor_ad_links_audit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.editor_ad_link_events (workspace_id, link_id, action, actor, snapshot)
    values (new.workspace_id, new.id, 'linked', (select auth.uid()), to_jsonb(new));
  elsif new.unlinked_at is not null and old.unlinked_at is null then
    insert into public.editor_ad_link_events (workspace_id, link_id, action, actor, snapshot)
    values (new.workspace_id, new.id, 'unlinked', (select auth.uid()), to_jsonb(new));
  end if;
  return null;
end;
$$;

create trigger editor_ad_links_audit
  after insert or update on public.editor_ad_links
  for each row execute function private.editor_ad_links_audit();

-- =============================================================================
-- Assignment resolution (§5 inheritance)
--   Ad-level link > Ad Set link > Campaign link, resolved per (ad, role).
--   Runs as SECURITY DEFINER so resolution always sees every link in the
--   workspace (an editor's RLS would otherwise hide other editors' overrides
--   and resolve wrongly). Callers then filter what they may see.
-- =============================================================================
create function private.resolved_ad_assignments()
returns table (
  workspace_id bigint,
  ad_id        bigint,
  role         public.editor_role,
  editor_id    bigint,
  product_id   bigint,
  link_id      bigint,
  source_scope public.link_scope
)
language sql
stable
security definer
set search_path = ''
as $$
  select distinct on (x.ad_id, x.role)
    x.workspace_id, x.ad_id, x.role, x.editor_id, x.product_id, x.link_id, x.scope
  from (
    select a.workspace_id, a.id as ad_id, l.role, l.editor_id, l.product_id,
           l.id as link_id, l.scope, 1 as precedence
    from public.editor_ad_links l
    join public.ads a on a.id = l.ad_id
    where l.unlinked_at is null and l.scope = 'ad'
    union all
    select a.workspace_id, a.id, l.role, l.editor_id, l.product_id, l.id, l.scope, 2
    from public.editor_ad_links l
    join public.ads a on a.ad_set_id = l.ad_set_id
    where l.unlinked_at is null and l.scope = 'ad_set'
    union all
    select a.workspace_id, a.id, l.role, l.editor_id, l.product_id, l.id, l.scope, 3
    from public.editor_ad_links l
    join public.ads a on a.campaign_id = l.campaign_id
    where l.unlinked_at is null and l.scope = 'campaign'
  ) x
  -- Signed-in users only ever resolve their own workspaces. Calls without a
  -- user (service_role, migrations) resolve everything; anon has no execute.
  where (select auth.uid()) is null
     or x.workspace_id in (select private.user_workspace_ids())
  order by x.ad_id, x.role, x.precedence;
$$;

-- Editor rows that belong to the signed-in user (and who is still a member).
create function private.my_editor_ids()
returns setof bigint
language sql
stable
security definer
set search_path = ''
as $$
  select e.id
  from public.editors e
  join public.workspace_members m
    on m.workspace_id = e.workspace_id and m.user_id = e.user_id
  where e.user_id = (select auth.uid())
    and e.is_active;
$$;

-- Ads currently resolved to the signed-in editor (any role).
create function private.my_editor_ad_ids()
returns setof bigint
language sql
stable
security definer
set search_path = ''
as $$
  select distinct r.ad_id
  from private.resolved_ad_assignments() r
  where r.editor_id in (select private.my_editor_ids());
$$;

create view public.ad_editor_assignments
with (security_invoker = true)
as
select r.workspace_id, r.ad_id, r.role, r.editor_id, r.product_id, r.link_id, r.source_scope
from private.resolved_ad_assignments() r
where (select auth.uid()) is null   -- service_role
   or r.workspace_id in (select private.workspace_ids_with_role('{owner,admin}'))
   or r.editor_id in (select private.my_editor_ids());

comment on view public.ad_editor_assignments is
  'Resolved editor per (ad, role): ad link > ad set link > campaign link. '
  'Owners/admins see their workspaces; editors see only their own rows.';

-- =============================================================================
-- RPC: create a workspace (caller becomes owner; settings row via trigger)
-- =============================================================================
create function public.create_workspace(p_name text)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := (select auth.uid());
  v_workspace_id bigint;
begin
  if v_user is null then
    raise exception 'must be signed in' using errcode = '42501';
  end if;

  insert into public.workspaces (name, created_by)
  values (btrim(p_name), v_user)
  returning id into v_workspace_id;

  insert into public.workspace_members (workspace_id, user_id, role)
  values (v_workspace_id, v_user, 'owner');

  return v_workspace_id;
end;
$$;

-- =============================================================================
-- Vault: Meta access token
--   set_meta_token: owner/admin (or service_role) stores / rotates the token.
--   get_meta_token: service_role only (sync jobs). Never exposed to users.
-- =============================================================================
create function public.set_meta_token(
  p_connection_id bigint,
  p_token text,
  p_expires_at timestamptz default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_conn public.meta_connections%rowtype;
  v_secret_id uuid;
begin
  if p_token is null or char_length(p_token) < 20 then
    raise exception 'token looks invalid' using errcode = '22023';
  end if;

  select * into v_conn from public.meta_connections where id = p_connection_id for update;
  if not found then
    raise exception 'connection % not found', p_connection_id using errcode = 'P0002';
  end if;

  if (select auth.uid()) is not null
     and not private.has_workspace_role(v_conn.workspace_id, '{owner,admin}')
  then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  if v_conn.access_token_secret_id is null then
    v_secret_id := vault.create_secret(
      p_token,
      'meta_connection_' || v_conn.id,
      'Meta access token for meta_connections.id = ' || v_conn.id
    );
  else
    v_secret_id := v_conn.access_token_secret_id;
    perform vault.update_secret(v_secret_id, p_token);
  end if;

  update public.meta_connections
  set access_token_secret_id = v_secret_id,
      token_expires_at = p_expires_at,
      last_sync_error = null
  where id = v_conn.id;
end;
$$;

create function public.get_meta_token(p_connection_id bigint)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select s.decrypted_secret
  from public.meta_connections c
  join vault.decrypted_secrets s on s.id = c.access_token_secret_id
  where c.id = p_connection_id;
$$;

-- Remove the Vault secret when its connection goes away.
create function private.meta_connections_drop_secret()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.access_token_secret_id is not null then
    delete from vault.secrets where id = old.access_token_secret_id;
  end if;
  return old;
end;
$$;

create trigger meta_connections_drop_secret
  after delete on public.meta_connections
  for each row execute function private.meta_connections_drop_secret();

-- =============================================================================
-- Function privileges (Supabase grants EXECUTE to anon/authenticated by default)
-- =============================================================================
revoke all on all functions in schema private from public, anon, authenticated;
grant execute on function
  private.user_workspace_ids(),
  private.workspace_ids_with_role(public.workspace_role[]),
  private.has_workspace_role(bigint, public.workspace_role[]),
  private.resolved_ad_assignments(),
  private.my_editor_ids(),
  private.my_editor_ad_ids()
to authenticated, service_role;

revoke all on function public.create_workspace(text) from public, anon;
grant execute on function public.create_workspace(text) to authenticated;

revoke all on function public.set_meta_token(bigint, text, timestamptz) from public, anon;
grant execute on function public.set_meta_token(bigint, text, timestamptz) to authenticated, service_role;

revoke all on function public.get_meta_token(bigint) from public, anon, authenticated;
grant execute on function public.get_meta_token(bigint) to service_role;

-- =============================================================================
-- Table privileges: no anon access at all; meta_connections column-limited.
-- =============================================================================
revoke all on
  public.workspaces, public.workspace_members, public.workspace_settings,
  public.meta_connections, public.sync_runs, public.campaigns, public.ad_sets,
  public.ads, public.ad_daily_metrics, public.editors, public.products,
  public.editor_ad_links, public.editor_ad_link_events, public.ad_editor_assignments
from anon;

-- Users may describe a connection, never touch its token id or sync state.
revoke insert, update on public.meta_connections from authenticated;
grant insert (workspace_id, ad_account_id, display_name, currency, timezone_name)
  on public.meta_connections to authenticated;
grant update (display_name, currency, timezone_name)
  on public.meta_connections to authenticated;

-- =============================================================================
-- Row Level Security
-- =============================================================================
alter table public.workspaces            enable row level security;
alter table public.workspace_members     enable row level security;
alter table public.workspace_settings    enable row level security;
alter table public.meta_connections      enable row level security;
alter table public.sync_runs             enable row level security;
alter table public.campaigns             enable row level security;
alter table public.ad_sets               enable row level security;
alter table public.ads                   enable row level security;
alter table public.ad_daily_metrics      enable row level security;
alter table public.editors               enable row level security;
alter table public.products              enable row level security;
alter table public.editor_ad_links       enable row level security;
alter table public.editor_ad_link_events enable row level security;

-- workspaces: members read; owner/admin rename; owner deletes; create via RPC.
create policy workspaces_select on public.workspaces
  for select to authenticated
  using (id in (select private.user_workspace_ids()));
create policy workspaces_update on public.workspaces
  for update to authenticated
  using (id in (select private.workspace_ids_with_role('{owner,admin}')))
  with check (id in (select private.workspace_ids_with_role('{owner,admin}')));
create policy workspaces_delete on public.workspaces
  for delete to authenticated
  using (id in (select private.workspace_ids_with_role('{owner}')));

-- workspace_members: you see your own rows; owner/admin see the roster.
-- Owners manage anyone; admins manage editors only.
create policy workspace_members_select on public.workspace_members
  for select to authenticated
  using (
    user_id = (select auth.uid())
    or workspace_id in (select private.workspace_ids_with_role('{owner,admin}'))
  );
create policy workspace_members_insert on public.workspace_members
  for insert to authenticated
  with check (
    workspace_id in (select private.workspace_ids_with_role('{owner}'))
    or (role = 'editor' and workspace_id in (select private.workspace_ids_with_role('{admin}')))
  );
create policy workspace_members_update on public.workspace_members
  for update to authenticated
  using (
    workspace_id in (select private.workspace_ids_with_role('{owner}'))
    or (role = 'editor' and workspace_id in (select private.workspace_ids_with_role('{admin}')))
  )
  with check (
    workspace_id in (select private.workspace_ids_with_role('{owner}'))
    or (role = 'editor' and workspace_id in (select private.workspace_ids_with_role('{admin}')))
  );
create policy workspace_members_delete on public.workspace_members
  for delete to authenticated
  using (
    workspace_id in (select private.workspace_ids_with_role('{owner}'))
    or (role = 'editor' and workspace_id in (select private.workspace_ids_with_role('{admin}')))
  );

-- workspace_settings: owner/admin only (targets stay off editor screens).
create policy workspace_settings_select on public.workspace_settings
  for select to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));
create policy workspace_settings_update on public.workspace_settings
  for update to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')))
  with check (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));

-- meta_connections: owner/admin only (column grants above limit writes).
create policy meta_connections_select on public.meta_connections
  for select to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));
create policy meta_connections_insert on public.meta_connections
  for insert to authenticated
  with check (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));
create policy meta_connections_update on public.meta_connections
  for update to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')))
  with check (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));
create policy meta_connections_delete on public.meta_connections
  for delete to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));

-- Sync-owned tables: owner/admin read; only service_role writes.
create policy sync_runs_select on public.sync_runs
  for select to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));
create policy campaigns_select on public.campaigns
  for select to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));
create policy ad_sets_select on public.ad_sets
  for select to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));
create policy ad_daily_metrics_select on public.ad_daily_metrics
  for select to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));

-- ads: owner/admin see all; editors see only ads resolved to them
-- (non-financial metadata: name, thumbnail, video, diagnostics).
create policy ads_select on public.ads
  for select to authenticated
  using (
    workspace_id in (select private.workspace_ids_with_role('{owner,admin}'))
    or id in (select private.my_editor_ad_ids())
  );

-- editors: owner/admin manage; an active member editor reads their own row.
create policy editors_select on public.editors
  for select to authenticated
  using (
    workspace_id in (select private.workspace_ids_with_role('{owner,admin}'))
    or id in (select private.my_editor_ids())
  );
create policy editors_insert on public.editors
  for insert to authenticated
  with check (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));
create policy editors_update on public.editors
  for update to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')))
  with check (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));
create policy editors_delete on public.editors
  for delete to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));

-- products: owner/admin only (carry financial target overrides).
create policy products_select on public.products
  for select to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));
create policy products_insert on public.products
  for insert to authenticated
  with check (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));
create policy products_update on public.products
  for update to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')))
  with check (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));
create policy products_delete on public.products
  for delete to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));

-- editor_ad_links: owner/admin create and unlink; editors read their own
-- active rows. No delete policy: links are soft-deleted only.
create policy editor_ad_links_select on public.editor_ad_links
  for select to authenticated
  using (
    workspace_id in (select private.workspace_ids_with_role('{owner,admin}'))
    or (unlinked_at is null and editor_id in (select private.my_editor_ids()))
  );
create policy editor_ad_links_insert on public.editor_ad_links
  for insert to authenticated
  with check (
    workspace_id in (select private.workspace_ids_with_role('{owner,admin}'))
    and assigned_by = (select auth.uid())
    and unlinked_at is null
  );
create policy editor_ad_links_update on public.editor_ad_links
  for update to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')))
  with check (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));

create policy editor_ad_link_events_select on public.editor_ad_link_events
  for select to authenticated
  using (workspace_id in (select private.workspace_ids_with_role('{owner,admin}')));

-- =============================================================================
-- Realtime: private broadcast channel "workspace:<id>" (metrics_updated).
-- Members may receive; only the server (service_role) sends.
-- =============================================================================
create policy workspace_members_receive_broadcasts on realtime.messages
  for select to authenticated
  using (
    realtime.messages.extension = 'broadcast'
    and (select realtime.topic()) in (
      select 'workspace:' || w from private.user_workspace_ids() as w
    )
  );
