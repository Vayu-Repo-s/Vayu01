-- pgTAP: migration 20261219052038_operations_briefs.
--   - briefs workflow through transition_brief: who may take each step,
--     legal and illegal transitions, closed briefs, https-only Drive links,
--     revision rounds opened and closed;
--   - table guards: archived editor / product, column grants (no status or
--     timestamp writes by users), immutable assignment, state machine for
--     every writer;
--   - RLS isolation: an editor sees only their own briefs and rounds, can't
--     create, edit, approve or cancel; another workspace sees nothing;
--   - Operations math over approved briefs (UTC approval date): sums over
--     counts, paused clock in waiting_for_review, NULL on zero denominators,
--     product / role filters, inverse scores with re-normalised weights;
--   - Overall = creative_weight x Creative + operations_weight x Ops, with
--     fallbacks, and the 2x2 quadrant;
--   - editor RPC: own Operations metrics and score, no financial keys;
--   - transition_brief authorises before it locks, never lets an Owner/Admin
--     approve their own editor row's brief, and stamps one monotonic event time;
--   - Response Time over the briefs assigned (and accepted) in the period;
--   - deleting any actor's account leaves closed briefs and rounds unchanged.
-- Run with `npx supabase test db` (Docker).
begin;
create extension if not exists pgtap with schema extensions;
select plan(173);

-- ---------------------------------------------------------------------------
-- Fixtures
--   W1 930001: owner O, admin M, editor users Ava and Ben; editor Cal (archived
--              after his brief), Dan (no login).
--   W2 930002: owner X (outsider to W1).
--   Products: P1 930301 active, P2 930302 archived, P3 930303 active (no briefs).
--   Ad A1 (USD) linked to Ava as hook, so she has a Creative Score.
-- ---------------------------------------------------------------------------
insert into public.workspaces (id, name) overriding system value values (930001, 'W1'), (930002, 'W2');
-- This file checks the two-component Overall math, so the volume weight is
-- 0 here (Output Volume and the 60/25/15 defaults: workspace_leaderboard.test.sql).
update public.workspace_settings set creative_weight = 0.7, operations_weight = 0.3, volume_weight = 0
 where workspace_id in (930001, 930002);
insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-000000930001', 'owner@example.test'),
  ('00000000-0000-4000-8000-000000930002', 'ava@example.test'),
  ('00000000-0000-4000-8000-000000930003', 'ben@example.test'),
  ('00000000-0000-4000-8000-000000930004', 'outsider@example.test'),
  ('00000000-0000-4000-8000-000000930005', 'admin@example.test');
insert into public.workspace_members (workspace_id, user_id, role) values
  (930001, '00000000-0000-4000-8000-000000930001', 'owner'),
  (930001, '00000000-0000-4000-8000-000000930002', 'editor'),
  (930001, '00000000-0000-4000-8000-000000930003', 'editor'),
  (930001, '00000000-0000-4000-8000-000000930005', 'admin'),
  (930002, '00000000-0000-4000-8000-000000930004', 'owner');
insert into public.editors (id, workspace_id, user_id, display_name) overriding system value values
  (930201, 930001, '00000000-0000-4000-8000-000000930002', 'Ava'),
  (930202, 930001, '00000000-0000-4000-8000-000000930003', 'Ben'),
  (930203, 930001, null, 'Cal'),
  (930204, 930001, null, 'Dan'),
  (930205, 930002, null, 'Other workspace');
insert into public.products (id, workspace_id, name, is_active) overriding system value values
  (930301, 930001, 'P1', true),
  (930302, 930001, 'P2', false),
  (930303, 930001, 'P3', true);

insert into public.meta_connections (id, workspace_id, ad_account_id, currency) overriding system value
  values (930001, 930001, 'act_930001', 'USD');
insert into public.campaigns (id, workspace_id, connection_id, meta_campaign_id, name) overriding system value
  values (930001, 930001, 930001, '930001', 'Campaign');
insert into public.ad_sets (id, workspace_id, campaign_id, meta_adset_id, name) overriding system value
  values (930011, 930001, 930001, '930011', 'Set');
insert into public.ads (id, workspace_id, campaign_id, ad_set_id, meta_ad_id, name, video_id, video_length_sec)
  overriding system value values (930101, 930001, 930001, 930011, '930101', 'A1', 'vid1', 30);
insert into public.editor_ad_links (workspace_id, editor_id, product_id, role, scope, ad_id)
  values (930001, 930201, 930301, 'hook', 'ad', 930101);
insert into public.ad_daily_metrics
  (workspace_id, ad_id, date, spend, impressions, video_3s_views, thruplays, purchases, purchase_value,
   outbound_clicks, inline_link_clicks, landing_page_views, add_to_cart)
values (930001, 930101, '2026-11-03', 100, 10000, 2000, 500, 2, 150, 80, 80, 40, 4);

-- Approved briefs with fixed timestamps (as postgres), period November 2026.
--   F1 Ava hook P1: response 4h, creation 10h, 0 rounds, waits 19h for review,
--      due 18:00, submitted 14:00 -> on time.
--   F2 Ava hook P1: response 3h, creation 20h, rounds 4h + 14h, final cut
--      14:00 after a 12:00 due -> late.
--   F3 Ava body P1: response 5h, creation 48h, 0 rounds, no due date,
--      approved 2026-11-30 23:30 UTC (inside).
--   F4 Ava hook P1: approved 2026-12-01 00:00 UTC (outside).
--   F5 Ben cta P1: response 4h, creation 0h (instant), 0 rounds.
--   F6 Cal hook P1: approved in November; Cal is archived afterwards.
insert into public.briefs
  (id, workspace_id, editor_id, product_id, role, title, due_at, status, assigned_at, accepted_at,
   first_submitted_at, last_submitted_at, approved_at, drive_url, revision_count)
overriding system value values
  (930401, 930001, 930201, 930301, 'hook', 'F1', '2026-11-01 18:00Z', 'approved', '2026-11-01 00:00Z',
   '2026-11-01 04:00Z', '2026-11-01 14:00Z', '2026-11-01 14:00Z', '2026-11-02 09:00Z',
   'https://drive.google.com/file/d/f1', 0),
  (930402, 930001, 930201, 930301, 'hook', 'F2', '2026-11-07 12:00Z', 'approved', '2026-11-05 00:00Z',
   '2026-11-05 03:00Z', '2026-11-05 23:00Z', '2026-11-07 14:00Z', '2026-11-07 15:00Z',
   'https://drive.google.com/file/d/f2', 2),
  (930403, 930001, 930201, 930301, 'body', 'F3', null, 'approved', '2026-11-10 00:00Z',
   '2026-11-10 05:00Z', '2026-11-12 05:00Z', '2026-11-12 05:00Z', '2026-11-30 23:30Z',
   'https://drive.google.com/file/d/f3', 0),
  (930404, 930001, 930201, 930301, 'hook', 'F4', null, 'approved', '2026-11-28 00:00Z',
   '2026-11-28 01:00Z', '2026-11-28 02:00Z', '2026-11-28 02:00Z', '2026-12-01 00:00Z',
   'https://drive.google.com/file/d/f4', 0),
  (930405, 930001, 930202, 930301, 'cta', 'F5', null, 'approved', '2026-11-03 00:00Z',
   '2026-11-03 04:00Z', '2026-11-03 04:00Z', '2026-11-03 04:00Z', '2026-11-03 06:00Z',
   'https://drive.google.com/file/d/f5', 0),
  (930406, 930001, 930203, 930301, 'hook', 'F6', null, 'approved', '2026-11-03 00:00Z',
   '2026-11-03 01:00Z', '2026-11-03 02:00Z', '2026-11-03 02:00Z', '2026-11-03 03:00Z',
   'https://drive.google.com/file/d/f6', 0);
