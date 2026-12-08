import {
  canTransition,
  type CaseMode,
  type CaseStatus,
  type TransitionContext,
} from "@/lib/case-state";
import type { PartyRole } from "@/lib/parties";
import { tallyQualifiedVotes, type CastVote } from "@/lib/votes";

/**
 * Case repository — the data path for Verdict Court (2026-12-08 build-out).
 *
 * Every read/write the UI performs when NEXT_PUBLIC_VC_AUTH_ENABLED is on
 * goes through this repository over an injectable Supabase-shaped client
 * (the fleet's dependency-injection pattern, cf. billing's PingDeps). The
 * server wrappers in lib/data/cases.ts and the browser wiring in
 * lib/data/browser.ts both delegate here; tests drive it against an
 * in-memory client that enforces the same rules as the RLS policies.
 *
 * The state machine is enforced IDENTICALLY on this path: no status ever
 * changes without canTransition() approving the move against a
 * TransitionContext DERIVED FROM STORED FACTS (the respondent's party-row
 * consent, the Bench's recorded moderation action and its de-identification
 * attestation, the statements' lock state) — never from caller assertions.
 * Facts recorded atomically by an operation (a moderator's bench approval,
 * a respondent's consent) are folded into the context for that operation
 * only after the underlying write succeeds.
 *
 * Actor model, mirroring the RLS drafts (rls-starter.sql +
 * 20261207_readiness_rls_billing.sql + 20261208_data_layer_rls.sql):
 *  - the FILER files, edits pre-Bench, and submits for Bench Review;
 *  - a MODERATOR approves the Bench, locks the record, and opens/closes
 *    deliberation (case status writes are moderator-only past the draft);
 *  - the RESPONDENT records publication consent on their own party row —
 *    consent alone never moves the status; the Bench locks afterwards;
 *  - a JUROR (adult-verified, neither filer nor party) votes while the
 *    case is deliberating; qualification is the votes.qualified rule and
 *    tallies count qualified votes only.
 *
 * Verdict Court is entertainment — structured community deliberation. It
 * is not a court, arbitration service, or source of legal advice, and
 * nothing on this data path changes that boundary.
 */

// ---------------------------------------------------------------- client

export type DataError = { code?: string; message: string };

export type DataResponse = { data: unknown; error: DataError | null };

/** The PostgREST-shaped surface the repository uses. The real Supabase
 *  client satisfies this structurally; tests substitute an in-memory one. */
export interface DataQueryBuilder extends PromiseLike<DataResponse> {
  select(columns?: string): DataQueryBuilder;
  insert(row: Record<string, unknown> | Record<string, unknown>[]): DataQueryBuilder;
  update(patch: Record<string, unknown>): DataQueryBuilder;
  eq(column: string, value: unknown): DataQueryBuilder;
  in(column: string, values: readonly unknown[]): DataQueryBuilder;
  order(column: string, options?: { ascending?: boolean }): DataQueryBuilder;
  limit(count: number): DataQueryBuilder;
  single(): Promise<DataResponse>;
  maybeSingle(): Promise<DataResponse>;
}

export interface DataClient {
  from(table: string): DataQueryBuilder;
}

export class DataLayerError extends Error {
  readonly code:
    | "TRANSITION_REFUSED"
    | "NOT_FOUND"
    | "NOT_MODERATOR"
    | "NOT_PARTY"
    | "VALIDATION";
  readonly from?: CaseStatus;
  readonly to?: CaseStatus;
  constructor(
    code: DataLayerError["code"],
    message: string,
    extra?: { from?: CaseStatus; to?: CaseStatus },
  ) {
    super(message);
    this.name = "DataLayerError";
    this.code = code;
    this.from = extra?.from;
    this.to = extra?.to;
  }
}

// ------------------------------------------------------------------- rows

export type CaseRow = {
  id: string;
  filer_user_id: string;
  mode: CaseMode;
  status: CaseStatus;
  title: string;
  jury_question: string;
  category: string;
  requested_outcome: string | null;
  public_slug: string | null;
  published_at: string | null;
  created_at: string;
};

