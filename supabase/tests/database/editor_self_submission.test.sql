-- pgTAP: migration 20261220191523_editor_self_submitted_briefs.
--   - submit_editor_brief: happy path (row shape, trimmed input, caller as
--     creator and submitter), input checks, inactive / foreign product,
--     unlinked or archived editor, outsider, not signed in;
--   - review by an Owner/Admin through transition_brief: approve,
--     request_revision + resubmit, cancel; self-approval refused, also for a
--     dual-role Admin + Editor; accept / submit refused while waiting;
--   - guards: no client can write source (column grants), an
--     editor_submitted row must be born waiting_for_review and submitted by
--     the editor's linked user (every writer), source is immutable, the
--     shape CHECK holds in later statuses;
--   - Operations / Volume fairness: self-submitted briefs are outside
--     Response and Creation Time (never 0h), count in revision metrics, and
--     count once in approved_videos; a waiting one is not eligible;
--   - get_workspace_product_options: id, name, is_active only, ordered by
--     name, for editor and admin; outsider refused; products RLS unchanged.
-- Run with `npx supabase test db` (Docker).
begin;
create extension if not exists pgtap with schema extensions;
select plan(70);

-- ---------------------------------------------------------------------------
-- Fixtures
--   W1 950001: owner O, admin M, editor Ava (editor 950201), dual-role admin
--              Dee (linked to editor 950203), editor member Una with no
--              editor row, editor member Zed (editor 950204, archived).
--   W2 950002: owner X (outsider to W1), product 950304.
--   Products (W1): 950301 'Bravo' active, 950302 'Alpha' archived,
--              950303 'Charlie' active.
-- ---------------------------------------------------------------------------
insert into public.workspaces (id, name) overriding system value values (950001, 'W1'), (950002, 'W2');
insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-000000950001', 'owner@example.test'),
  ('00000000-0000-4000-8000-000000950002', 'ava@example.test'),
  ('00000000-0000-4000-8000-000000950003', 'una@example.test'),
  ('00000000-0000-4000-8000-000000950004', 'outsider@example.test'),
  ('00000000-0000-4000-8000-000000950005', 'admin@example.test'),
  ('00000000-0000-4000-8000-000000950006', 'dee@example.test'),
  ('00000000-0000-4000-8000-000000950007', 'zed@example.test');
insert into public.workspace_members (workspace_id, user_id, role) values
  (950001, '00000000-0000-4000-8000-000000950001', 'owner'),
  (950001, '00000000-0000-4000-8000-000000950002', 'editor'),
  (950001, '00000000-0000-4000-8000-000000950003', 'editor'),
  (950001, '00000000-0000-4000-8000-000000950005', 'admin'),
  (950001, '00000000-0000-4000-8000-000000950006', 'admin'),
  (950001, '00000000-0000-4000-8000-000000950007', 'editor'),
  (950002, '00000000-0000-4000-8000-000000950004', 'owner');
insert into public.editors (id, workspace_id, user_id, display_name, weekly_output_target, is_active)
overriding system value values
  (950201, 950001, '00000000-0000-4000-8000-000000950002', 'Ava', 7, true),
  (950202, 950001, null, 'Bo', null, true),
  (950203, 950001, '00000000-0000-4000-8000-000000950006', 'Dee', null, true),
  (950204, 950001, '00000000-0000-4000-8000-000000950007', 'Zed', null, false);
insert into public.products (id, workspace_id, name, is_active, breakeven_roas, target_roas)
overriding system value values
  (950301, 950001, 'Bravo', true, 1.5, 2.5),
  (950302, 950001, 'Alpha', false, null, null),
  (950303, 950001, 'Charlie', true, null, null),
  (950304, 950002, 'Other', true, null, null);

-- Helpers (run as postgres).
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
-- SQLSTATE only (privilege refusals carry a version-dependent hint).
create function pg_temp.error_code(stmt text)
returns text language plpgsql as $$
begin
  execute stmt;
  return null;
exception when others then
  return sqlstate;
end;
$$;