insert into public.brief_revisions
  (workspace_id, brief_id, round_number, feedback, requested_at, submitted_at, drive_url)
values
  (930001, 930402, 1, 'Tighter hook', '2026-11-06 10:00Z', '2026-11-06 14:00Z', 'https://drive.google.com/file/d/f2r1'),
  (930001, 930402, 2, 'Shorter CTA',  '2026-11-07 00:00Z', '2026-11-07 14:00Z', 'https://drive.google.com/file/d/f2r2');
-- A cancelled brief never counts.
insert into public.briefs
  (id, workspace_id, editor_id, product_id, role, title, status, assigned_at, cancelled_at)
overriding system value values
  (930407, 930001, 930201, 930301, 'hook', 'F7', 'cancelled', '2026-11-04 00:00Z', '2026-11-04 01:00Z');
update public.editors set is_active = false where id = 930203;

-- Helpers (run as postgres).
create function pg_temp.editor_row(doc jsonb, editor bigint)
returns jsonb language sql as $$
  select e from jsonb_array_elements(doc -> 'editors') e where (e ->> 'editor_id')::bigint = editor
$$;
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
-- SQLSTATE of the error a statement raises, or NULL when it succeeds. Used for
-- plain privilege refusals, where Postgres adds its own version-dependent
-- "GRANT ... TO role" hint, so only the code is the contract.
create function pg_temp.error_code(stmt text)
returns text language plpgsql as $$
begin
  execute stmt;
  return null;
exception when others then
  return sqlstate;
end;
$$;
-- Rows a statement changed.
create function pg_temp.affected(stmt text)
returns integer language plpgsql as $$
declare
  n integer;
begin
  execute stmt;
  get diagnostics n = row_count;
  return n;
end;
$$;
-- Every object key anywhere in a JSON document.
create function pg_temp.json_keys(doc jsonb)
returns setof text language plpgsql as $$
declare
  item record;
begin
  if jsonb_typeof(doc) = 'object' then
    for item in select * from jsonb_each(doc) loop
      return next item.key;
      return query select * from pg_temp.json_keys(item.value);
    end loop;
  elsif jsonb_typeof(doc) = 'array' then
    for item in select value from jsonb_array_elements(doc) loop
      return query select * from pg_temp.json_keys(item.value);
    end loop;
  end if;
end;
$$;
grant execute on all functions in schema pg_temp to authenticated, anon;

-- ===========================================================================
-- 1. Creating briefs (owner)
-- ===========================================================================
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930001","role":"authenticated"}', true);
set local role authenticated;
insert into public.briefs (workspace_id, editor_id, product_id, role, title, brief_url, due_at)
values (930001, 930201, 930301, 'hook', 'B1 hook for P1', 'https://docs.google.com/document/d/b1', now() + interval '2 days');
insert into public.briefs (workspace_id, editor_id, product_id, role, title)
values (930001, 930201, 930301, 'full', 'B2 to cancel'),
       (930001, 930204, 930301, 'cta', 'B3 for Dan (no login)'),
       (930001, 930201, 930301, 'body', 'B4 approve from wrong state');
create temp table ids on commit drop as
  select title, id from public.briefs where workspace_id = 930001 and title like 'B_ %';
grant select on ids to authenticated;
select is((select count(*)::int from ids), 4, 'the owner creates briefs through the table (RLS)');
select is((select status::text from public.briefs where title = 'B1 hook for P1'), 'assigned', 'a new brief is assigned');
select ok((select assigned_at = now() and created_by = '00000000-0000-4000-8000-000000930001'
           from public.briefs where title = 'B1 hook for P1'), 'assigned_at and created_by are set by the server');
select is(pg_temp.error_hint($$insert into public.briefs (workspace_id, editor_id, product_id, role, title)
  values (930001, 930203, 930301, 'hook', 'x')$$), '23514:editor_archived', 'an archived editor cannot get a brief');
select is(pg_temp.error_hint($$insert into public.briefs (workspace_id, editor_id, product_id, role, title)
  values (930001, 930201, 930302, 'hook', 'x')$$), '23514:product_archived', 'an archived product cannot get a brief');
select is(pg_temp.error_hint($$insert into public.briefs (workspace_id, editor_id, product_id, role, title)
  values (930001, 930205, 930301, 'hook', 'x')$$), '23503:', 'an editor of another workspace is refused by the tenant FK');
select is(pg_temp.error_hint($$insert into public.briefs (workspace_id, editor_id, product_id, role, title, brief_url)
  values (930001, 930201, 930301, 'hook', 'x', 'javascript:alert(1)')$$), '23514:', 'a non-https brief_url is refused');
select is(pg_temp.error_hint($$insert into public.briefs (workspace_id, editor_id, product_id, role, title)
  values (930001, 930201, 930301, 'hook', '   ')$$), '23514:', 'a blank title is refused');
select is(pg_temp.error_code($$insert into public.briefs (workspace_id, editor_id, product_id, role, title, status)
  values (930001, 930201, 930301, 'hook', 'x', 'approved')$$), '42501', 'the status column cannot be inserted by users');
select is(pg_temp.error_code($$insert into public.briefs (workspace_id, editor_id, product_id, role, title, approved_at)
  values (930001, 930201, 930301, 'hook', 'x', now())$$), '42501', 'workflow timestamps cannot be inserted by users');
select is(pg_temp.error_code(format($$update public.briefs set status = 'approved' where id = %s$$,
  (select id from ids where title = 'B1 hook for P1'))), '42501', 'the owner cannot write status directly');
select is(pg_temp.error_code(format($$update public.briefs set editor_id = 930202 where id = %s$$,
  (select id from ids where title = 'B1 hook for P1'))), '42501', 'the owner cannot reassign editor_id');
select is(pg_temp.affected(format($$update public.briefs set title = 'B1 hook for P1', notes = 'Use the new logo' where id = %s$$,
  (select id from ids where title = 'B1 hook for P1'))), 1, 'the owner edits brief metadata');
reset role;

-- An admin manages briefs too.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930005","role":"authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.briefs where workspace_id = 930001), 11, 'an admin sees every brief of the workspace');
select is(pg_temp.error_hint($$select public.transition_brief(930002, 930401, 'cancel')$$),
  'P0002:brief_not_found', 'a W1 admin acting through another workspace id finds nothing');
reset role;

-- ===========================================================================
-- 2. Editor isolation (Ava, then Ben, then the outsider)
-- ===========================================================================
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930002","role":"authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.briefs), 8, 'Ava sees only her own briefs (F1-F4, F7, B1, B2, B4)');
select is((select count(*)::int from public.briefs where editor_id <> 930201), 0, 'Ava sees no other editor''s brief');
select is((select count(*)::int from public.brief_revisions), 2, 'Ava sees the revision rounds of her own briefs');
select is(pg_temp.error_code($$insert into public.briefs (workspace_id, editor_id, product_id, role, title)
  values (930001, 930201, 930301, 'hook', 'self-assigned')$$), '42501', 'an editor cannot create a brief');
select is(pg_temp.affected(format($$update public.briefs set due_at = now() + interval '30 days' where id = %s$$,
  (select id from ids where title = 'B1 hook for P1'))), 0, 'an editor cannot move a due date');
select is(pg_temp.error_code(format($$update public.briefs set status = 'approved' where id = %s$$,
  (select id from ids where title = 'B1 hook for P1'))), '42501', 'an editor cannot write status directly');
select is(pg_temp.error_hint(format($$select public.transition_brief(930001, %s, 'approve')$$,
  (select id from ids where title = 'B1 hook for P1'))), '42501:brief_manager_only', 'an editor cannot approve their own brief');
