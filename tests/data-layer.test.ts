import { beforeEach, describe, expect, it } from "vitest";
import {
  createCaseRepository,
  DataLayerError,
  type CaseRepository,
} from "@/lib/data/repository";
import { isAuthEnabled } from "@/lib/auth-shared";
import {
  createInMemorySupabase,
  type InMemorySupabase,
  type StubProfile,
} from "./helpers/in-memory-supabase";

/**
 * Data-path integration tests (2026-12-08). The repository runs against
 * the in-memory PostgREST stub, which enforces the RLS rules as row
 * filters/checks; each actor gets a repository bound to THEIR session
 * client, exactly as the browser/server wiring binds a session in
 * production. The SQL policies themselves are exercised against real
 * Postgres in tests/rls-pglite.test.ts.
 */

const FILER = "11111111-1111-1111-1111-111111111111";
const RESPONDENT = "22222222-2222-2222-2222-222222222222";
const MODERATOR = "33333333-3333-3333-3333-333333333333";
const JUROR_A = "44444444-4444-4444-4444-444444444444";
const JUROR_B = "55555555-5555-5555-5555-555555555555";
const JUROR_C = "66666666-6666-6666-6666-666666666666";
const MINOR = "77777777-7777-7777-7777-777777777777";

const profiles: StubProfile[] = [
  { user_id: FILER, display_name: "Filer", handle: "filer", is_adult_verified: true, is_moderator: false },
  { user_id: RESPONDENT, display_name: "Respondent", handle: "resp", is_adult_verified: true, is_moderator: false },
  { user_id: MODERATOR, display_name: "Bench", handle: "bench", is_adult_verified: true, is_moderator: true },
  { user_id: JUROR_A, display_name: "Juror A", handle: null, is_adult_verified: true, is_moderator: false },
  { user_id: JUROR_B, display_name: "Juror B", handle: null, is_adult_verified: true, is_moderator: false },
  { user_id: JUROR_C, display_name: "Juror C", handle: null, is_adult_verified: true, is_moderator: false },
  { user_id: MINOR, display_name: "Minor", handle: null, is_adult_verified: false, is_moderator: false },
];

let db: InMemorySupabase;
let filerRepo: CaseRepository;
let respondentRepo: CaseRepository;
let modRepo: CaseRepository;
let jurorRepo: CaseRepository;

beforeEach(() => {
  db = createInMemorySupabase({ profiles });
  filerRepo = createCaseRepository(db.clientFor(FILER));
  respondentRepo = createCaseRepository(db.clientFor(RESPONDENT));
  modRepo = createCaseRepository(db.clientFor(MODERATOR));
  jurorRepo = createCaseRepository(db.clientFor(JUROR_A));
});

async function fileTwoSidedCase(): Promise<string> {
  const { id } = await filerRepo.createCaseDraft(FILER, {
    mode: "public_two_sided",
    title: "The deposit that never came back",
    juryQuestion: "Should the deposit be returned?",
    category: "Housing",
    requestedOutcome: "Community opinion",
  });
  await filerRepo.addPetitionerStatement(id, FILER, "The deposit was withheld without an itemized statement.");
  await filerRepo.addExhibit(id, { label: "EXHIBIT A", caption: "Move-out photos" });
  await filerRepo.ensureRespondentParty(id, RESPONDENT);
  return id;
}

const qualified = {
  bothSidesViewed: true,
  requiredExhibitsViewed: true,
  comprehensionPassed: true,
};