-- ---------------------------------------------------------------------------
-- 1. Ava submits a deliverable.
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950002","role":"authenticated"}', true);
set local role authenticated;

create temp table s1 on commit drop as
  select * from public.submit_editor_brief(
    950001, 950301, 'hook', '  First cut  ', ' https://drive.google.com/file/d/s1 ', 'Hook test');

select is((select source::text from s1), 'editor_submitted', 'submit: source is editor_submitted');
select is((select status::text from s1), 'waiting_for_review', 'submit: starts waiting_for_review');
select is((select editor_id from s1), 950201::bigint, 'submit: the caller''s editor row');
select is((select accepted_at from s1), null, 'submit: never accepted');
select ok((select first_submitted_at = assigned_at and last_submitted_at = assigned_at from s1),
          'submit: assigned, first and last submitted at one instant');
select ok((select last_submitted_by = '00000000-0000-4000-8000-000000950002'
                  and created_by = '00000000-0000-4000-8000-000000950002' from s1),
          'submit: the caller is creator and submitter');
select is((select title from s1), 'First cut', 'submit: title trimmed');
select is((select drive_url from s1), 'https://drive.google.com/file/d/s1', 'submit: drive_url trimmed');
select is((select notes from s1), 'Hook test', 'submit: notes kept');
select is((select revision_count from s1), 0, 'submit: no revision rounds');
select is((select count(*)::int from public.briefs where id = (select id from s1)), 1,
          'submit: Ava sees her submission under RLS');

-- More submissions for the review paths.
create temp table s2 on commit drop as
  select * from public.submit_editor_brief(950001, 950301, 'body', 'Second', 'https://drive.google.com/file/d/s2');
create temp table s3 on commit drop as
  select * from public.submit_editor_brief(950001, 950303, 'cta', 'Third', 'https://drive.google.com/file/d/s3', null);
select is((select notes from s2), null, 'submit: notes default to NULL');

-- Waiting: the editor can't accept or submit it again, nor approve it.
select is(pg_temp.error_hint(format($$select public.transition_brief(950001, %s, 'accept')$$, (select id from s1))),
          '55000:brief_invalid_transition', 'accept on a self-submitted brief is refused');
select is(pg_temp.error_hint(format($$select public.transition_brief(950001, %s, 'submit', 'https://drive.google.com/x')$$, (select id from s1))),
          '55000:brief_invalid_transition', 'resubmit while waiting is refused');
select is(pg_temp.error_hint(format($$select public.transition_brief(950001, %s, 'approve')$$, (select id from s1))),
          '42501:brief_manager_only', 'an editor can''t approve their own submission');

-- Input checks.
select is(pg_temp.error_hint($$select public.submit_editor_brief(950001, 950301, 'hook', '   ', 'https://drive.google.com/x')$$),
          '22023:invalid_title', 'blank title refused');
select is(pg_temp.error_hint(format($$select public.submit_editor_brief(950001, 950301, 'hook', %L, 'https://drive.google.com/x')$$, repeat('t', 201))),
          '22023:invalid_title', 'title over 200 characters refused');
select is(pg_temp.error_hint(format($$select public.submit_editor_brief(950001, 950301, 'hook', %L, 'https://drive.google.com/x')$$, repeat('t', 200))),
          null, 'title of 200 characters accepted');
select is(pg_temp.error_hint($$select public.submit_editor_brief(950001, 950301, 'hook', 'T', 'http://drive.google.com/x')$$),
          '23514:invalid_drive_url', 'http:// link refused');
select is(pg_temp.error_hint($$select public.submit_editor_brief(950001, 950301, 'hook', 'T', null)$$),
          '23514:invalid_drive_url', 'missing link refused');
select is(pg_temp.error_hint(format($$select public.submit_editor_brief(950001, 950301, 'hook', 'T', 'https://drive.google.com/x', %L)$$, repeat('n', 5001))),
          '22023:invalid_notes', 'notes over 5000 characters refused');
select is(pg_temp.error_hint($$select public.submit_editor_brief(950001, 950301, null, 'T', 'https://drive.google.com/x')$$),
          '22023:invalid_role', 'missing role refused');