select is(pg_temp.error_hint(format($$select public.transition_brief(930001, %s, 'cancel')$$,
  (select id from ids where title = 'B1 hook for P1'))), '42501:brief_manager_only', 'an editor cannot cancel');
select is(pg_temp.error_hint(format($$select public.transition_brief(930001, %s, 'submit', 'https://drive.google.com/x')$$,
  (select id from ids where title = 'B1 hook for P1'))), '55000:brief_invalid_transition', 'an editor cannot submit before accepting');
select is((select (public.transition_brief(930001, (select id from ids where title = 'B1 hook for P1'), 'accept')).status::text),
  'in_progress', 'the editor accepts: in_progress');
select ok((select accepted_at between now() and clock_timestamp() from public.briefs where title = 'B1 hook for P1'),
  'accepting stamps accepted_at with the event time');
select is(pg_temp.error_hint(format($$select public.transition_brief(930001, %s, 'accept')$$,
  (select id from ids where title = 'B1 hook for P1'))), '55000:brief_invalid_transition', 'a brief is accepted only once');
select is(pg_temp.error_hint(format($$select public.transition_brief(930001, %s, 'submit', 'javascript:alert(1)')$$,
  (select id from ids where title = 'B1 hook for P1'))), '23514:invalid_drive_url', 'a javascript: Drive link is refused');
select is(pg_temp.error_hint(format($$select public.transition_brief(930001, %s, 'submit', 'http://drive.google.com/x')$$,
  (select id from ids where title = 'B1 hook for P1'))), '23514:invalid_drive_url', 'a plain http:// Drive link is refused');
select is(pg_temp.error_hint(format($$select public.transition_brief(930001, %s, 'submit', 'https://user@evil.example/x')$$,
  (select id from ids where title = 'B1 hook for P1'))), '23514:invalid_drive_url', 'a link with user info is refused');
select is(pg_temp.error_hint(format($$select public.transition_brief(930001, %s, 'submit')$$,
  (select id from ids where title = 'B1 hook for P1'))), '23514:invalid_drive_url', 'submitting needs a Drive link');
select is((select (public.transition_brief(930001, (select id from ids where title = 'B1 hook for P1'), 'submit',
  'https://drive.google.com/file/d/b1v1')).status::text), 'waiting_for_review', 'the editor submits: waiting_for_review');
select ok((select first_submitted_at between accepted_at and clock_timestamp()
                  and last_submitted_at = first_submitted_at
                  and drive_url = 'https://drive.google.com/file/d/b1v1'
           from public.briefs where title = 'B1 hook for P1'), 'the first submission stamps both submission times and the link');
select is(pg_temp.error_hint(format($$select public.transition_brief(930001, %s, 'request_revision')$$,
  (select id from ids where title = 'B1 hook for P1'))), '42501:brief_manager_only', 'an editor cannot request a revision');
select is(pg_temp.error_hint(format($$select public.transition_brief(930001, %s, 'submit', 'https://drive.google.com/x')$$,
  (select id from ids where title = 'B1 hook for P1'))), '55000:brief_invalid_transition', 'no second submission while waiting for review');
select is(pg_temp.error_hint(format($$select public.transition_brief(930001, %s, 'accept')$$,
  (select id from ids where title = 'B3 for Dan (no login)'))), 'P0002:brief_not_found', 'an editor cannot act on another editor''s brief');
reset role;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930003","role":"authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.briefs), 1, 'Ben sees only his own brief (F5)');
select is((select count(*)::int from public.brief_revisions), 0, 'Ben sees none of Ava''s revision rounds');
select is(pg_temp.error_hint(format($$select public.transition_brief(930001, %s, 'approve')$$,
  (select id from ids where title = 'B1 hook for P1'))), '42501:brief_manager_only',
  'Ben is refused approve by role, before any brief is looked up');
select is(pg_temp.error_hint(format($$select public.transition_brief(930001, %s, 'submit', 'https://drive.google.com/x')$$,
  (select id from ids where title = 'B1 hook for P1'))), 'P0002:brief_not_found', 'Ben cannot submit on Ava''s brief, nor learn it exists');
select is(pg_temp.error_hint(format($$select public.transition_brief(930001, %s, 'accept')$$,
  (select id from ids where title = 'B4 approve from wrong state'))), 'P0002:brief_not_found', 'Ben cannot accept Ava''s brief');
select is(pg_temp.error_hint($$select public.transition_brief(930001, 930401, 'submit', 'https://drive.google.com/x')$$),
  'P0002:brief_not_found', 'Ava''s closed brief is not found for Ben (not brief_closed: access before status)');
select is(pg_temp.error_hint($$select public.transition_brief(930001, 930405, 'cancel')$$),
  '42501:brief_manager_only', 'an editor is refused cancel on their own closed brief by role, before status');
reset role;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930004","role":"authenticated"}', true);
set local role authenticated;
select is((select count(*)::int from public.briefs), 0, 'an owner of another workspace sees no brief of W1');
select is(pg_temp.error_hint(format($$select public.transition_brief(930001, %s, 'approve')$$,
  (select id from ids where title = 'B1 hook for P1'))), 'P0002:brief_not_found', 'an outsider gets not found');
select is(pg_temp.error_hint(format($$select public.transition_brief(930002, %s, 'approve')$$,
  (select id from ids where title = 'B1 hook for P1'))), 'P0002:brief_not_found', 'a brief is not found through another workspace id');
select is(pg_temp.error_hint(format($$select public.transition_brief(930001, %s, 'accept')$$,
  (select id from ids where title = 'B1 hook for P1'))), 'P0002:brief_not_found', 'an outsider gets not found for editor steps too');
select is(pg_temp.error_hint($$select public.transition_brief(930001, 930401, 'cancel')$$),
  'P0002:brief_not_found', 'an outsider gets not found, not brief_closed, on a closed brief');
reset role;

set local role anon;
select is(pg_temp.error_code($$select count(*) from public.briefs$$), '42501', 'anon cannot read briefs');
select is(pg_temp.error_code($$select public.transition_brief(930001, 1, 'approve')$$), '42501', 'anon cannot call transition_brief');
reset role;

-- ===========================================================================
-- 3. Review loop (owner): revision rounds, approve, cancel, closed briefs
-- ===========================================================================
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930001","role":"authenticated"}', true);
set local role authenticated;
select is(pg_temp.error_hint(format($$select public.transition_brief(930001, %s, 'accept')$$,
  (select id from ids where title = 'B3 for Dan (no login)'))), '42501:brief_editor_only', 'an owner cannot accept for the editor');
select is(pg_temp.error_hint(format($$select public.transition_brief(930001, %s, 'approve')$$,
  (select id from ids where title = 'B4 approve from wrong state'))), '55000:brief_invalid_transition', 'only a brief waiting for review can be approved');
select is(pg_temp.error_hint(format($$select public.transition_brief(930001, %s, 'request_revision')$$,
  (select id from ids where title = 'B4 approve from wrong state'))), '55000:brief_invalid_transition', 'a revision needs a submission first');
select is(pg_temp.error_hint(format($$select public.transition_brief(930001, %s, 'request_revision', null, repeat('x', 5001))$$,
  (select id from ids where title = 'B1 hook for P1'))), '22023:invalid_feedback', 'feedback is at most 5000 characters');
select is((select (public.transition_brief(930001, (select id from ids where title = 'B1 hook for P1'), 'request_revision',
  null, '  Make the hook faster  ')).status::text), 'revising', 'the owner requests a revision: revising');