export type PartyRow = {
  id: string;
  case_id: string;
  user_id: string | null;
  role: PartyRole;
  display_label: string;
  consented_to_publication: boolean;
  consented_at: string | null;
};

export type StatementRow = {
  id: string;
  case_id: string;
  party_id: string;
  version: number;
  body: string;
  is_locked: boolean;
  moderation_state: string;
  created_at: string;
};

export type ExhibitRow = {
  id: string;
  case_id: string;
  party_id: string | null;
  exhibit_label: string;
  caption: string;
  moderation_state: string;
  created_at: string;
};

export type VoteRow = CastVote & {
  id: string;
  case_id: string;
  juror_user_id: string;
  reason_code: string | null;
  qualified: boolean;
  created_at: string;
};

/** Everything the state machine needs, derived from stored rows. */
export type GateState = {
  case: CaseRow;
  parties: PartyRow[];
  statementsLocked: boolean;
  context: TransitionContext;
  /** True once consent is recorded and the Bench may lock the record. */
  readyToLock: boolean;
};

export type NewCaseDraft = {
  mode: CaseMode;
  title: string;
  juryQuestion: string;
  category: string;
  requestedOutcome?: string;
};

const LOCKED_OR_LATER: readonly CaseStatus[] = [
  "record_lock",
  "deliberating",
  "verdict_ready",
  "closed",
];
const PAST_BENCH: readonly CaseStatus[] = [
  "respondent_pending",
  "record_lock",
  "deliberating",
  "verdict_ready",
  "closed",
];

function unwrap<T>(result: DataResponse, what: string): T {
  if (result.error) throw new Error(`${what}: ${result.error.message}`);
  if (result.data === null || result.data === undefined) {
    throw new DataLayerError("NOT_FOUND", `${what}: no row returned`);
  }
  return result.data as T;
}

// -------------------------------------------------------------- repository