select is(pg_temp.error_hint($$select public.submit_editor_brief(950001, 950302, 'hook', 'T', 'https://drive.google.com/x')$$),
          '23514:product_archived', 'archived product refused');
select is(pg_temp.error_hint($$select public.submit_editor_brief(950001, 950304, 'hook', 'T', 'https://drive.google.com/x')$$),
          'P0002:product_not_found', 'another workspace''s product is not found');
select is(pg_temp.error_hint($$select public.submit_editor_brief(950001, 999999, 'hook', 'T', 'https://drive.google.com/x')$$),
          'P0002:product_not_found', 'unknown product is not found');

-- A direct insert can't set source (no column grant), as editor or admin.
select is(pg_temp.error_code($$insert into public.briefs (workspace_id, editor_id, product_id, role, title, source)
                               values (950001, 950201, 950301, 'hook', 'X', 'editor_submitted')$$),
          '42501', 'editor: direct insert with source refused');

-- Options: id, name, is_active only, ordered by name; products RLS unchanged.
create temp table opts_editor on commit drop as
  select * from public.get_workspace_product_options(950001);
select results_eq($$select id, name, is_active from opts_editor$$,
  $$values (950302::bigint, 'Alpha'::text, false), (950301::bigint, 'Bravo'::text, true), (950303::bigint, 'Charlie'::text, true)$$,
  'options (editor): every product of the workspace, by name');
select is((select count(*)::int from public.products where workspace_id = 950001), 0,
          'editor still reads no products row (RLS unchanged)');
select is(pg_temp.error_code($$select breakeven_roas from public.get_workspace_product_options(950001)$$),
          '42703', 'options carry no breakeven_roas column');
reset role;

select is(
  (select array_agg(a.attname::text order by a.attnum)
     from pg_proc p
     cross join lateral unnest(p.proallargtypes, p.proargmodes, p.proargnames) with ordinality as a(t, m, attname, attnum)
    where p.oid = 'public.get_workspace_product_options(bigint)'::regprocedure and a.m = 't'),
  array['id', 'name', 'is_active'],
  'options return exactly id, name, is_active');

-- ---------------------------------------------------------------------------
-- 2. Callers who can't submit.
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950003","role":"authenticated"}', true);
set local role authenticated;
select is(pg_temp.error_hint($$select public.submit_editor_brief(950001, 950301, 'hook', 'T', 'https://drive.google.com/x')$$),
          '42501:brief_editor_only', 'member without an editor row refused');
reset role;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950007","role":"authenticated"}', true);
set local role authenticated;
select is(pg_temp.error_hint($$select public.submit_editor_brief(950001, 950301, 'hook', 'T', 'https://drive.google.com/x')$$),
          '42501:brief_editor_only', 'archived editor refused');
reset role;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950004","role":"authenticated"}', true);
set local role authenticated;
select is(pg_temp.error_hint($$select public.submit_editor_brief(950001, 950301, 'hook', 'T', 'https://drive.google.com/x')$$),
          'P0002:workspace_not_found', 'outsider refused as not found');
select is(pg_temp.error_hint($$select public.submit_editor_brief(950001, 950304, 'hook', 'T', 'https://drive.google.com/x')$$),
          'P0002:workspace_not_found', 'outsider learns nothing about products');
select is(pg_temp.error_hint($$select * from public.get_workspace_product_options(950001)$$),
          'P0002:workspace_not_found', 'options: outsider refused as not found');
reset role;

select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
set local role authenticated;
select is(pg_temp.error_hint($$select public.submit_editor_brief(950001, 950301, 'hook', 'T', 'https://drive.google.com/x')$$),
          'P0002:workspace_not_found', 'no user id: refused');
reset role;

select ok(not has_function_privilege('anon', 'public.submit_editor_brief(bigint, bigint, public.editor_role, text, text, text)', 'execute')
          and not has_function_privilege('anon', 'public.get_workspace_product_options(bigint)', 'execute'),
          'anon can execute neither RPC');