select is((select revision_count from public.briefs where title = 'B1 hook for P1'), 1, 'the revision count goes up');
select ok((select round_number = 1 and feedback = 'Make the hook faster' and requested_at between now() and clock_timestamp() and submitted_at is null
                  and requested_by = '00000000-0000-4000-8000-000000930001'
           from public.brief_revisions where brief_id = (select id from ids where title = 'B1 hook for P1')),
  'the round is open, with trimmed feedback and who asked');
select is(pg_temp.error_hint(format($$select public.transition_brief(930001, %s, 'approve')$$,
  (select id from ids where title = 'B1 hook for P1'))), '55000:brief_invalid_transition', 'a brief in revision cannot be approved');
reset role;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930002","role":"authenticated"}', true);
set local role authenticated;
select is((select feedback from public.brief_revisions where brief_id = (select id from ids where title = 'B1 hook for P1')),
  'Make the hook faster', 'the editor reads the feedback');
select is((select (public.transition_brief(930001, (select id from ids where title = 'B1 hook for P1'), 'submit',
  'https://drive.google.com/file/d/b1v2')).status::text), 'waiting_for_review', 'the editor resubmits: waiting_for_review');
select ok((select submitted_at between requested_at and clock_timestamp() and drive_url = 'https://drive.google.com/file/d/b1v2'
           from public.brief_revisions where brief_id = (select id from ids where title = 'B1 hook for P1') and round_number = 1),
  'the resubmission closes the round');
select is((select drive_url from public.briefs where title = 'B1 hook for P1'), 'https://drive.google.com/file/d/b1v2',
  'the brief keeps the latest Drive link');
reset role;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930001","role":"authenticated"}', true);
set local role authenticated;
select is((select (public.transition_brief(930001, (select id from ids where title = 'B1 hook for P1'), 'approve')).status::text),
  'approved', 'the owner approves: approved');
select ok((select approved_at between last_submitted_at and clock_timestamp() from public.briefs where title = 'B1 hook for P1'),
  'approving stamps approved_at');
select is(pg_temp.error_hint(format($$select public.transition_brief(930001, %s, 'cancel')$$,
  (select id from ids where title = 'B1 hook for P1'))), '55000:brief_closed', 'an approved brief cannot be cancelled');
select is(pg_temp.error_hint(format($$update public.briefs set title = 'renamed' where id = %s$$,
  (select id from ids where title = 'B1 hook for P1'))), '55000:brief_closed', 'an approved brief''s metadata is frozen');
select is((select (public.transition_brief(930001, (select id from ids where title = 'B2 to cancel'), 'cancel')).status::text),
  'cancelled', 'the owner cancels an assigned brief');
select is(pg_temp.error_hint(format($$select public.transition_brief(930001, %s, 'cancel')$$,
  (select id from ids where title = 'B2 to cancel'))), '55000:brief_closed', 'a cancelled brief stays cancelled');
reset role;

-- The state machine holds for every writer, not only through the RPC.
select is(pg_temp.error_hint(format($$update public.briefs set status = 'approved', approved_at = now(),
  accepted_at = now(), first_submitted_at = now(), last_submitted_at = now(), drive_url = 'https://a.example/x' where id = %s$$,
  (select id from ids where title = 'B4 approve from wrong state'))), '55000:brief_invalid_transition',
  'service-level writes cannot skip steps either');
select is(pg_temp.error_hint(format($$update public.briefs set editor_id = 930202 where id = %s$$,
  (select id from ids where title = 'B4 approve from wrong state'))), '23514:brief_immutable', 'a brief is never reassigned');
select is(pg_temp.error_hint(format($$update public.briefs set accepted_at = now() where id = %s$$,
  (select id from ids where title = 'B4 approve from wrong state'))), '55000:brief_invalid_transition',
  'workflow timestamps move only with a status step');
select is(pg_temp.error_hint($$update public.brief_revisions set submitted_at = now() where brief_id = 930402 and round_number = 1$$),
  '55000:brief_invalid_transition', 'a closed revision round never changes');
select is(pg_temp.error_hint($$update public.briefs set title = 'x' where id = 930401$$), '55000:brief_closed',
  'an approved brief never changes, even for the service role');

-- ===========================================================================
-- 4. Operations math (owner scoreboard)
-- ===========================================================================
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930001","role":"authenticated"}', true);
set local role authenticated;
create temp table sb on commit drop as
  select public.get_owner_scoreboard(930001, '2026-11-01', '2026-11-30') as doc;
create temp table sb_f1 on commit drop as
  select public.get_owner_scoreboard(930001, '2026-11-01', '2026-11-02') as doc;
create temp table sb_hook on commit drop as
  select public.get_owner_scoreboard(930001, '2026-11-01', '2026-11-30', null, 'hook') as doc;
create temp table sb_p3 on commit drop as
  select public.get_owner_scoreboard(930001, '2026-11-01', '2026-11-30', 930303) as doc;
create temp table detail on commit drop as
  select public.get_owner_editor_detail(930001, 930201, '2026-11-01', '2026-11-30') as doc;
reset role;

-- Ava, November: F1, F2, F3 (F4 is approved on Dec 1 UTC, F7 cancelled).
select is((pg_temp.editor_row(doc, 930201) -> 'operations' ->> 'completed_briefs')::int, 3,
  'completed briefs count approvals by UTC date, inclusive of the last day') from sb;
select is((pg_temp.editor_row(doc, 930201) -> 'operations' ->> 'avg_revisions')::numeric, 0.6667,
  'avg revisions = 2 rounds / 3 completed (0-revision briefs included)') from sb;
select is((pg_temp.editor_row(doc, 930201) -> 'operations' ->> 'first_pass_approval_rate_pct')::numeric, 66.67,
  'first-pass approval = 2 / 3') from sb;
-- Response Time is over the briefs ASSIGNED in November and accepted: F1-F4
-- (F4 counts although approved in December), not F7 (cancelled).
select is((pg_temp.editor_row(doc, 930201) -> 'operations' ->> 'avg_response_hours')::numeric, 3.25,
  'avg response = (4 + 3 + 5 + 1) / 4 hours over the assigned-in-period cohort') from sb;
select is((pg_temp.editor_row(doc, 930201) -> 'operations' ->> 'avg_creation_hours')::numeric, 26.00,
  'avg creation = (10 + 20 + 48) / 3 hours, accept to first submission') from sb;
select is((pg_temp.editor_row(doc, 930201) -> 'operations' ->> 'avg_revision_hours')::numeric, 9.00,
  'avg revision time = (4 + 14) / 2 rounds, never an average of brief averages') from sb;
select is((pg_temp.editor_row(doc, 930201) -> 'operations' ->> 'on_time_delivery_rate_pct')::numeric, 50.00,
  'on-time = 1 of the 2 briefs with a due date (final cut vs due time)') from sb;
-- 0.35 x 92.3077 (24/26) + 0.30 x 100 (1.5/0.67, capped) + 0.20 x 66.6667 (6/9) + 0.15 x 61.5385 (2/3.25)
select is((pg_temp.editor_row(doc, 930201) ->> 'operations_score')::numeric, 84.87,
  'operations score = weighted inverse scores against the workspace targets') from sb;
select is((pg_temp.editor_row(doc, 930201) ->> 'overall_score')::numeric,
  round(0.70 * (pg_temp.editor_row(doc, 930201) ->> 'creative_score')::numeric + 0.30 * 84.87, 2),
  'overall = 0.70 x creative + 0.30 x operations') from sb;
select ok((pg_temp.editor_row(doc, 930201) ->> 'creative_score') is not null, 'Ava has a creative score from A1') from sb;