describe("two-sided lifecycle, end to end through the data layer", () => {
  it("runs draft -> bench -> consent -> lock -> deliberation -> verdict with gates enforced at each step", async () => {
    const caseId = await fileTwoSidedCase();

    // Draft state is stored, not local.
    let gate = await filerRepo.getGateState(caseId);
    expect(gate.case.status).toBe("draft");
    expect(gate.context.respondentConsented).toBe(false);
    expect((await filerRepo.listStatements(caseId)).length).toBe(1);
    expect((await filerRepo.listExhibits(caseId)).length).toBe(1);

    // The public sees nothing before the record locks.
    expect(await jurorRepo.listPublicCases()).toEqual([]);

    await filerRepo.submitForBenchReview(caseId);
    gate = await filerRepo.getGateState(caseId);
    expect(gate.case.status).toBe("bench_review");

    // A non-moderator cannot approve the Bench.
    await expect(filerRepo.approveBenchReview(caseId, FILER)).rejects.toMatchObject({
      code: "NOT_MODERATOR",
    });

    gate = await modRepo.approveBenchReview(caseId, MODERATOR);
    expect(gate.case.status).toBe("respondent_pending");
    expect(gate.context.benchApproved).toBe(true);
    expect(gate.readyToLock).toBe(false);

    // CONSENT BLOCK on the data path: with bench approval stored but no
    // consent, the record cannot lock — not via lockRecord, not via a
    // raw guarded transition.
    await expect(modRepo.lockRecord(caseId, MODERATOR)).rejects.toMatchObject({
      code: "TRANSITION_REFUSED",
      from: "respondent_pending",
      to: "record_lock",
    });
    await expect(
      modRepo.transitionCaseTo(caseId, "record_lock", { benchApproved: true }),
    ).rejects.toMatchObject({ code: "TRANSITION_REFUSED" });
    gate = await modRepo.getGateState(caseId);
    expect(gate.case.status).toBe("respondent_pending");
    expect(gate.statementsLocked).toBe(false);

    // A stranger cannot consent on the respondent's behalf.
    await expect(
      jurorRepo.recordRespondentConsent(caseId, JUROR_A),
    ).rejects.toMatchObject({ code: "NOT_PARTY" });

    // The respondent consents: party row + consent record are written,
    // and the status deliberately does NOT move on consent alone.
    await respondentRepo.recordRespondentConsent(caseId, RESPONDENT);
    gate = await modRepo.getGateState(caseId);
    expect(gate.context.respondentConsented).toBe(true);
    expect(gate.case.status).toBe("respondent_pending");
    expect(gate.readyToLock).toBe(true);
    const consentRows = db.tables.consent_records.filter((r) => r.case_id === caseId);
    expect(consentRows.length).toBe(1);
    expect(consentRows[0].consent_type).toBe("respondent_publication");

    // Now the Bench locks: statements become immutable in the store.
    gate = await modRepo.lockRecord(caseId, MODERATOR);
    expect(gate.case.status).toBe("record_lock");
    expect(gate.statementsLocked).toBe(true);
    const stmt = (await modRepo.listStatements(caseId))[0];
    expect(stmt.is_locked).toBe(true);

    // The case is now on the public record (view), still not deliberating.
    const publicCases = await jurorRepo.listPublicCases();
    expect(publicCases.map((c) => c.id)).toContain(caseId);
    await expect(
      jurorRepo.castVote(caseId, JUROR_A, { ...qualified, selectedParty: "petitioner" }),
    ).rejects.toMatchObject({ code: "TRANSITION_REFUSED" });

    gate = await modRepo.openDeliberation(caseId, MODERATOR);
    expect(gate.case.status).toBe("deliberating");

    // Votes: two qualified (one per side), one unqualified.
    await jurorRepo.castVote(caseId, JUROR_A, { ...qualified, selectedParty: "petitioner" });
    await createCaseRepository(db.clientFor(JUROR_B)).castVote(caseId, JUROR_B, {
      ...qualified,
      selectedParty: "respondent",
    });
    await createCaseRepository(db.clientFor(JUROR_C)).castVote(caseId, JUROR_C, {
      bothSidesViewed: true,
      requiredExhibitsViewed: false,
      comprehensionPassed: true,
      selectedParty: "petitioner",
    });

    // Tally comes from STORED votes and counts qualified votes only.
    const tally = await modRepo.getVoteTally(caseId);
    expect(tally.tally).toEqual({ petitioner: 1, respondent: 1 });
    expect(tally.totalQualified).toBe(2);
    expect(tally.totalCast).toBe(3);
    const stored = db.tables.votes.filter((v) => v.case_id === caseId);
    expect(stored.length).toBe(3);
    expect(stored.filter((v) => v.qualified).length).toBe(2);

    gate = await modRepo.closeDeliberation(caseId, MODERATOR);
    expect(gate.case.status).toBe("verdict_ready");
  });

  it("refuses ineligible jurors on the data path (party, filer, unverified adult)", async () => {
    const caseId = await fileTwoSidedCase();
    await filerRepo.submitForBenchReview(caseId);
    await modRepo.approveBenchReview(caseId, MODERATOR);
    await respondentRepo.recordRespondentConsent(caseId, RESPONDENT);
    await modRepo.lockRecord(caseId, MODERATOR);
    await modRepo.openDeliberation(caseId, MODERATOR);

    await expect(
      respondentRepo.castVote(caseId, RESPONDENT, { ...qualified, selectedParty: "petitioner" }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      filerRepo.castVote(caseId, FILER, { ...qualified, selectedParty: "petitioner" }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      createCaseRepository(db.clientFor(MINOR)).castVote(caseId, MINOR, {
        ...qualified,
        selectedParty: "petitioner",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    // One vote per juror: the unique constraint refuses a second ballot.
    await jurorRepo.castVote(caseId, JUROR_A, { ...qualified, selectedParty: "petitioner" });
    await expect(
      jurorRepo.castVote(caseId, JUROR_A, { ...qualified, selectedParty: "respondent" }),
    ).rejects.toThrow(/duplicate key/i);
    expect(db.tables.votes.filter((v) => v.case_id === caseId).length).toBe(1);
  });
});

describe("hypothetical lifecycle — de-identification gate on the data path", () => {
  it("bench approval without the de-id attestation is refused and records nothing", async () => {
    const { id } = await filerRepo.createCaseDraft(FILER, {
      mode: "hypothetical",
      title: "A coworker keeps taking credit",
      juryQuestion: "Was the credit taken deliberately?",
      category: "Workplace",
    });
    await filerRepo.addPetitionerStatement(id, FILER, "Anonymized statement of events.");
    await filerRepo.submitForBenchReview(id);

    await expect(modRepo.approveBenchReview(id, MODERATOR)).rejects.toMatchObject({
      code: "TRANSITION_REFUSED",
    });
    expect(db.tables.moderation_actions.filter((a) => a.case_id === id).length).toBe(0);
    const gate = await filerRepo.getGateState(id);
    expect(gate.case.status).toBe("bench_review");
    expect(gate.context.deidentifiedConfirmed).toBe(false);
  });

  it("approval with the attestation locks the record in one move and deliberation can open", async () => {
    const { id } = await filerRepo.createCaseDraft(FILER, {
      mode: "hypothetical",
      title: "A roommate hypothetical",
      juryQuestion: "Who should pay for the broken lease?",
      category: "Housing",
    });
    await filerRepo.addPetitionerStatement(id, FILER, "Anonymized statement of events.");
    await filerRepo.submitForBenchReview(id);

    const gate = await modRepo.approveBenchReview(id, MODERATOR, {
      deidentifiedConfirmed: true,
    });
    expect(gate.case.status).toBe("record_lock");
    expect(gate.context.benchApproved).toBe(true);
    expect(gate.context.deidentifiedConfirmed).toBe(true);
    expect(gate.statementsLocked).toBe(true);

    await modRepo.openDeliberation(id, MODERATOR);
    await jurorRepo.castVote(id, JUROR_A, { ...qualified, selectedParty: "respondent" });
    const tally = await jurorRepo.getVoteTally(id);
    expect(tally.tally).toEqual({ petitioner: 0, respondent: 1 });
    expect(tally.totalQualified).toBe(1);
  });
});

describe("RLS-shaped refusals surface through the repository", () => {
  it("an unverified-adult filer cannot create a case (database policy, not app courtesy)", async () => {
    const minorRepo = createCaseRepository(db.clientFor(MINOR));
    await expect(
      minorRepo.createCaseDraft(MINOR, {
        mode: "hypothetical",
        title: "Nope",
        juryQuestion: "Nope?",
        category: "Other",
      }),
    ).rejects.toThrow(/row-level security/i);
    expect(db.tables.cases.length).toBe(0);
  });

  it("a locked statement cannot be edited by its own party", async () => {
    const caseId = await fileTwoSidedCase();
    await filerRepo.submitForBenchReview(caseId);
    await modRepo.approveBenchReview(caseId, MODERATOR);
    await respondentRepo.recordRespondentConsent(caseId, RESPONDENT);
    await modRepo.lockRecord(caseId, MODERATOR);
    const stmt = (await modRepo.listStatements(caseId))[0];
    // Direct client write, bypassing the repository: the policy model
    // itself refuses (party update requires unlocked + draft states).
    const res = await db
      .clientFor(FILER)
      .from("statements")
      .update({ body: "rewritten after lock" })
      .eq("id", stmt.id)
      .select("id");
    expect(res.error).toBeNull();
    expect((res.data as unknown[]).length).toBe(0);
    const after = (await modRepo.listStatements(caseId))[0];
    expect(after.body).toContain("deposit was withheld");
  });
});

describe("flag-off contract", () => {
  it("the auth flag is off unless NEXT_PUBLIC_VC_AUTH_ENABLED is exactly 'true'", () => {
    const original = process.env.NEXT_PUBLIC_VC_AUTH_ENABLED;
    delete process.env.NEXT_PUBLIC_VC_AUTH_ENABLED;
    expect(isAuthEnabled()).toBe(false);
    process.env.NEXT_PUBLIC_VC_AUTH_ENABLED = "1";
    expect(isAuthEnabled()).toBe(false);
    process.env.NEXT_PUBLIC_VC_AUTH_ENABLED = "true";
    expect(isAuthEnabled()).toBe(true);
    if (original === undefined) delete process.env.NEXT_PUBLIC_VC_AUTH_ENABLED;
    else process.env.NEXT_PUBLIC_VC_AUTH_ENABLED = original;
  });

  it("DataLayerError carries the refusal context the UI needs", () => {
    const err = new DataLayerError("TRANSITION_REFUSED", "nope", {
      from: "respondent_pending",
      to: "record_lock",
    });
    expect(err.code).toBe("TRANSITION_REFUSED");
    expect(err.from).toBe("respondent_pending");
    expect(err.to).toBe("record_lock");
  });
});