select ok(has_function_privilege('authenticated', 'public.submit_editor_brief(bigint, bigint, public.editor_role, text, text, text)', 'execute')
          and has_function_privilege('authenticated', 'public.get_workspace_product_options(bigint)', 'execute'),
          'authenticated can execute both RPCs');
select ok(not has_function_privilege('service_role', 'public.submit_editor_brief(bigint, bigint, public.editor_role, text, text, text)', 'execute'),
          'service_role can''t execute submit_editor_brief');
select ok(not has_column_privilege('authenticated', 'public.briefs', 'source', 'insert')
          and not has_column_privilege('authenticated', 'public.briefs', 'source', 'update'),
          'source has no client insert or update grant');

-- ---------------------------------------------------------------------------
-- 3. Review by an admin; self-approval of a dual-role account.
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950005","role":"authenticated"}', true);
set local role authenticated;
select is((select status::text from public.transition_brief(950001, (select id from s1), 'approve')), 'approved',
          'admin approves a self-submitted brief');
select is((select status::text from public.transition_brief(950001, (select id from s2), 'request_revision', null, 'Shorter')), 'revising',
          'admin requests a revision');
select is((select status::text from public.transition_brief(950001, (select id from s3), 'cancel')), 'cancelled',
          'admin cancels a self-submitted brief');
create temp table opts_admin on commit drop as
  select * from public.get_workspace_product_options(950001);
select results_eq($$select id, name, is_active from opts_admin$$,
  $$select id, name, is_active from opts_editor$$, 'options (admin): the same three columns and rows');
select is(pg_temp.error_code($$insert into public.briefs (workspace_id, editor_id, product_id, role, title, source)
                               values (950001, 950201, 950301, 'hook', 'X', 'editor_submitted')$$),
          '42501', 'admin: direct insert with source refused');
select is(pg_temp.error_code(format($$update public.briefs set source = 'admin_assigned' where id = %s$$, (select id from s2))),
          '42501', 'admin: source can''t be updated');
insert into public.briefs (workspace_id, editor_id, product_id, role, title)
values (950001, 950201, 950301, 'hook', 'Assigned');
create temp table assigned on commit drop as
  select id, source, status from public.briefs where workspace_id = 950001 and title = 'Assigned';
select is((select source::text || '/' || status::text from assigned), 'admin_assigned/assigned',
          'an admin''s brief defaults to admin_assigned');
reset role;

-- Ava resubmits after the revision request, then the admin approves.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950002","role":"authenticated"}', true);
set local role authenticated;
select is((select status::text from public.transition_brief(950001, (select id from s2), 'submit', 'https://drive.google.com/file/d/s2v2')),
          'waiting_for_review', 'Ava resubmits a revised cut');
reset role;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950005","role":"authenticated"}', true);
set local role authenticated;
select is((select status::text || '/' || revision_count from public.transition_brief(950001, (select id from s2), 'approve')),
          'approved/1', 'admin approves after one revision round');
reset role;

-- Dee is an admin linked to an editor row: she can submit, never approve it.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950006","role":"authenticated"}', true);
set local role authenticated;
create temp table sd on commit drop as
  select * from public.submit_editor_brief(950001, 950301, 'full', 'Dee cut', 'https://drive.google.com/file/d/sd');
select is((select editor_id from sd), 950203::bigint, 'dual-role admin submits for her own editor row');
select is(pg_temp.error_hint(format($$select public.transition_brief(950001, %s, 'approve')$$, (select id from sd))),
          '42501:cannot_self_approve', 'dual-role admin can''t approve her own submission');
reset role;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950001","role":"authenticated"}', true);
set local role authenticated;
select is((select status::text from public.transition_brief(950001, (select id from sd), 'approve')), 'approved',
          'the owner approves the dual-role admin''s submission');
reset role;