-- Paused clock: F1 waited 19h for review, which never counts.
select is((pg_temp.editor_row(doc, 930201) -> 'operations' ->> 'avg_creation_hours')::numeric, 10.00,
  'F1 alone: creation is 10h, the 19h review wait is paused') from sb_f1;
select is((pg_temp.editor_row(doc, 930201) -> 'operations' ->> 'avg_revision_hours'), null,
  'no revision rounds: avg revision time is NULL, not 0') from sb_f1;
select is((pg_temp.editor_row(doc, 930201) -> 'operations' ->> 'first_pass_approval_rate_pct')::numeric, 100.00,
  'F1 alone: first-pass 100%') from sb_f1;
select is((pg_temp.editor_row(doc, 930201) -> 'operations' ->> 'on_time_delivery_rate_pct')::numeric, 100.00,
  'F1 alone: delivered before the due time') from sb_f1;
-- Without rounds the Revision Time weight drops out: 0.35 x 100 + 0.30 x 100 + 0.15 x 50 over 0.80.
select is((pg_temp.editor_row(doc, 930201) ->> 'operations_score')::numeric, 90.63,
  'components without data are left out and the weights re-normalised') from sb_f1;

-- Filters.
select is((pg_temp.editor_row(doc, 930201) -> 'operations' ->> 'completed_briefs')::int, 2,
  'role filter: only hook briefs (F1, F2)') from sb_hook;
select is((pg_temp.editor_row(doc, 930201) -> 'operations' ->> 'avg_revisions')::numeric, 1.0000,
  'role filter: 2 rounds / 2 hook briefs') from sb_hook;
select is((pg_temp.editor_row(doc, 930201) -> 'operations' ->> 'completed_briefs')::int, 0,
  'product filter: no brief for P3') from sb_p3;
select ok((pg_temp.editor_row(doc, 930201) -> 'operations_score') = 'null'::jsonb
          and (pg_temp.editor_row(doc, 930201) -> 'operations' -> 'avg_revisions') = 'null'::jsonb
          and (pg_temp.editor_row(doc, 930201) -> 'operations' -> 'on_time_delivery_rate_pct') = 'null'::jsonb,
  'no ops data at all: ops score and every ops rate NULL') from sb_p3;
select is((pg_temp.editor_row(doc, 930201) ->> 'overall_score'),
          (pg_temp.editor_row(doc, 930201) ->> 'creative_score'),
  'no completed brief: overall falls back to creative') from sb_p3;
select ok((pg_temp.editor_row(doc, 930201) -> 'matrix_quadrant') = 'null'::jsonb,
  'no completed brief: no quadrant') from sb_p3;

-- Ben: instant creation (actual 0 scores 100), no ads (creative NULL).
select is((pg_temp.editor_row(doc, 930202) -> 'operations' ->> 'avg_creation_hours')::numeric, 0.00,
  'Ben: creation 0 hours') from sb;
select is((pg_temp.editor_row(doc, 930202) ->> 'operations_score')::numeric, 90.63,
  'Ben: actual 0 scores 100, response 4h scores 50, re-normalised without revision time') from sb;
select is((pg_temp.editor_row(doc, 930202) ->> 'overall_score')::numeric, 90.63,
  'no creative score: overall falls back to operations') from sb;
select ok((pg_temp.editor_row(doc, 930202) -> 'matrix_quadrant') = 'null'::jsonb, 'no creative score: no quadrant') from sb;

-- Cal is archived but completed a brief in the period: still listed.
select is((pg_temp.editor_row(doc, 930203) -> 'operations' ->> 'completed_briefs')::int, 1,
  'an archived editor with a completed brief stays on the scoreboard') from sb;
-- Dan is active with nothing done: listed, ops NULL.
select ok((pg_temp.editor_row(doc, 930204) -> 'operations_score') = 'null'::jsonb
          and (pg_temp.editor_row(doc, 930204) -> 'operations' ->> 'completed_briefs')::int = 0,
  'an active editor with no completed brief: ops NULL') from sb;
select set_eq(
  $$select jsonb_object_keys(pg_temp.editor_row(doc, 930201) -> 'operations') from sb$$,
  array['completed_briefs', 'avg_revisions', 'first_pass_approval_rate_pct', 'avg_response_hours',
        'avg_creation_hours', 'avg_revision_hours', 'on_time_delivery_rate_pct'],
  'the owner row nests exactly the operations metrics');
select is(doc -> 'editor' -> 'operations', pg_temp.editor_row((select doc from sb), 930201) -> 'operations',
  'the editor detail carries the same operations metrics') from detail;
select is(doc -> 'editor' ->> 'operations_score', '84.87', 'the editor detail carries the same operations score') from detail;

-- Quadrants: Ava's creative C and ops 84.87 against the split.
create temp table ava on commit drop as
  select (pg_temp.editor_row(doc, 930201) ->> 'creative_score')::numeric as creative from sb;
update public.workspace_settings set matrix_split_score = 1 where workspace_id = 930001;
select is((select pg_temp.editor_row(public.get_owner_scoreboard(930001, '2026-11-01', '2026-11-30'), 930201) ->> 'matrix_quadrant'),
  'a_player', 'both scores at or above the split: a_player');
update public.workspace_settings set matrix_split_score = 100 where workspace_id = 930001;
select is((select pg_temp.editor_row(public.get_owner_scoreboard(930001, '2026-11-01', '2026-11-30'), 930201) ->> 'matrix_quadrant'),
  'at_risk', 'both below the split: at_risk');
update public.workspace_settings
   set matrix_split_score = (select round((least(creative, 84.87) + greatest(creative, 84.87)) / 2, 2) from ava)
 where workspace_id = 930001;
select is((select pg_temp.editor_row(public.get_owner_scoreboard(930001, '2026-11-01', '2026-11-30'), 930201) ->> 'matrix_quadrant'),
  (select case when creative > 84.87 then 'slow_winner' else 'fast_grinder' end from ava),
  'one score above the split: slow_winner (creative) or fast_grinder (operations)');
select ok((select creative <> 84.87 from ava), 'the split test separates the two scores');
-- Weights are the workspace's: 50 / 50.
update public.workspace_settings set creative_weight = 0.5, operations_weight = 0.5, matrix_split_score = 70
 where workspace_id = 930001;
select is((select (pg_temp.editor_row(public.get_owner_scoreboard(930001, '2026-11-01', '2026-11-30'), 930201) ->> 'overall_score')::numeric),
  (select round(0.5 * creative + 0.5 * 84.87, 2) from ava), 'overall uses the workspace creative / operations weights');
-- Ops weights and targets are the workspace's: response target 4h -> response 100.
update public.workspace_settings set target_response_hours = 4 where workspace_id = 930001;
select is((select (pg_temp.editor_row(public.get_owner_scoreboard(930001, '2026-11-01', '2026-11-30'), 930201) ->> 'operations_score')::numeric),
  90.64, 'operations score uses the workspace targets (0.35 x 92.31 + 0.30 x 100 + 0.20 x 66.67 + 0.15 x 100)');
update public.workspace_settings
   set target_response_hours = 2, creative_weight = 0.7, operations_weight = 0.3
 where workspace_id = 930001;

-- ===========================================================================
-- 5. Editor RPC: own Operations, no money
-- ===========================================================================
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930002","role":"authenticated"}', true);
set local role authenticated;
create temp table mine on commit drop as
  select public.get_my_editor_performance(930001, '2026-11-01', '2026-11-30') as doc;
reset role;
select is((doc ->> 'operations_score')::numeric, 84.87, 'the editor sees their own operations score') from mine;
select is(doc -> 'operations', pg_temp.editor_row((select doc from sb), 930201) -> 'operations',
  'the editor sees the same operations metrics as the owner (no filters)') from mine;
