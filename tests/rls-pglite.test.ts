import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * SQL-level RLS verification against REAL Postgres (PGlite, in-process).
 *
 * Applies the project's own SQL in order — schema-recovered.sql,
 * rls-starter.sql, the readiness migration, and the data-layer migration
 * — to a throwaway local database, then exercises the policies as
 * different users via `set role authenticated` + an auth.uid() stub that
 * reads a session GUC (the local stand-in for Supabase's JWT claims).
 *
 * This proves the policy TEXT behaves as designed. It does not prove a
 * live Supabase project behaves identically (auth, grants, and PostgREST
 * still differ) — the deploy package keeps the disposable-project RLS
 * pass as a staging step for exactly that reason. The migration drafts
 * remain UNAPPLIED to any shared project.
 */

const ROOT = path.resolve(__dirname, "..");

const FILER = "11111111-1111-1111-1111-111111111111";
const RESPONDENT = "22222222-2222-2222-2222-222222222222";
const MODERATOR = "33333333-3333-3333-3333-333333333333";
const JUROR = "44444444-4444-4444-4444-444444444444";
const JUROR2 = "55555555-5555-5555-5555-555555555555";
const MINOR = "77777777-7777-7777-7777-777777777777";

let db: PGlite;
let caseId: string;
let petitionerPartyId: string;
let respondentPartyId: string;
let statementId: string;

async function sql(text: string) {
  return db.query(text);
}

async function asUser(uid: string, text: string) {
  await db.exec(`set vc.test_uid = '${uid}'; set role authenticated;`);
  try {
    return await sql(text);
  } finally {
    await db.exec("reset role;");
  }
}

async function asUserExpectDenied(uid: string, text: string) {
  await db.exec(`set vc.test_uid = '${uid}'; set role authenticated;`);
  try {
    await expect(sql(text)).rejects.toThrow(/row-level security/i);
  } finally {
    await db.exec("reset role;");
  }
}

beforeAll(async () => {
  db = new PGlite({ extensions: { pgcrypto } });
  await db.waitReady;

  // Supabase stand-ins: the auth schema, its users table, and auth.uid().
  await db.exec(`
    create schema if not exists auth;
    create table if not exists auth.users (id uuid primary key);
    create or replace function auth.uid() returns uuid language sql stable as
      $$ select nullif(current_setting('vc.test_uid', true), '')::uuid $$;
    create role authenticated nologin;
    create role anon nologin;
  `);

  for (const file of [
    "supabase/schema-recovered.sql",
    "supabase/rls-starter.sql",
    "supabase/migrations/20261207_readiness_rls_billing.sql",
    "supabase/migrations/20261208_data_layer_rls.sql",
  ]) {
    await db.exec(readFileSync(path.join(ROOT, file), "utf8"));
  }

  // Supabase's default grants (RLS still gates every row).
  await db.exec(`
    grant usage on schema public to authenticated, anon;
    grant select, insert, update, delete on all tables in schema public to authenticated;
    grant select on all tables in schema public to anon;
    grant usage, select on all sequences in schema public to authenticated;
  `);

  await db.exec(`
    insert into auth.users (id) values
      ('${FILER}'), ('${RESPONDENT}'), ('${MODERATOR}'),
      ('${JUROR}'), ('${JUROR2}'), ('${MINOR}');
    insert into profiles (user_id, display_name, is_adult_verified, is_moderator) values
      ('${FILER}', 'Filer', true, false),
      ('${RESPONDENT}', 'Respondent', true, false),
      ('${MODERATOR}', 'Bench', true, true),
      ('${JUROR}', 'Juror', true, false),
      ('${JUROR2}', 'Juror Two', true, false),
      ('${MINOR}', 'Minor', false, false);
  `);
}, 120_000);

afterAll(async () => {
  await db?.close();
});

describe("case filing policies", () => {
  it("denies case creation to a filer who is not adult-verified", async () => {
    await asUserExpectDenied(
      MINOR,
      `insert into cases (filer_user_id, mode, title, jury_question, category)
       values ('${MINOR}', 'hypothetical', 'T', 'Q', 'Other')`,
    );
  });

  it("denies filing in someone else's name", async () => {
    await asUserExpectDenied(
      JUROR,
      `insert into cases (filer_user_id, mode, title, jury_question, category)
       values ('${FILER}', 'hypothetical', 'T', 'Q', 'Other')`,
    );
  });

  it("lets an adult-verified filer create a draft only they (and moderators) can read", async () => {
    const ins = await asUser(
      FILER,
      `insert into cases (filer_user_id, mode, title, jury_question, category)
       values ('${FILER}', 'public_two_sided', 'The deposit', 'Return it?', 'Housing')
       returning id`,
    );
    caseId = (ins.rows[0] as { id: string }).id;
    const own = await asUser(FILER, `select id from cases where id = '${caseId}'`);
    expect(own.rows.length).toBe(1);
    const stranger = await asUser(JUROR, `select id from cases where id = '${caseId}'`);
    expect(stranger.rows.length).toBe(0);
  });
});

describe("party + statement policies (data-layer migration)", () => {
  it("lets the filer create both party rows while drafting", async () => {
    const p = await asUser(
      FILER,
      `insert into case_parties (case_id, user_id, role, display_label)
       values ('${caseId}', '${FILER}', 'petitioner', 'Petitioner') returning id`,
    );
    petitionerPartyId = (p.rows[0] as { id: string }).id;
    const r = await asUser(
      FILER,
      `insert into case_parties (case_id, user_id, role, display_label)
       values ('${caseId}', '${RESPONDENT}', 'respondent', 'Respondent') returning id`,
    );
    respondentPartyId = (r.rows[0] as { id: string }).id;
  });

  it("lets the petitioner file a statement pre-Bench, and edit it while drafting", async () => {
    const s = await asUser(
      FILER,
      `insert into statements (case_id, party_id, body)
       values ('${caseId}', '${petitionerPartyId}', 'The deposit was withheld.') returning id`,
    );
    statementId = (s.rows[0] as { id: string }).id;
    const upd = await asUser(
      FILER,
      `update statements set body = 'The deposit was withheld without an itemized statement.'
       where id = '${statementId}' returning id`,
    );
    expect(upd.rows.length).toBe(1);
  });

  it("denies a statement filed under someone else's party row", async () => {
    await asUserExpectDenied(
      JUROR,
      `insert into statements (case_id, party_id, body)
       values ('${caseId}', '${petitionerPartyId}', 'Forged.')`,
    );
  });
});

describe("bench flow + the tightened filer policy", () => {
  it("lets the filer submit (draft -> bench_review) but NOT jump the lifecycle", async () => {
    // The starter-policy hole, closed by the data-layer migration: while
    // the row is still a draft (so the update's USING clause admits it),
    // the filer may not write a post-Bench status onto their own case —
    // the tightened WITH CHECK rejects it outright.
    await asUserExpectDenied(
      FILER,
      `update cases set status = 'deliberating' where id = '${caseId}'`,
    );
    const ok = await asUser(
      FILER,
      `update cases set status = 'bench_review' where id = '${caseId}' returning id`,
    );
    expect(ok.rows.length).toBe(1);
  });

  it("denies moderation_actions writes to non-moderators", async () => {
    await asUserExpectDenied(
      FILER,
      `insert into moderation_actions (moderator_user_id, case_id, target_type, action, reason)
       values ('${FILER}', '${caseId}', 'case', 'bench_approve', 'self-approval attempt')`,
    );
  });

  it("lets the moderator record bench approval and advance the case", async () => {
    await asUser(
      MODERATOR,
      `insert into moderation_actions (moderator_user_id, case_id, target_type, target_id, action, reason, metadata)
       values ('${MODERATOR}', '${caseId}', 'case', '${caseId}', 'bench_approve', 'ok', '{"deidentified_confirmed": false}')`,
    );
    const adv = await asUser(
      MODERATOR,
      `update cases set status = 'respondent_pending' where id = '${caseId}' returning id`,
    );
    expect(adv.rows.length).toBe(1);
  });
});

describe("respondent consent policies", () => {
  it("lets the respondent stamp consent on their OWN party row only", async () => {
    const own = await asUser(
      RESPONDENT,
      `update case_parties set consented_to_publication = true, consented_at = now()
       where id = '${respondentPartyId}' returning id`,
    );
    expect(own.rows.length).toBe(1);
    const other = await asUser(
      RESPONDENT,
      `update case_parties set display_label = 'Hijacked'
       where id = '${petitionerPartyId}' returning id`,
    );
    expect(other.rows.length).toBe(0);
  });

  it("lets the respondent write their own consent record, and no one else's", async () => {
    await asUser(
      RESPONDENT,
      `insert into consent_records (case_id, user_id, consent_type, consent_version)
       values ('${caseId}', '${RESPONDENT}', 'respondent_publication', 'vc-01')`,
    );
    await asUserExpectDenied(
      RESPONDENT,
      `insert into consent_records (case_id, user_id, consent_type, consent_version)
       values ('${caseId}', '${FILER}', 'respondent_publication', 'vc-01')`,
    );
  });

  it("locks the record: moderator locks statements, and the party can no longer edit", async () => {
    await asUser(
      MODERATOR,
      `update cases set status = 'record_lock', published_at = now() where id = '${caseId}'`,
    );
    await asUser(
      MODERATOR,
      `update statements set is_locked = true where case_id = '${caseId}'`,
    );
    const edit = await asUser(
      FILER,
      `update statements set body = 'rewritten after lock' where id = '${statementId}' returning id`,
    );
    expect(edit.rows.length).toBe(0);
  });
});

describe("public surfaces + votes", () => {
  it("exposes the locked case through public_cases — and only locked-or-later cases", async () => {
    await db.exec(`set vc.test_uid = ''; set role anon;`);
    try {
      const pub = await sql(`select id, status from public_cases`);
      expect(pub.rows.length).toBe(1);
      expect((pub.rows[0] as { status: string }).status).toBe("record_lock");
      // The raw table stays closed to anon even though the view is open.
      const raw = await sql(`select id from cases`);
      expect(raw.rows.length).toBe(0);
    } finally {
      await db.exec("reset role;");
    }
  });

  it("denies votes before deliberation opens", async () => {
    await asUserExpectDenied(
      JUROR,
      `insert into votes (case_id, juror_user_id, selected_party, both_sides_viewed, required_exhibits_viewed, comprehension_passed)
       values ('${caseId}', '${JUROR}', 'petitioner', true, true, true)`,
    );
  });

  it("admits qualified juror votes once deliberating; the generated column decides qualification", async () => {
    await asUser(MODERATOR, `update cases set status = 'deliberating' where id = '${caseId}'`);
    const v1 = await asUser(
      JUROR,
      `insert into votes (case_id, juror_user_id, selected_party, both_sides_viewed, required_exhibits_viewed, comprehension_passed)
       values ('${caseId}', '${JUROR}', 'petitioner', true, true, true) returning qualified`,
    );
    expect((v1.rows[0] as { qualified: boolean }).qualified).toBe(true);
    const v2 = await asUser(
      JUROR2,
      `insert into votes (case_id, juror_user_id, selected_party, both_sides_viewed, required_exhibits_viewed, comprehension_passed)
       values ('${caseId}', '${JUROR2}', 'petitioner', true, false, true) returning qualified`,
    );
    expect((v2.rows[0] as { qualified: boolean }).qualified).toBe(false);
  });

  it("denies votes from the respondent and from the filer", async () => {
    await asUserExpectDenied(
      RESPONDENT,
      `insert into votes (case_id, juror_user_id, selected_party, both_sides_viewed, required_exhibits_viewed, comprehension_passed)
       values ('${caseId}', '${RESPONDENT}', 'respondent', true, true, true)`,
    );
    await asUserExpectDenied(
      FILER,
      `insert into votes (case_id, juror_user_id, selected_party, both_sides_viewed, required_exhibits_viewed, comprehension_passed)
       values ('${caseId}', '${FILER}', 'petitioner', true, true, true)`,
    );
  });

  it("serves the aggregate tally view with qualified counts and no juror identity", async () => {
    const tally = await asUser(
      JUROR,
      `select selected_party, total_votes, qualified_votes from case_vote_tally where case_id = '${caseId}'`,
    );
    expect(tally.rows.length).toBe(1);
    const row = tally.rows[0] as { total_votes: string; qualified_votes: string };
    expect(Number(row.total_votes)).toBe(2);
    expect(Number(row.qualified_votes)).toBe(1);
  });
});