export function createCaseRepository(client: DataClient) {
  async function getCase(caseId: string): Promise<CaseRow> {
    const res = await client
      .from("cases")
      .select("*")
      .eq("id", caseId)
      .maybeSingle();
    const row = unwrap<CaseRow | null>(res, "load case");
    if (!row) throw new DataLayerError("NOT_FOUND", `case ${caseId} not found`);
    return row;
  }

  async function listParties(caseId: string): Promise<PartyRow[]> {
    const res = await client.from("case_parties").select("*").eq("case_id", caseId);
    if (res.error) throw new Error(`list parties: ${res.error.message}`);
    return (res.data ?? []) as PartyRow[];
  }

  async function listStatements(caseId: string): Promise<StatementRow[]> {
    const res = await client.from("statements").select("*").eq("case_id", caseId);
    if (res.error) throw new Error(`list statements: ${res.error.message}`);
    return (res.data ?? []) as StatementRow[];
  }

  /**
   * Derives the TransitionContext from stored facts. Status-derived facts
   * are sound because the guarded transitions below are the only writers:
   * a case can only BE in respondent_pending if the Bench approved, and
   * can only BE locked-or-later in hypothetical mode if the de-id
   * attestation was recorded at approval. Where the moderation action is
   * readable (moderator sessions), it is the primary source.
   */
  async function getGateState(caseId: string): Promise<GateState> {
    const caseRow = await getCase(caseId);
    const parties = await listParties(caseId);
    const statements = await listStatements(caseId);

    const respondent = parties.find((p) => p.role === "respondent");
    const respondentConsented = Boolean(respondent?.consented_to_publication);
    const statementsLocked =
      statements.some((s) => s.is_locked) || LOCKED_OR_LATER.includes(caseRow.status);

    let benchApproved = PAST_BENCH.includes(caseRow.status);
    let deidentifiedConfirmed =
      caseRow.mode === "hypothetical" && LOCKED_OR_LATER.includes(caseRow.status);

    const actionsRes = await client
      .from("moderation_actions")
      .select("*")
      .eq("case_id", caseId)
      .eq("action", "bench_approve")
      .order("created_at", { ascending: false })
      .limit(1);
    if (!actionsRes.error) {
      const actions = (actionsRes.data ?? []) as {
        metadata?: Record<string, unknown>;
      }[];
      if (actions.length > 0) {
        benchApproved = true;
        if (actions[0].metadata?.deidentified_confirmed === true) {
          deidentifiedConfirmed = true;
        }
      }
    }

    const context: TransitionContext = {
      mode: caseRow.mode,
      respondentConsented,
      benchApproved,
      recordLocked: statementsLocked,
      deidentifiedConfirmed,
    };
    return {
      case: caseRow,
      parties,
      statementsLocked,
      context,
      readyToLock:
        caseRow.status === "respondent_pending" &&
        respondentConsented &&
        benchApproved,
    };
  }

  async function setCaseStatus(caseId: string, status: CaseStatus): Promise<void> {
    const patch: Record<string, unknown> = { status };
    if (status === "record_lock") patch.published_at = new Date().toISOString();
    if (status === "closed") patch.closed_at = new Date().toISOString();
    const res = await client.from("cases").update(patch).eq("id", caseId).select("id");
    if (res.error) throw new Error(`update case status: ${res.error.message}`);
    if (!res.data || (res.data as unknown[]).length === 0) {
      throw new DataLayerError(
        "NOT_FOUND",
        `case ${caseId} not updated (not visible or not writable by this actor)`,
      );
    }
  }

  async function lockStatements(caseId: string): Promise<void> {
    const res = await client
      .from("statements")
      .update({ is_locked: true })
      .eq("case_id", caseId)
      .eq("is_locked", false)
      .select("id");
    if (res.error) throw new Error(`lock statements: ${res.error.message}`);
  }

  /**
   * The one guarded door every status change walks through. `facts` are
   * facts the CALLER is recording atomically with this move (bench
   * approval, consent) — they are merged over the derived context for the
   * check only, and the named operations persist them before/while
   * calling this. A refusal changes nothing.
   */
  async function transitionCaseTo(
    caseId: string,
    to: CaseStatus,
    facts?: Partial<TransitionContext>,
  ): Promise<GateState> {
    const gate = await getGateState(caseId);
    const context = { ...gate.context, ...(facts ?? {}) };
    if (!canTransition(gate.case.status, to, context)) {
      throw new DataLayerError(
        "TRANSITION_REFUSED",
        `state machine refuses ${gate.case.status} -> ${to} ` +
          `(mode=${context.mode}, benchApproved=${context.benchApproved}, ` +
          `respondentConsented=${context.respondentConsented}, ` +
          `deidentifiedConfirmed=${context.deidentifiedConfirmed}, ` +
          `recordLocked=${context.recordLocked})`,
        { from: gate.case.status, to },
      );
    }
    if (to === "record_lock") await lockStatements(caseId);
    await setCaseStatus(caseId, to);
    return getGateState(caseId);
  }

  async function requireModerator(moderatorId: string): Promise<void> {
    const res = await client
      .from("profiles")
      .select("user_id, is_moderator")
      .eq("user_id", moderatorId)
      .maybeSingle();
    const profile = unwrap<{ is_moderator: boolean } | null>(res, "load moderator profile");
    if (!profile?.is_moderator) {
      throw new DataLayerError("NOT_MODERATOR", "actor is not a moderator");
    }
  }

  return {
    // ------------------------------------------------------------- reads
    async listPublicCases(): Promise<CaseRow[]> {
      const res = await client
        .from("public_cases")
        .select("id, mode, status, title, jury_question, category, public_slug, published_at")
        .order("published_at", { ascending: false })
        .limit(50);
      if (res.error) throw new Error(`list public cases: ${res.error.message}`);
      return (res.data ?? []) as CaseRow[];
    },

    async listMyCases(userId: string): Promise<CaseRow[]> {
      const res = await client
        .from("cases")
        .select("id, mode, status, title, jury_question, category, public_slug, published_at")
        .eq("filer_user_id", userId)
        .order("published_at", { ascending: false });
      if (res.error) throw new Error(`list my cases: ${res.error.message}`);
      return (res.data ?? []) as CaseRow[];
    },

    getCase,
    listParties,
    listStatements,
    getGateState,
    transitionCaseTo,

    async listExhibits(caseId: string): Promise<ExhibitRow[]> {
      const res = await client
        .from("exhibits")
        .select("*")
        .eq("case_id", caseId)
        .order("created_at", { ascending: true });
      if (res.error) throw new Error(`list exhibits: ${res.error.message}`);
      return (res.data ?? []) as ExhibitRow[];
    },

    // ------------------------------------------------------------ writes
    /** Creates a private draft. RLS enforces the adult-verified filer. */
    async createCaseDraft(userId: string, draft: NewCaseDraft): Promise<{ id: string }> {
      const res = await client
        .from("cases")
        .insert({
          filer_user_id: userId,
          mode: draft.mode,
          title: draft.title,
          jury_question: draft.juryQuestion,
          category: draft.category,
          requested_outcome: draft.requestedOutcome ?? null,
        })
        .select("id")
        .single();
      const row = unwrap<{ id: string }>(res, "create case draft");
      return { id: row.id };
    },

    /** Ensures the petitioner's party row exists, then files their statement. */
    async addPetitionerStatement(
      caseId: string,
      userId: string,
      body: string,
      displayLabel = "Petitioner",
    ): Promise<StatementRow> {
      const parties = await listParties(caseId);
      let petitioner = parties.find((p) => p.role === "petitioner");
      if (!petitioner) {
        const ins = await client
          .from("case_parties")
          .insert({
            case_id: caseId,
            user_id: userId,
            role: "petitioner",
            display_label: displayLabel,
          })
          .select("*")
          .single();
        petitioner = unwrap<PartyRow>(ins, "create petitioner party");
      }
      const res = await client
        .from("statements")
        .insert({ case_id: caseId, party_id: petitioner.id, body })
        .select("*")
        .single();
      return unwrap<StatementRow>(res, "add petitioner statement");
    },

    /** Ensures a respondent party row exists (moderator/filer action). */
    async ensureRespondentParty(
      caseId: string,
      respondentUserId: string,
      displayLabel = "Respondent",
    ): Promise<PartyRow> {
      const parties = await listParties(caseId);
      const existing = parties.find((p) => p.role === "respondent");
      if (existing) return existing;
      const ins = await client
        .from("case_parties")
        .insert({
          case_id: caseId,
          user_id: respondentUserId,
          role: "respondent",
          display_label: displayLabel,
        })
        .select("*")
        .single();
      return unwrap<PartyRow>(ins, "create respondent party");
    },

    async addExhibit(
      caseId: string,
      input: { label: string; caption: string; partyId?: string | null },
    ): Promise<ExhibitRow> {
      const res = await client
        .from("exhibits")
        .insert({
          case_id: caseId,
          party_id: input.partyId ?? null,
          exhibit_label: input.label,
          caption: input.caption,
        })
        .select("*")
        .single();
      return unwrap<ExhibitRow>(res, "add exhibit");
    },

    /** Filer moves their own draft into private Bench Review. */
    async submitForBenchReview(caseId: string): Promise<GateState> {
      return transitionCaseTo(caseId, "bench_review");
    },

    /**
     * Moderator approves an eligible filing. The approval is recorded in
     * moderation_actions FIRST (with the de-identification attestation for
     * hypothetical mode, as Bench metadata), then the guarded transition
     * runs: two-sided cases advance to respondent_pending (consent still
     * outstanding); hypothetical cases lock the record in the same move —
     * and the state machine refuses that lock unless the attestation was
     * recorded.
     */
    async approveBenchReview(
      caseId: string,
      moderatorId: string,
      options: { deidentifiedConfirmed?: boolean } = {},
    ): Promise<GateState> {
      await requireModerator(moderatorId);
      const gate = await getGateState(caseId);
      if (gate.case.status !== "bench_review") {
        throw new DataLayerError(
          "TRANSITION_REFUSED",
          `bench approval requires status bench_review, found ${gate.case.status}`,
          { from: gate.case.status },
        );
      }
      const isHypothetical = gate.case.mode === "hypothetical";
      const attested = isHypothetical ? options.deidentifiedConfirmed === true : false;
      if (isHypothetical && !attested) {
        throw new DataLayerError(
          "TRANSITION_REFUSED",
          "hypothetical filings cannot be approved without the Bench's " +
            "de-identification attestation (see lib/policy.ts)",
          { from: gate.case.status, to: "record_lock" },
        );
      }
      const ins = await client.from("moderation_actions").insert({
        moderator_user_id: moderatorId,
        case_id: caseId,
        target_type: "case",
        target_id: caseId,
        action: "bench_approve",
        reason: "Bench Review approval (data path)",
        metadata: { deidentified_confirmed: attested },
      });
      if (ins.error) throw new Error(`record bench approval: ${ins.error.message}`);

      const facts: Partial<TransitionContext> = {
        benchApproved: true,
        ...(isHypothetical ? { deidentifiedConfirmed: true } : {}),
      };
      return transitionCaseTo(
        caseId,
        isHypothetical ? "record_lock" : "respondent_pending",
        facts,
      );
    },

    /**
     * The respondent records publication consent: their party row is
     * stamped and a consent_records row is written. This deliberately
     * does NOT move the case status — under the RLS model, status writes
     * past the draft belong to the Bench, which locks the record next
     * (lockRecord). Consent alone never publishes anything. It also does
     * not return the gate state: under RLS the respondent cannot read the
     * case row, so callers refresh gate state from a filer/moderator
     * session instead.
     */
    async recordRespondentConsent(
      caseId: string,
      respondentUserId: string,
    ): Promise<{ consented: true }> {
      const parties = await listParties(caseId);
      const respondent = parties.find(
        (p) => p.role === "respondent" && p.user_id === respondentUserId,
      );
      if (!respondent) {
        throw new DataLayerError(
          "NOT_PARTY",
          "actor is not the respondent of record on this case",
        );
      }
      const upd = await client
        .from("case_parties")
        .update({
          consented_to_publication: true,
          consented_at: new Date().toISOString(),
        })
        .eq("id", respondent.id)
        .select("id");
      if (upd.error) throw new Error(`record consent on party row: ${upd.error.message}`);
      const ins = await client.from("consent_records").insert({
        case_id: caseId,
        user_id: respondentUserId,
        consent_type: "respondent_publication",
        consent_version: "vc-01",
      });
      if (ins.error) throw new Error(`write consent record: ${ins.error.message}`);
      return { consented: true };
    },

    /** Moderator locks the record once every gate fact is stored. */
    async lockRecord(caseId: string, moderatorId: string): Promise<GateState> {
      await requireModerator(moderatorId);
      return transitionCaseTo(caseId, "record_lock");
    },

    /** Moderator opens deliberation on a locked record. */
    async openDeliberation(caseId: string, moderatorId: string): Promise<GateState> {
      await requireModerator(moderatorId);
      return transitionCaseTo(caseId, "deliberating");
    },

    /** Moderator closes deliberation; the verdict may be revealed. */
    async closeDeliberation(caseId: string, moderatorId: string): Promise<GateState> {
      await requireModerator(moderatorId);
      return transitionCaseTo(caseId, "verdict_ready");
    },

    // -------------------------------------------------------------- votes
    /**
     * Casts a juror's vote. Eligibility mirrors the votes insert policy
     * (adult-verified, not the filer, not a party, case deliberating) and
     * is checked here first so the refusal is legible; the database
     * re-checks it under RLS. Qualification booleans are stored as cast;
     * the generated `qualified` column (mirrored by the stub) decides
     * what the tally counts.
     */
    async castVote(
      caseId: string,
      jurorUserId: string,
      vote: CastVote & { reasonCode?: string },
    ): Promise<VoteRow> {
      // A juror cannot read the raw case row under RLS (filer/moderator
      // only), so the status check runs against the public view — the
      // same surface the docket reads. Party/filer exclusion is
      // pre-checked against the rows this actor may see (their own party
      // rows), and the votes insert policy re-checks ALL of it
      // server-side: the database is the enforcement of record.
      const viewRes = await client
        .from("public_cases")
        .select("id, status")
        .eq("id", caseId)
        .maybeSingle();
      if (viewRes.error) throw new Error(`load public case: ${viewRes.error.message}`);
      const pub = viewRes.data as { status: CaseStatus } | null;
      if (!pub) {
        throw new DataLayerError(
          "NOT_FOUND",
          "case is not on the public record (not locked yet, or does not exist)",
        );
      }
      if (pub.status !== "deliberating") {
        throw new DataLayerError(
          "TRANSITION_REFUSED",
          `votes are only accepted while deliberating, found ${pub.status}`,
          { from: pub.status },
        );
      }
      const ownParties = await client
        .from("case_parties")
        .select("id, role")
        .eq("case_id", caseId)
        .eq("user_id", jurorUserId);
      if (ownParties.error) throw new Error(`check party rows: ${ownParties.error.message}`);
      if (((ownParties.data ?? []) as unknown[]).length > 0) {
        throw new DataLayerError("VALIDATION", "a party may not vote on their own case");
      }
      const prof = await client
        .from("profiles")
        .select("user_id, is_adult_verified")
        .eq("user_id", jurorUserId)
        .maybeSingle();
      const profile = unwrap<{ is_adult_verified: boolean } | null>(prof, "load juror profile");
      if (!profile?.is_adult_verified) {
        throw new DataLayerError("VALIDATION", "juror is not adult-verified");
      }
      const res = await client
        .from("votes")
        .insert({
          case_id: caseId,
          juror_user_id: jurorUserId,
          selected_party: vote.selectedParty,
          reason_code: vote.reasonCode ?? null,
          both_sides_viewed: vote.bothSidesViewed,
          required_exhibits_viewed: vote.requiredExhibitsViewed,
          comprehension_passed: vote.comprehensionPassed,
        })
        .select("*")
        .single();
      if (res.error?.code === "42501") {
        throw new DataLayerError(
          "VALIDATION",
          "vote refused by the database policy (ineligible juror or case not deliberating)",
        );
      }
      return unwrap<VoteRow>(res, "cast vote");
    },

    /**
     * The room's tally, counted from STORED votes, qualified only. Reads
     * the aggregate-only case_vote_tally view (the public surface the
     * data-layer RLS draft adds); if the view is unavailable in an older
     * database, falls back to reading vote rows — which under RLS only a
     * moderator can see in full — and applying lib/votes.ts to the rows.
     */
    async getVoteTally(caseId: string): Promise<{
      tally: Record<PartyRole, number>;
      totalQualified: number;
      totalCast: number;
    }> {
      const view = await client
        .from("case_vote_tally")
        .select("selected_party, total_votes, qualified_votes")
        .eq("case_id", caseId);
      if (!view.error && Array.isArray(view.data) && view.data.length > 0) {
        const tally: Record<PartyRole, number> = { petitioner: 0, respondent: 0 };
        let totalCast = 0;
        for (const row of view.data as {
          selected_party: PartyRole;
          total_votes: number | string;
          qualified_votes: number | string;
        }[]) {
          tally[row.selected_party] = Number(row.qualified_votes);
          totalCast += Number(row.total_votes);
        }
        return {
          tally,
          totalQualified: tally.petitioner + tally.respondent,
          totalCast,
        };
      }
      const res = await client.from("votes").select("*").eq("case_id", caseId);
      if (res.error) throw new Error(`tally votes: ${res.error.message}`);
      const rows = (res.data ?? []) as VoteRow[];
      const tally = tallyQualifiedVotes(rows);
      return {
        tally,
        totalQualified: tally.petitioner + tally.respondent,
        totalCast: rows.length,
      };
    },
  };
}

export type CaseRepository = ReturnType<typeof createCaseRepository>;