select is((doc ->> 'overall_score')::numeric, round(0.70 * (doc ->> 'creative_score')::numeric + 0.30 * 84.87, 2),
  'the editor sees their own overall score') from mine;
select is(
  (select count(*)::int from mine, pg_temp.json_keys(mine.doc) k
   where k ~ '(spend|purchase|roas|cpa|cpc|cpm|target_achievement|actions|action_values|revenue|currency)'),
  0, 'the editor payload still has no financial key at any depth');
select set_eq(
  $$select jsonb_object_keys(doc) from mine$$,
  array['editor_id', 'display_name', 'level', 'avatar_url', 'date_from', 'date_to', 'settling_since', 'attribution_settling',
        'hook_rate_pct', 'hold_rate_pct', 'win_rate_pct', 'total_units',
        'approved_videos', 'creative_score', 'operations_score', 'volume_score', 'overall_score',
        'operations', 'low_data', 'videos'],
  'the editor payload has exactly the allow-listed keys');

-- Ben has no ads: overall is his operations score.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930003","role":"authenticated"}', true);
set local role authenticated;
create temp table ben on commit drop as
  select public.get_my_editor_performance(930001, '2026-11-01', '2026-11-30') as doc;
reset role;
select ok((doc -> 'creative_score') = 'null'::jsonb and (doc ->> 'overall_score')::numeric = 90.63,
  'an editor with no creative score sees overall = operations') from ben;

-- ===========================================================================
-- 6. Event time: one timestamp read after the lock, never before the step
--    it follows. Fixtures sit in the future (as postgres), so the wall clock
--    is behind them; plain now() would break the timestamp CHECKs.
-- ===========================================================================
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930001","role":"authenticated"}', true);
insert into public.briefs
  (id, workspace_id, editor_id, product_id, role, title, status, assigned_at, accepted_at)
overriding system value values
  (930410, 930001, 930201, 930301, 'hook', 'M1 future clock', 'in_progress',
   now() + interval '1 hour', now() + interval '2 hours'),
  (930411, 930001, 930201, 930301, 'hook', 'M2 future cancel', 'assigned', now() + interval '3 hours', null),
  (930412, 930001, 930201, 930301, 'hook', 'M3 future accept', 'assigned', now() + interval '4 hours', null);

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930002","role":"authenticated"}', true);
set local role authenticated;
select is((select (public.transition_brief(930001, 930412, 'accept')).status::text), 'in_progress',
  'accepting a brief assigned "later" than the clock succeeds');
select is((select (public.transition_brief(930001, 930410, 'submit', 'https://drive.google.com/file/d/m1v1')).status::text),
  'waiting_for_review', 'submitting after a "later" acceptance succeeds');
reset role;
select ok((select accepted_at = assigned_at from public.briefs where id = 930412),
  'accept: the event time is raised to assigned_at, never before it');
select ok((select first_submitted_at = accepted_at and last_submitted_at = accepted_at from public.briefs where id = 930410),
  'submit: the event time is raised to accepted_at, never before it');

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930001","role":"authenticated"}', true);
set local role authenticated;
select is((select (public.transition_brief(930001, 930410, 'request_revision', null, 'again')).status::text), 'revising',
  'requesting a revision succeeds');
reset role;
select ok((select r.requested_at >= b.last_submitted_at
           from public.brief_revisions r join public.briefs b on b.id = r.brief_id
           where r.brief_id = 930410 and r.round_number = 1),
  'request_revision: requested_at is never before the last submission');

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930002","role":"authenticated"}', true);
set local role authenticated;
select is((select (public.transition_brief(930001, 930410, 'submit', 'https://drive.google.com/file/d/m1v2')).status::text),
  'waiting_for_review', 'resubmitting succeeds');
reset role;
select ok((select r.submitted_at >= r.requested_at and b.last_submitted_at = r.submitted_at
                  and b.first_submitted_at <= b.last_submitted_at
           from public.brief_revisions r join public.briefs b on b.id = r.brief_id
           where r.brief_id = 930410 and r.round_number = 1),
  'submit in revision: the round closes no earlier than it opened, with the brief''s last submission');
select ok((select r.submitted_by = '00000000-0000-4000-8000-000000930002' and b.last_submitted_by = r.submitted_by
           from public.brief_revisions r join public.briefs b on b.id = r.brief_id
           where r.brief_id = 930410 and r.round_number = 1),
  'the round and the brief record who submitted');

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930001","role":"authenticated"}', true);
set local role authenticated;
select is((select (public.transition_brief(930001, 930410, 'approve')).status::text), 'approved', 'approving succeeds');
select is((select (public.transition_brief(930001, 930411, 'cancel')).status::text), 'cancelled', 'cancelling succeeds');
reset role;
select ok((select assigned_at <= accepted_at and accepted_at <= first_submitted_at
                  and first_submitted_at <= last_submitted_at and last_submitted_at <= approved_at
           from public.briefs where id = 930410),
  'approve: every timestamp of the brief is in step order');
select ok((select cancelled_at >= assigned_at from public.briefs where id = 930411),
  'cancel: the event time is raised to the latest existing timestamp');
select ok((select updated_at >= approved_at and updated_at >= last_submitted_at from public.briefs where id = 930410),
  'updated_at is never before a workflow timestamp');
-- A metadata edit on a brief whose timestamps are ahead of the clock.
create temp table m3_before on commit drop as select updated_at from public.briefs where id = 930412;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930001","role":"authenticated"}', true);
set local role authenticated;
select is(pg_temp.affected($$update public.briefs set notes = 'later' where id = 930412$$), 1, 'the owner edits M3''s notes');
reset role;
select ok((select b.updated_at >= b.accepted_at and b.updated_at >= m.updated_at
           from public.briefs b, m3_before m where b.id = 930412),
  'a metadata edit never moves updated_at back, nor before accepted_at');

-- ===========================================================================
-- 7. No self-approval: an admin who is also an editor (Mia)
-- ===========================================================================
insert into public.editors (id, workspace_id, user_id, display_name) overriding system value values
  (930206, 930001, '00000000-0000-4000-8000-000000930005', 'Mia (admin)');
insert into public.briefs
  (id, workspace_id, editor_id, product_id, role, title, status, assigned_at, accepted_at,
   first_submitted_at, last_submitted_at, drive_url)
overriding system value values
  (930430, 930001, 930206, 930301, 'hook', 'S1 admin''s own', 'waiting_for_review', '2026-12-02 00:00Z',
   '2026-12-02 01:00Z', '2026-12-02 02:00Z', '2026-12-02 02:00Z', 'https://drive.google.com/file/d/s1'),
  (930431, 930001, 930206, 930301, 'hook', 'S2 own after archive', 'waiting_for_review', '2026-12-02 00:00Z',
   '2026-12-02 01:00Z', '2026-12-02 02:00Z', '2026-12-02 02:00Z', 'https://drive.google.com/file/d/s2'),
  (930432, 930001, 930201, 930301, 'hook', 'S3 Ava''s', 'waiting_for_review', '2026-12-02 00:00Z',
   '2026-12-02 01:00Z', '2026-12-02 02:00Z', '2026-12-02 02:00Z', 'https://drive.google.com/file/d/s3');
insert into public.briefs
  (id, workspace_id, editor_id, product_id, role, title, status, assigned_at, accepted_at)
overriding system value values
  (930433, 930001, 930206, 930301, 'hook', 'S4 submitted, then unlinked', 'in_progress', '2026-12-02 00:00Z', '2026-12-02 01:00Z');

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930005","role":"authenticated"}', true);
set local role authenticated;
select is(pg_temp.error_hint($$select public.transition_brief(930001, 930430, 'approve')$$),
  '42501:cannot_self_approve', 'an admin linked to the brief''s editor cannot approve it');
