-- VERDICT COURT — READINESS MIGRATION (2026-12-07)
-- Completes the VC-01 starter RLS and adds the billing tables.
--
-- DRAFT — NOT APPLIED ANYWHERE. Per the starter file's own instruction,
-- review and test in a DISPOSABLE Supabase project before any production
-- use (founder checklist F2). Apply AFTER supabase/schema-recovered.sql
-- and supabase/rls-starter.sql.
--
-- Design rules carried from the schema's own warning:
--  * No blanket authenticated-user SELECT on raw tables.
--  * Public reads go through the public_cases VIEW (approved, post-Bench
--    records only) — never raw moderation fields.
--  * Billing writes are service-role only; clients can only read their own
--    subscription row.
-- Verdict Court is an entertainment product (structured community
-- deliberation), not a court or legal-advice service; nothing in this
-- migration changes that boundary.

-- ---------------------------------------------------------------- helpers
-- Security-definer helpers so lifecycle policies on child tables do not
-- recurse into the cases table's own RLS.
create or replace function public.case_filer_id(p_case_id uuid)
returns uuid language sql stable security definer set search_path = public as $$
  select filer_user_id from public.cases where id = p_case_id;
$$;

create or replace function public.case_status_of(p_case_id uuid)
returns case_status language sql stable security definer set search_path = public as $$
  select status from public.cases where id = p_case_id;
$$;

create or replace function public.is_case_party(p_case_id uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.case_parties
    where case_id = p_case_id and user_id = auth.uid()
  );
$$;

create or replace function public.is_adult_user()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select is_adult_verified from public.profiles where user_id = auth.uid()), false);
$$;

-- ------------------------------------------------------------ statements
create policy "statements record read" on public.statements for select using (
  public.is_moderator()
  or public.case_filer_id(case_id) = auth.uid()
  or public.is_case_party(case_id)
  or (
    auth.uid() is not null
    and moderation_state = 'approved'
    and public.case_status_of(case_id) in ('record_lock','deliberating','verdict_ready','closed')
  )
);
create policy "statements party insert" on public.statements for insert with check (
  exists (
    select 1 from public.case_parties p
    where p.id = party_id and p.user_id = auth.uid()
  )
  and public.case_status_of(case_id) in ('draft','changes_requested','bench_review')
);
create policy "statements party update unlocked" on public.statements for update using (
  exists (
    select 1 from public.case_parties p
    where p.id = party_id and p.user_id = auth.uid()
  )
  and is_locked = false
  and public.case_status_of(case_id) in ('draft','changes_requested')
) with check (
  exists (
    select 1 from public.case_parties p
    where p.id = party_id and p.user_id = auth.uid()
  )
);
create policy "statements moderator update" on public.statements for update
  using (public.is_moderator()) with check (public.is_moderator());

-- -------------------------------------------------------------- exhibits
create policy "exhibits record read" on public.exhibits for select using (
  public.is_moderator()
  or public.case_filer_id(case_id) = auth.uid()
  or public.is_case_party(case_id)
  or (
    auth.uid() is not null
    and moderation_state = 'approved'
    and public.case_status_of(case_id) in ('record_lock','deliberating','verdict_ready','closed')
  )
);
create policy "exhibits party insert" on public.exhibits for insert with check (
  (party_id is null or exists (
    select 1 from public.case_parties p
    where p.id = party_id and p.user_id = auth.uid()
  ))
  and (public.case_filer_id(case_id) = auth.uid() or public.is_case_party(case_id))
  and public.case_status_of(case_id) in ('draft','changes_requested','bench_review','respondent_pending')
);
create policy "exhibits moderator update" on public.exhibits for update
  using (public.is_moderator()) with check (public.is_moderator());

-- ----------------------------------------------------------- clerk_briefs
-- Briefs are produced by the ai-clerk Edge Function under the service role
-- (bypasses RLS) and human-approved by a moderator.
create policy "clerk briefs record read" on public.clerk_briefs for select using (
  public.is_moderator()
  or public.case_filer_id(case_id) = auth.uid()
  or public.is_case_party(case_id)
  or (
    auth.uid() is not null
    and human_approved_by is not null
    and public.case_status_of(case_id) in ('deliberating','verdict_ready','closed')
  )
);
create policy "clerk briefs moderator update" on public.clerk_briefs for update
  using (public.is_moderator()) with check (public.is_moderator());

-- ----------------------------------------------------------------- votes
-- A juror may vote only on a case that is deliberating, only for
-- themselves, only if adult-verified, and never on their own case.
-- Qualification itself is the generated `qualified` column (see schema);
-- lib/votes.ts mirrors the same rule in application code.
create policy "votes own read" on public.votes for select using (
  juror_user_id = auth.uid() or public.is_moderator()
);
create policy "votes juror insert" on public.votes for insert with check (
  juror_user_id = auth.uid()
  and public.is_adult_user()
  and public.case_status_of(case_id) = 'deliberating'
  and public.case_filer_id(case_id) <> auth.uid()
  and not public.is_case_party(case_id)
);
-- No client UPDATE/DELETE policies: a cast vote is immutable for clients.

-- -------------------------------------------------------------- comments
create policy "comments record read" on public.comments for select using (
  public.is_moderator()
  or user_id = auth.uid()
  or (
    auth.uid() is not null
    and moderation_state = 'approved'
    and public.case_status_of(case_id) in ('deliberating','verdict_ready','closed')
  )
);
create policy "comments authenticated insert" on public.comments for insert with check (
  user_id = auth.uid()
  and public.is_adult_user()
  and public.case_status_of(case_id) in ('deliberating','verdict_ready')
);
create policy "comments moderator update" on public.comments for update
  using (public.is_moderator()) with check (public.is_moderator());

-- ------------------------------------------------------------ case_events
-- The event log is written by the service role / database triggers only;
-- clients get read access scoped to their own cases. No client INSERT
-- policy on purpose.
create policy "case events scoped read" on public.case_events for select using (
  public.is_moderator()
  or public.case_filer_id(case_id) = auth.uid()
  or public.is_case_party(case_id)
);

-- --------------------------------------------------------------- billing
create table if not exists subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  buyer_email text not null,
  source text not null default 'gumroad',
  external_subscription_id text not null,
  external_sale_id text,
  state text not null check (state in ('Active','Past Due','Cancelled')),
  price_usd integer not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (source, external_subscription_id)
);

create table if not exists billing_events (
  id bigserial primary key,
  source text not null default 'gumroad',
  external_event_key text not null,
  payload jsonb not null default '{}'::jsonb,
  processed_at timestamptz not null default now(),
  unique (source, external_event_key)
);

alter table subscriptions enable row level security;
alter table billing_events enable row level security;

create policy "subscriptions own read" on public.subscriptions for select using (
  user_id = auth.uid() or public.is_moderator()
);
-- No client INSERT/UPDATE/DELETE on subscriptions, and no client policies
-- at all on billing_events: the ping route writes under the service role.

-- ---------------------------------------------------------- public view
-- The ONLY public read surface for case records: post-Bench, locked-or-
-- later cases, public columns only. Postgres views run with the owner's
-- rights in Supabase, which is what makes this a safe, deliberate opening;
-- raw tables stay closed (see the policies above).
create or replace view public.public_cases as
  select id, mode, status, title, jury_question, category, public_slug, published_at
  from public.cases
  where status in ('record_lock','deliberating','verdict_ready','closed');

grant select on public.public_cases to anon, authenticated;