-- ---------------------------------------------------------------------------
-- 4. Guards for every writer (as postgres).
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '', true);  -- no caller: a server-side writer
select is(pg_temp.error_hint($$insert into public.briefs
    (workspace_id, editor_id, product_id, role, title, source, status, assigned_at, first_submitted_at,
     last_submitted_at, approved_at, last_submitted_by, created_by, drive_url)
  values (950001, 950201, 950301, 'hook', 'X', 'editor_submitted', 'approved', '2026-11-01Z', '2026-11-01Z',
          '2026-11-01Z', '2026-11-02Z', '00000000-0000-4000-8000-000000950002',
          '00000000-0000-4000-8000-000000950002', 'https://drive.google.com/x')$$),
  '23514:brief_invalid_submission', 'editor_submitted can''t be born approved');
select is(pg_temp.error_hint($$insert into public.briefs
    (workspace_id, editor_id, product_id, role, title, source, status, assigned_at, first_submitted_at,
     last_submitted_at, last_submitted_by, created_by, drive_url)
  values (950001, 950202, 950301, 'hook', 'X', 'editor_submitted', 'waiting_for_review', '2026-11-01Z', '2026-11-01Z',
          '2026-11-01Z', '00000000-0000-4000-8000-000000950002',
          '00000000-0000-4000-8000-000000950002', 'https://drive.google.com/x')$$),
  '42501:brief_editor_only', 'editor_submitted only by the editor row''s linked user');
select is(pg_temp.error_hint($$insert into public.briefs
    (workspace_id, editor_id, product_id, role, title, source, status, assigned_at, first_submitted_at,
     last_submitted_at, last_submitted_by, created_by, drive_url)
  values (950001, 950201, 950301, 'hook', 'X', 'editor_submitted', 'waiting_for_review', '2026-11-01Z', '2026-11-02Z',
          '2026-11-02Z', '00000000-0000-4000-8000-000000950002',
          '00000000-0000-4000-8000-000000950002', 'https://drive.google.com/x')$$),
  '23514:brief_invalid_submission', 'editor_submitted is submitted when it is created');
select is(pg_temp.error_hint(format($$update public.briefs set source = 'admin_assigned' where id = %s$$, (select id from s2))),
          '55000:brief_closed', 'a closed self-submitted brief never changes');
select is(pg_temp.error_hint(format($$update public.briefs set source = 'editor_submitted' where id = %s$$, (select id from assigned))),
          '23514:brief_immutable', 'source is immutable (postgres)');

-- ---------------------------------------------------------------------------
-- 5. Operations and Volume, period 2026-11-01..07 (fixed timestamps).
--   A  Ava admin_assigned: response 4h, creation 10h, approved 11-02.
--   E1 Ava editor_submitted at 11-03 10:00, approved 11-03 12:00 (first pass).
--   E2 Ava editor_submitted at 11-04 00:00, one round 02:00 -> 06:00 (4h),
--      approved 11-05.
--   E3 Ava editor_submitted at 11-05, still waiting: not eligible.
--   Expected: completed 3, Creation 10h (A only, never 0h for E1/E2),
--   Response 4h (A only), avg revisions 1/3, first pass 66.67 %,
--   revision time 4h, approved_videos 3. Target 7/week, effective
--   min(7, eligible 3) = 3, so Volume 100 (E3 counted would give 75).
-- ---------------------------------------------------------------------------
insert into public.briefs
  (id, workspace_id, editor_id, product_id, role, title, status, assigned_at, accepted_at,
   first_submitted_at, last_submitted_at, approved_at, drive_url)
overriding system value values
  (950401, 950001, 950201, 950301, 'hook', 'A', 'approved', '2026-11-01 00:00Z', '2026-11-01 04:00Z',
   '2026-11-01 14:00Z', '2026-11-01 14:00Z', '2026-11-02 09:00Z', 'https://drive.google.com/file/d/a');
insert into public.briefs
  (id, workspace_id, editor_id, product_id, role, title, source, status, assigned_at,
   first_submitted_at, last_submitted_at, last_submitted_by, created_by, drive_url)
