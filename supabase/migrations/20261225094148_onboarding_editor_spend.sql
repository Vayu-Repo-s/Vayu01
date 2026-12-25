-- Migration 29: workspace onboarding and editor spend.
--
--   1. workspace_settings gets five nullable columns for the onboarding
--      steps: editor_count_estimate, monthly_editor_spend,
--      editor_spend_currency, formula_feedback, onboarding_completed_at.
--      The existing Owner/Admin row policies cover them: an editor can't
--      select or update a workspace_settings row at all.
--   2. Workspaces that exist today are marked as onboarded, so a check on
--      onboarding_completed_at never sends them back to the wizard. A new
--      workspace starts at NULL.
--   3. get_editor_spend_summary (Owner/Admin): Monthly Editor Spend and Cost
--      per Winning Ad for the last 30 inclusive UTC days
--      (docs/evaluation-rules.md section 2.5).

-- ---------------------------------------------------------------------------
-- 1. Columns
-- ---------------------------------------------------------------------------
alter table public.workspace_settings
  add column editor_count_estimate   integer,
  add column monthly_editor_spend    numeric(14, 2),
  add column editor_spend_currency   text,
  add column formula_feedback        text,
  add column onboarding_completed_at timestamptz,
  add constraint workspace_settings_editor_count_estimate_range
    check (editor_count_estimate >= 0 and editor_count_estimate <= 10000),
  -- NaN sorts above every number, so ">= 0" alone would let it in.
  add constraint workspace_settings_monthly_editor_spend_range
    check (monthly_editor_spend >= 0 and monthly_editor_spend < 'NaN'::numeric),
  add constraint workspace_settings_editor_spend_currency_format
    check (editor_spend_currency ~ '^[A-Z]{3}$'),
  -- An amount without a currency can't be compared with ad spend.
  add constraint workspace_settings_editor_spend_has_currency
    check (monthly_editor_spend is null or editor_spend_currency is not null),
  -- Tabs and line breaks are fine, other control characters aren't.
  add constraint workspace_settings_formula_feedback_text
    check (
      char_length(formula_feedback) <= 500
      and formula_feedback !~ '[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]'
    ),
  add constraint workspace_settings_onboarding_completed_at_range
    check (onboarding_completed_at >= '2000-01-01 00:00:00+00' and onboarding_completed_at < '2100-01-01 00:00:00+00');

comment on column public.workspace_settings.editor_count_estimate is
  'How many editors the Owner said they have. Owner/Admin only.';
comment on column public.workspace_settings.monthly_editor_spend is
  'What the workspace pays its editors per month, in editor_spend_currency. Financial: Owner/Admin only.';
comment on column public.workspace_settings.editor_spend_currency is
  'ISO 4217 code of monthly_editor_spend. Never converted. Owner/Admin only.';
comment on column public.workspace_settings.formula_feedback is
  'What the Owner wrote about their own Hook/Hold formula. A note only: no calculation reads it. Owner/Admin only.';
comment on column public.workspace_settings.onboarding_completed_at is
  'When onboarding was finished or skipped; NULL while it is open.';

-- ---------------------------------------------------------------------------
-- 2. Existing workspaces are already onboarded
-- ---------------------------------------------------------------------------
-- The touch trigger would put today and "no user" in updated_at/updated_by.
alter table public.workspace_settings disable trigger workspace_settings_touch;

update public.workspace_settings ws
   set onboarding_completed_at = w.created_at
  from public.workspaces w
 where w.id = ws.workspace_id;

alter table public.workspace_settings enable trigger workspace_settings_touch;