select is((select status::text from public.briefs where id = 930430), 'waiting_for_review', 'the brief stays in review');
select is((select (public.transition_brief(930001, 930432, 'approve')).status::text), 'approved',
  'the same admin approves another editor''s brief');
select is((select (public.transition_brief(930001, 930433, 'submit', 'https://drive.google.com/file/d/s4')).status::text),
  'waiting_for_review', 'the admin submits S4 as its editor');
reset role;
select is((select last_submitted_by from public.briefs where id = 930433), '00000000-0000-4000-8000-000000930005'::uuid,
  'the brief records the admin as its submitter');

update public.editors set is_active = false where id = 930206;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930005","role":"authenticated"}', true);
set local role authenticated;
select is(pg_temp.error_hint($$select public.transition_brief(930001, 930431, 'approve')$$),
  '42501:cannot_self_approve', 'an archived editor link still blocks self-approval');
reset role;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930001","role":"authenticated"}', true);
set local role authenticated;
select is((select (public.transition_brief(930001, 930430, 'approve')).status::text), 'approved',
  'the owner (not linked to the editor) approves it');
reset role;

-- Unlinking, then rebinding, the editor profile after submitting changes nothing.
update public.editors set user_id = null where id = 930206;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930005","role":"authenticated"}', true);
set local role authenticated;
select is(pg_temp.error_hint($$select public.transition_brief(930001, 930433, 'approve')$$),
  '42501:cannot_self_approve', 'the submitter cannot approve after the editor profile is unlinked');
reset role;
insert into auth.users (id, email) values ('00000000-0000-4000-8000-000000930006', 'new-mia@example.test');
update public.editors set user_id = '00000000-0000-4000-8000-000000930006' where id = 930206;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930005","role":"authenticated"}', true);
set local role authenticated;
select is(pg_temp.error_hint($$select public.transition_brief(930001, 930433, 'approve')$$),
  '42501:cannot_self_approve', 'the submitter cannot approve after the profile is rebound to someone else');
reset role;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930001","role":"authenticated"}', true);
set local role authenticated;
select is((select (public.transition_brief(930001, 930433, 'approve')).status::text), 'approved',
  'another manager approves S4');
reset role;
select ok(not has_column_privilege('authenticated', 'public.briefs', 'last_submitted_by', 'update')
          and not has_column_privilege('authenticated', 'public.briefs', 'last_submitted_by', 'insert'),
  'users cannot write last_submitted_by directly');
select is(pg_temp.error_hint($$update public.briefs set last_submitted_by = '00000000-0000-4000-8000-000000930001' where id = 930412$$),
  '55000:brief_invalid_transition', 'last_submitted_by moves only with a status step, even for the service role');

-- The lock is scoped to the caller's rights (no second session here to
-- observe blocking, so the query shape is pinned).
select ok(
  (select prosrc ~ 'and \(v_manager or b\.editor_id = any \(v_editor_ids\)\)\s+for update'
   from pg_proc where oid = 'public.transition_brief(bigint, bigint, public.brief_action, text, text)'::regprocedure),
  'transition_brief locks only a row the caller is authorised for');

-- ===========================================================================
-- 8. Response Time cohort: briefs ASSIGNED in the period (Ben, October)
--   R1 cta P1: accepted after 6h, still open      -> counts
--   R2 cta P1: never accepted                     -> left out (no response yet)
--   R3 body P3: accepted after 2h, still open     -> counts
--   R4 cta P1: accepted after 10h, then cancelled -> left out
-- ===========================================================================
insert into public.briefs
  (id, workspace_id, editor_id, product_id, role, title, status, assigned_at, accepted_at, cancelled_at)
overriding system value values
  (930420, 930001, 930202, 930301, 'cta', 'R1 accepted, open', 'in_progress', '2026-10-10 00:00Z', '2026-10-10 06:00Z', null),
  (930421, 930001, 930202, 930301, 'cta', 'R2 not answered', 'assigned', '2026-10-11 00:00Z', null, null),
  (930422, 930001, 930202, 930303, 'body', 'R3 other product', 'in_progress', '2026-10-12 00:00Z', '2026-10-12 02:00Z', null),
  (930423, 930001, 930202, 930301, 'cta', 'R4 cancelled', 'cancelled', '2026-10-13 00:00Z', '2026-10-13 10:00Z', '2026-10-13 11:00Z');

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930001","role":"authenticated"}', true);
set local role authenticated;
create temp table sb_oct on commit drop as
  select public.get_owner_scoreboard(930001, '2026-10-01', '2026-10-31') as doc;
create temp table sb_oct_p1 on commit drop as
  select public.get_owner_scoreboard(930001, '2026-10-01', '2026-10-31', 930301) as doc;
create temp table sb_oct_body on commit drop as
  select public.get_owner_scoreboard(930001, '2026-10-01', '2026-10-31', null, 'body') as doc;
create temp table sb_dec on commit drop as
  select public.get_owner_scoreboard(930001, '2026-12-01', '2026-12-01') as doc;
reset role;

select is((pg_temp.editor_row(doc, 930202) -> 'operations' ->> 'avg_response_hours')::numeric, 4.00,
  'accepted but unapproved briefs count: (6 + 2) / 2, unanswered and cancelled left out') from sb_oct;
select is((pg_temp.editor_row(doc, 930202) -> 'operations' ->> 'completed_briefs')::int, 0,
  'nothing approved in October') from sb_oct;
select is((pg_temp.editor_row(doc, 930202) ->> 'operations_score')::numeric, 50.00,
  'with only response data, the score is the response score (2h target / 4h)') from sb_oct;
select is((pg_temp.editor_row(doc, 930202) -> 'operations' ->> 'avg_response_hours')::numeric, 6.00,
  'the product filter applies to the response cohort') from sb_oct_p1;
select is((pg_temp.editor_row(doc, 930202) -> 'operations' ->> 'avg_response_hours')::numeric, 2.00,
  'the role filter applies to the response cohort') from sb_oct_body;
-- F4 was assigned in November and approved on 2026-12-01.
select is((pg_temp.editor_row(doc, 930201) -> 'operations' ->> 'completed_briefs')::int, 1,
  'F4 completes in December') from sb_dec;
select ok((pg_temp.editor_row(doc, 930201) -> 'operations' -> 'avg_response_hours') = 'null'::jsonb,
  'F4''s response stays in November, its assignment period') from sb_dec;

-- Approving R1 later does not move it between cohorts.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930003","role":"authenticated"}', true);
set local role authenticated;
select is((select (public.transition_brief(930001, 930420, 'submit', 'https://drive.google.com/file/d/r1')).status::text),
  'waiting_for_review', 'Ben submits R1');
reset role;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930001","role":"authenticated"}', true);
set local role authenticated;
select is((select (public.transition_brief(930001, 930420, 'approve')).status::text), 'approved', 'the owner approves R1');
select is((select pg_temp.editor_row(public.get_owner_scoreboard(930001, '2026-10-01', '2026-10-31'), 930202)
                  -> 'operations' ->> 'avg_response_hours')::numeric,
  4.00, 'a later approval leaves the October response cohort unchanged');
reset role;

-- ===========================================================================
-- 9. Privileges
-- ===========================================================================
select ok(not has_function_privilege('authenticated', 'private.analytics_ops(bigint, date, date, bigint, public.editor_role, bigint)', 'execute'),
  'authenticated cannot call the ops helper');
select ok(not has_function_privilege('authenticated', 'private.analytics_editor_rollup(bigint, date, date, bigint, public.editor_role, bigint)', 'execute'),
  'authenticated cannot call the replaced rollup');
