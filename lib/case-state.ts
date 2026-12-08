export const caseStatuses = [
  "draft",
  "bench_review",
  "changes_requested",
  "respondent_pending",
  "record_lock",
  "deliberating",
  "verdict_ready",
  "closed",
  "rejected",
  "disabled",
] as const;

export type CaseStatus = (typeof caseStatuses)[number];
export type CaseMode = "public_two_sided" | "hypothetical";

const transitions: Record<CaseStatus, readonly CaseStatus[]> = {
  draft: ["bench_review"],
  bench_review: ["changes_requested", "respondent_pending", "record_lock", "rejected", "disabled"],
  changes_requested: ["bench_review", "rejected"],
  respondent_pending: ["bench_review", "record_lock", "rejected", "disabled"],
  record_lock: ["deliberating", "disabled"],
  deliberating: ["verdict_ready", "disabled"],
  verdict_ready: ["closed", "disabled"],
  closed: [],
  rejected: [],
  disabled: ["bench_review", "closed"],
};

export type TransitionContext = {
  mode: CaseMode;
  respondentConsented: boolean;
  benchApproved: boolean;
  recordLocked: boolean;
  /**
   * Readiness addition (2026-12-07): the Bench's recorded attestation that a
   * hypothetical-mode filing has been de-identified (no full names, handles,
   * employers, addresses, schools, unique photos, phone numbers, or license
   * plates — see lib/policy.ts `hypotheticalIdentifiersToRemove`). VC-01
   * asserted this rule in copy only; the state machine now enforces it.
   */
  deidentifiedConfirmed: boolean;
};

const benchGatedTargets: readonly CaseStatus[] = ["respondent_pending", "record_lock", "deliberating", "verdict_ready", "closed"];
const consentGatedTargets: readonly CaseStatus[] = ["record_lock", "deliberating", "verdict_ready", "closed"];
const lockGatedTargets: readonly CaseStatus[] = ["deliberating", "verdict_ready", "closed"];

export function canTransition(from: CaseStatus, to: CaseStatus, context: TransitionContext) {
  if (!transitions[from].includes(to)) return false;
  if (benchGatedTargets.includes(to) && !context.benchApproved) return false;
  if (context.mode === "public_two_sided" && consentGatedTargets.includes(to) && !context.respondentConsented) return false;
  if (context.mode === "hypothetical" && consentGatedTargets.includes(to) && !context.deidentifiedConfirmed) return false;
  if (lockGatedTargets.includes(to) && !context.recordLocked) return false;
  return true;
}
