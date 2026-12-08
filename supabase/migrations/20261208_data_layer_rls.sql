-- VERDICT COURT — DATA-LAYER RLS COMPLETION (2026-12-08)
-- Companion to 20261207_readiness_rls_billing.sql. The readiness build's
-- data layer (lib/data/repository.ts) exercises four access patterns the
-- starter + readiness files left without any policy. With RLS enabled and
-- no policy, those operations are denied for every client — this draft
-- closes those four gaps, and tightens one starter policy that local
-- verification showed was wider than intended:
--
--   1. Moderators must UPDATE cases to move a filing through its
--      lifecycle (bench_review -> respondent_pending / record_lock ->
--      deliberating -> verdict_ready). The starter grants case updates
--      only to the filer, and only while draft/changes_requested.
--   2. case_parties had NO client policies at all: the filer could not
--      create the petitioner party row a statement hangs off, a party
--      could not read the record of their own participation, and the
--      respondent could not record publication consent on their own row.
--   3. (Same gap, read side) — covered by the case_parties select policy.
--   4. Public vote tallies: the readiness votes policy lets a juror read
--      only their own vote, so no client could compute the room's tally.
--      The aggregate-only view below exposes counts per side with NO
--      juror identity, which is the safe public surface.
--   5. Tightening: the starter's filer case-update policy never checked
--      the NEW status, so a filer could write any lifecycle status onto
--      their own draft at the database level. Replaced below with a
--      version whose WITH CHECK stops at the Bench's door.
--
-- DRAFT — NOT APPLIED TO ANY SHARED PROJECT. Verified locally only
-- (real-Postgres PGlite harness, tests/rls-pglite.test.ts) per the
-- starter file's disposable-project-first instruction (founder F2).
-- Apply AFTER supabase/schema-recovered.sql, supabase/rls-starter.sql and
-- supabase/migrations/20261207_readiness_rls_billing.sql.
--
-- Verdict Court is an entertainment product (structured community
-- deliberation), not a court or legal-advice service; nothing in this
-- migration changes that boundary.

-- ------------------------------------------------------- cases (moderator)
-- Lifecycle transitions on the data path are moderator actions. The filer
-- keeps the starter's draft-only update; this adds the moderator's.
create policy "cases moderator update" on public.cases for update
  using (public.is_moderator()) with check (public.is_moderator());

-- ------------------------------------------- cases (filer update, tightened)
-- Found in local RLS verification (2026-12-08): the starter's filer
-- update policy checks the OLD row (draft/changes_requested) but its
-- WITH CHECK only re-checks ownership — so a filer could write ANY
-- status onto their own draft (e.g. jump straight to 'deliberating'),
-- bypassing Bench Review at the database level. The application never
-- does this (lib/case-state.ts guards every move), but the database
-- should not permit it either. This replacement keeps the filer's
-- legitimate targets — stay in draft, submit to bench_review, return
-- to changes_requested — and nothing beyond the Bench's door.
drop policy "cases draft owner update" on public.cases;
create policy "cases draft owner update" on public.cases for update
  using (filer_user_id = auth.uid() and status in ('draft','changes_requested'))
  with check (
    filer_user_id = auth.uid()
    and status in ('draft','bench_review','changes_requested')
  );

-- ------------------------------------------------------------ case_parties
-- Read: the case's filer, a party reading their own participation, or a
-- moderator. (case_filer_id is the security-definer helper from the
-- readiness migration, so this does not recurse into cases RLS.)
create policy "case parties scoped read" on public.case_parties for select using (
  public.is_moderator()
  or user_id = auth.uid()
  or public.case_filer_id(case_id) = auth.uid()
);

-- Insert: the filer creates party rows for their own case while it is
-- still pre-Bench (draft / changes_requested / bench_review); a moderator
-- may create party rows at any pre-lock stage (e.g. inviting the
-- respondent while respondent_pending).
create policy "case parties filer insert" on public.case_parties for insert with check (
  public.case_filer_id(case_id) = auth.uid()
  and public.case_status_of(case_id) in ('draft','changes_requested','bench_review')
);
create policy "case parties moderator insert" on public.case_parties for insert with check (
  public.is_moderator()
  and public.case_status_of(case_id) in ('draft','changes_requested','bench_review','respondent_pending')
);

-- Update: a party updates their OWN row (the intended use is the
-- respondent recording consented_to_publication + consented_at), or a
-- moderator updates any party row. Postgres policies cannot restrict
-- which columns change; the application writes only the consent fields
-- on the party path, and moderation_actions is the audit trail if this
-- is ever abused.
create policy "case parties own update" on public.case_parties for update
  using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "case parties moderator update" on public.case_parties for update
  using (public.is_moderator()) with check (public.is_moderator());

-- --------------------------------------------------------- public tallies
-- Aggregate-only tally surface: per case and side, how many votes were
-- cast and how many are qualified (the generated-column rule). No juror
-- identity, no per-vote rows. Views run with the owner's rights in
-- Supabase, which is what makes this a deliberate, safe opening — the
-- same pattern as public_cases in the readiness migration.
create or replace view public.case_vote_tally as
  select
    case_id,
    selected_party,
    count(*)::bigint as total_votes,
    count(*) filter (where qualified)::bigint as qualified_votes
  from public.votes
  group by case_id, selected_party;

grant select on public.case_vote_tally to anon, authenticated;