select ok(not has_function_privilege('anon', 'public.transition_brief(bigint, bigint, public.brief_action, text, text)', 'execute'),
  'anon cannot call transition_brief');
select ok(not has_table_privilege('authenticated', 'public.brief_revisions', 'insert'),
  'users cannot write revision rounds directly');
select ok(not has_table_privilege('authenticated', 'public.briefs', 'delete'), 'briefs are cancelled, never deleted');
select ok(not has_column_privilege('authenticated', 'public.briefs', 'status', 'update'), 'users cannot update status');
select ok(not has_column_privilege('authenticated', 'public.briefs', 'editor_id', 'update'), 'users cannot update editor_id');

-- private.is_https_url accepts exactly what the API's Zod check accepts
-- (src/lib/briefs/briefs.test.ts uses the same cases).
select is(
  array(select u from unnest(array[
    'https://drive.google.com/file/d/abc123/view?usp=sharing',
    'https://docs.google.com/document/d/1/edit#heading=h.1',
    'https://example.com',
    'https://sub.example.co.uk:8443/a/b?c=d',
    'HTTPS://Drive.Google.com/x',
    'https://example.com/' || repeat('a', 2028),
    'https://example.com/' || repeat(U&'\+01F600', 2028)
  ]) as u where not private.is_https_url(u)),
  '{}'::text[],
  'is_https_url accepts https links with a DNS host (up to 2048 characters)');
select is(
  array(select u from unnest(array[
    'http://drive.google.com/file/d/abc', 'javascript:alert(1)', 'data:text/html,hi', 'ftp://example.com/file',
    'drive.google.com/file/d/abc', 'https:drive.google.com/x', 'https:/drive.google.com/x', 'https://drive.google.com\x',
    'https://example.c/x', 'https://example.com./x', 'https://example.com:/x', 'https://127.0.0.1/x', 'https://localhost/x',
    'https://user:pw@drive.google.com/x', 'https://user@drive.google.com/x', 'https://drive.google.com/a b', '',
    'https://example.com/' || repeat('a', 2029),
    'https://example.com/' || repeat(U&'\+01F600', 2029)
  ]) as u where private.is_https_url(u)),
  '{}'::text[],
  'is_https_url refuses every other link');

-- ===========================================================================
-- 10. Deleting an account never rewrites a closed brief
--   Dee (admin) creates two briefs, asks for a revision, approves one; Eli
--   (editor) accepts and submits twice; Fay (admin) cancels the other. Actor
--   columns are uuid snapshots with no FK, so deleting all three accounts
--   leaves the closed briefs and rounds untouched.
-- ===========================================================================
insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-000000930007', 'dee@example.test'),
  ('00000000-0000-4000-8000-000000930008', 'eli@example.test'),
  ('00000000-0000-4000-8000-000000930009', 'fay@example.test');
insert into public.workspace_members (workspace_id, user_id, role) values
  (930001, '00000000-0000-4000-8000-000000930007', 'admin'),
  (930001, '00000000-0000-4000-8000-000000930008', 'editor'),
  (930001, '00000000-0000-4000-8000-000000930009', 'admin');
insert into public.editors (id, workspace_id, user_id, display_name) overriding system value values
  (930207, 930001, '00000000-0000-4000-8000-000000930008', 'Eli');

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930007","role":"authenticated"}', true);
set local role authenticated;
insert into public.briefs (workspace_id, editor_id, product_id, role, title)
values (930001, 930207, 930301, 'hook', 'D1 approved'), (930001, 930207, 930301, 'cta', 'D2 cancelled');
reset role;
create temp table del_ids on commit drop as
  select title, id from public.briefs where workspace_id = 930001 and title in ('D1 approved', 'D2 cancelled');
grant select on del_ids to authenticated;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930008","role":"authenticated"}', true);
set local role authenticated;
select public.transition_brief(930001, (select id from del_ids where title = 'D1 approved'), 'accept');
select public.transition_brief(930001, (select id from del_ids where title = 'D1 approved'), 'submit', 'https://drive.google.com/file/d/d1a');
reset role;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930007","role":"authenticated"}', true);
set local role authenticated;
select public.transition_brief(930001, (select id from del_ids where title = 'D1 approved'), 'request_revision', null, 'Tighter hook');
reset role;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930008","role":"authenticated"}', true);
set local role authenticated;
select public.transition_brief(930001, (select id from del_ids where title = 'D1 approved'), 'submit', 'https://drive.google.com/file/d/d1b');
reset role;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930007","role":"authenticated"}', true);
set local role authenticated;
select is((select (public.transition_brief(930001, (select id from del_ids where title = 'D1 approved'), 'approve')).status::text),
  'approved', 'Dee approves D1 after one revision round');
reset role;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000930009","role":"authenticated"}', true);
set local role authenticated;
select is((select (public.transition_brief(930001, (select id from del_ids where title = 'D2 cancelled'), 'cancel')).status::text),
  'cancelled', 'Fay cancels D2');
reset role;

create temp table del_before on commit drop as
  select b.id, b.status, b.created_by, b.last_submitted_by, b.updated_at, b.approved_at, b.cancelled_at
  from public.briefs b join del_ids using (id);
create temp table del_rounds_before on commit drop as
  select r.id, r.requested_by, r.submitted_by, r.submitted_at, r.drive_url
  from public.brief_revisions r join del_ids d on d.id = r.brief_id;
select is((select count(*)::int from del_rounds_before where submitted_by is not null), 1,
  'D1 has a submitted revision round');

select lives_ok(
  $$delete from auth.users where id in ('00000000-0000-4000-8000-000000930007',
    '00000000-0000-4000-8000-000000930008', '00000000-0000-4000-8000-000000930009')$$,
  'deleting the creator, submitter, reviewer, approver and canceller accounts succeeds');
select is((select count(*)::int from auth.users where id in ('00000000-0000-4000-8000-000000930007',
    '00000000-0000-4000-8000-000000930008', '00000000-0000-4000-8000-000000930009')), 0,
  'the three accounts are gone');
select is((select user_id from public.editors where id = 930207), null::uuid,
  'Eli''s editor profile stays, without a login');
select set_eq(
  $$select b.id, b.status, b.created_by, b.last_submitted_by, b.updated_at, b.approved_at, b.cancelled_at
    from public.briefs b join del_ids using (id)$$,
  $$select * from del_before$$,
  'the closed briefs are unchanged, actor uuids included');
select set_eq(
  $$select r.id, r.requested_by, r.submitted_by, r.submitted_at, r.drive_url
    from public.brief_revisions r join del_ids d on d.id = r.brief_id$$,
  $$select * from del_rounds_before$$,
  'the revision rounds are unchanged, actor uuids included');
select is(
  (select array[b.created_by, b.last_submitted_by, r.requested_by, r.submitted_by]
   from public.briefs b join public.brief_revisions r on r.brief_id = b.id
   where b.id = (select id from del_ids where title = 'D1 approved')),
  array['00000000-0000-4000-8000-000000930007', '00000000-0000-4000-8000-000000930008',
        '00000000-0000-4000-8000-000000930007', '00000000-0000-4000-8000-000000930008']::uuid[],
  'D1 keeps the deleted creator, submitter and reviewer uuids');
select is(
  (select count(*)::int from information_schema.referential_constraints rc
   join information_schema.key_column_usage k
     on k.constraint_name = rc.constraint_name and k.constraint_schema = rc.constraint_schema
   where k.table_schema = 'public' and k.table_name in ('briefs', 'brief_revisions')
     and k.column_name in ('created_by', 'last_submitted_by', 'requested_by', 'submitted_by')), 0,
  'no actor column on briefs or brief_revisions has a foreign key');

select * from finish();
rollback;