overriding system value values
  (950402, 950001, 950201, 950301, 'hook', 'E1', 'editor_submitted', 'waiting_for_review', '2026-11-03 10:00Z',
   '2026-11-03 10:00Z', '2026-11-03 10:00Z', '00000000-0000-4000-8000-000000950002',
   '00000000-0000-4000-8000-000000950002', 'https://drive.google.com/file/d/e1'),
  (950403, 950001, 950201, 950301, 'hook', 'E2', 'editor_submitted', 'waiting_for_review', '2026-11-04 00:00Z',
   '2026-11-04 00:00Z', '2026-11-04 00:00Z', '00000000-0000-4000-8000-000000950002',
   '00000000-0000-4000-8000-000000950002', 'https://drive.google.com/file/d/e2'),
  (950404, 950001, 950201, 950301, 'hook', 'E3', 'editor_submitted', 'waiting_for_review', '2026-11-05 00:00Z',
   '2026-11-05 00:00Z', '2026-11-05 00:00Z', '00000000-0000-4000-8000-000000950002',
   '00000000-0000-4000-8000-000000950002', 'https://drive.google.com/file/d/e3');
update public.briefs set status = 'approved', approved_at = '2026-11-03 12:00Z' where id = 950402;
insert into public.brief_revisions (workspace_id, brief_id, round_number, feedback, requested_at)
  values (950001, 950403, 1, 'Fix', '2026-11-04 02:00Z');
update public.briefs set status = 'revising', revision_count = 1 where id = 950403;
update public.brief_revisions set submitted_at = '2026-11-04 06:00Z',
       submitted_by = '00000000-0000-4000-8000-000000950002', drive_url = 'https://drive.google.com/file/d/e2v2'
 where brief_id = 950403;
update public.briefs set status = 'waiting_for_review', last_submitted_at = '2026-11-04 06:00Z',
       drive_url = 'https://drive.google.com/file/d/e2v2' where id = 950403;
update public.briefs set status = 'approved', approved_at = '2026-11-05 00:00Z' where id = 950403;

select is(pg_temp.error_hint($$update public.briefs set status = 'in_progress', accepted_at = assigned_at where id = 950404$$),
          '55000:brief_invalid_transition', 'a self-submitted brief never goes back to in_progress');
select is(pg_temp.error_code($$update public.briefs set status = 'revising', revision_count = 1, accepted_at = assigned_at
                               where id = 950404$$),
          '23514', 'a self-submitted brief is never accepted (shape CHECK)');

create temp table r on commit drop as
  select * from private.analytics_editor_rollup(950001, '2026-11-01', '2026-11-07', null, null, 950201);
select is((select completed_briefs from r), 3, 'ops: three approved briefs');
select is((select avg_creation_hours from r), 10.00::numeric, 'ops: Creation Time over accepted briefs only');
select is((select avg_response_hours from r), 4.00::numeric, 'ops: Response Time over accepted briefs only');
select is((select avg_revisions from r), 0.3333::numeric, 'ops: revisions count self-submitted briefs');
select is((select first_pass_approval_rate_pct from r), 66.67::numeric, 'ops: first pass counts self-submitted briefs');
select is((select avg_revision_hours from r), 4.00::numeric, 'ops: revision time of a self-submitted round');
select is((select approved_videos from r), 3, 'volume: each approved brief counted once');
select is((select volume_score from r), 100.00::numeric, 'volume: a waiting self-submission is not eligible');

-- Only self-submitted briefs: Creation and Response are NULL, never 0.
create temp table r_only on commit drop as
  select * from private.analytics_editor_rollup(950001, '2026-11-03', '2026-11-05', null, null, 950201);
select ok((select completed_briefs = 2 and avg_creation_hours is null and avg_response_hours is null from r_only),
          'ops: only self-submitted briefs -> Creation and Response NULL');

-- Through the editor's own RPC.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-000000950002","role":"authenticated"}', true);
set local role authenticated;
create temp table mine on commit drop as
  select public.get_my_editor_performance(950001, '2026-11-01', '2026-11-07') as doc;
select is((select (doc -> 'operations' ->> 'avg_creation_hours')::numeric from mine), 10.00::numeric,
          'my performance: Creation Time excludes self-submitted briefs');
select is((select (doc ->> 'approved_videos')::int from mine), 3, 'my performance: approved_videos 3');
reset role;

select * from finish();
rollback;
