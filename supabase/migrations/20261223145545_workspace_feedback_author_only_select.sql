-- Migration 24: feedback about Vayu is private to its author. Owners and admins
-- no longer read other members' rows (Migration 23 let them); Vayu's operators
-- read all of them as service_role.
drop policy workspace_feedback_select on public.workspace_feedback;
create policy workspace_feedback_select on public.workspace_feedback
  for select to authenticated using (
    user_id = (select auth.uid()) and workspace_id in (select private.user_workspace_ids())
  );

comment on table public.workspace_feedback is
  'Feedback and bug reports sent from the app. Insert only for members; only the author (while a member) and service_role can read.';