-- ---------------------------------------------------------------------------
-- 3. Cost per Winning Ad
-- ---------------------------------------------------------------------------
-- Winning creative units of the whole team. The win rule is the one in
-- private.analytics_units, but that groups by editor, so a video shared by
-- two editors would count twice there. Here every linked ad counts once: with
-- its product's target when all its links name the same product, otherwise
-- with the workspace's.
create function private.analytics_team_winning_units(p_workspace_id bigint, p_date_from date, p_date_to date)
returns bigint
language sql
stable
set search_path to ''
as $$
  with s as (
    select ws.win_unit_mode, ws.win_rule, ws.min_spend_qualified, ws.min_purchases_for_win,
           ws.target_roas, ws.target_cpa
    from public.workspace_settings ws
    where ws.workspace_id = p_workspace_id
  ),
  linked as (
    select x.ad_id,
           case when bool_and(x.product_id is not null) and count(distinct x.product_id) = 1
                then min(x.product_id) end as product_id
    from private.analytics_editor_ads(p_workspace_id, null, null, null) x
    group by x.ad_id
  ),
  units as (
    select sum(m.spend)                                              as spend,
           sum(m.purchases)                                          as purchases,
           sum(m.purchase_value)                                     as purchase_value,
           sum(m.spend * coalesce(p.target_roas, s.target_roas))     as expected_purchase_value,
           sum(m.purchases * coalesce(p.target_cpa, s.target_cpa))   as cpa_budget
    from private.analytics_ad_sums(
           p_workspace_id, p_date_from, p_date_to, array(select l.ad_id from linked l)
         ) m
    join linked l on l.ad_id = m.ad_id
    join public.ads a on a.id = m.ad_id
    left join public.products p on p.id = l.product_id
    cross join s
    group by case when s.win_unit_mode = 'ad_id' then 'a:' || a.meta_ad_id else a.creative_unit_key end
  )
  select count(*)
  from units u
  cross join s
  where u.spend >= s.min_spend_qualified
    and case s.win_rule
          when 'roas' then u.spend > 0 and u.purchase_value >= u.expected_purchase_value
          when 'cpa' then u.purchases > 0 and u.spend <= u.cpa_budget
          when 'min_purchases' then u.purchases >= s.min_purchases_for_win
        end;
$$;

revoke all on function private.analytics_team_winning_units(bigint, date, date) from public;

-- `status` says why cost_per_winning_ad is NULL; it has a value only for 'ok'.
create function public.get_editor_spend_summary(p_workspace_id bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path to ''
as $$
declare
  v_to          date := (now() at time zone 'utc')::date;
  v_from        date := v_to - 29;
  v_spend       numeric;
  v_currency    text;
  v_ad_currency text;
  v_winners     bigint;
  v_problem     text;
  v_status      text;
begin
  if not private.has_workspace_role(p_workspace_id, '{owner,admin}') then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  select ws.monthly_editor_spend, ws.editor_spend_currency
    into v_spend, v_currency
  from public.workspace_settings ws
  where ws.workspace_id = p_workspace_id;

  begin
    v_ad_currency := upper(private.analytics_currency(p_workspace_id, v_from, v_to, null, null, null));
  exception when invalid_parameter_value then
    get stacked diagnostics v_problem = pg_exception_hint;
    if v_problem not in ('mixed_currencies', 'unknown_currency') then
      raise;
    end if;
  end;

  -- The spend gate means nothing across mixed or unknown currencies.
  if v_problem is null then
    v_winners := private.analytics_team_winning_units(p_workspace_id, v_from, v_to);
  end if;

  v_status := case
    when v_spend is null then 'spend_not_set'
    when v_problem is not null then v_problem
    when v_ad_currency <> v_currency then 'currency_mismatch'
    when v_winners = 0 then 'no_winners'
    when v_ad_currency is null then 'unknown_currency'
    else 'ok'
  end;

  return jsonb_build_object(
    'workspace_id', p_workspace_id,
    'date_from', v_from,
    'date_to', v_to,
    'monthly_editor_spend', v_spend,
    'editor_spend_currency', v_currency,
    'ad_currency', v_ad_currency,
    'winning_units', v_winners,
    'cost_per_winning_ad', case when v_status = 'ok' then round(v_spend / v_winners, 2) end,
    'status', v_status
  );
end;
$$;

revoke all on function public.get_editor_spend_summary(bigint) from public, anon;
grant execute on function public.get_editor_spend_summary(bigint) to authenticated;

comment on function public.get_editor_spend_summary(bigint) is
  'Owner/Admin: monthly editor spend and cost per winning ad over the last 30 inclusive UTC days.';
