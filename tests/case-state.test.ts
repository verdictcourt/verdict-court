import { describe, expect, it } from "vitest";
import { canTransition, type CaseStatus, type TransitionContext } from "@/lib/case-state";

const twoSided: TransitionContext = {
  mode: "public_two_sided",
  respondentConsented: false,
  benchApproved: false,
  recordLocked: false,
  deidentifiedConfirmed: false,
};

const hypothetical: TransitionContext = { ...twoSided, mode: "hypothetical" };

describe("bench review is non-bypassable", () => {
  const forwardTargets: CaseStatus[] = [
    "respondent_pending",
    "record_lock",
    "deliberating",
    "verdict_ready",
    "closed",
  ];
  const origins: CaseStatus[] = ["bench_review", "respondent_pending", "record_lock", "deliberating", "verdict_ready"];

  it("refuses every forward move without bench approval, even with consent + lock + de-id", () => {
    const eager: TransitionContext = {
      mode: "public_two_sided",
      respondentConsented: true,
      benchApproved: false,
      recordLocked: true,
      deidentifiedConfirmed: true,
    };
    for (const from of origins) {
      for (const to of forwardTargets) {
        if (from === to) continue;
        expect(canTransition(from, to, eager), `${from} -> ${to}`).toBe(false);
      }
    }
  });

  it("entering bench_review itself needs no approval (it IS the gate)", () => {
    expect(canTransition("draft", "bench_review", twoSided)).toBe(true);
    expect(canTransition("changes_requested", "bench_review", twoSided)).toBe(true);
  });
});

describe("public_two_sided consent enforcement", () => {
  const approved: TransitionContext = { ...twoSided, benchApproved: true };

  it("bench approval alone cannot lock the record without respondent consent", () => {
    expect(canTransition("respondent_pending", "record_lock", approved)).toBe(false);
    expect(canTransition("bench_review", "record_lock", approved)).toBe(false);
  });

  it("bench approval CAN move a two-sided case to respondent_pending (consent not yet required)", () => {
    expect(canTransition("bench_review", "respondent_pending", approved)).toBe(true);
  });

  it("with consent recorded, the record can lock and deliberation can open once locked", () => {
    const consented: TransitionContext = { ...approved, respondentConsented: true };
    expect(canTransition("respondent_pending", "record_lock", consented)).toBe(true);
    const locked: TransitionContext = { ...consented, recordLocked: true };
    expect(canTransition("record_lock", "deliberating", locked)).toBe(true);
    expect(canTransition("deliberating", "verdict_ready", locked)).toBe(true);
    expect(canTransition("verdict_ready", "closed", locked)).toBe(true);
  });

  it("deliberation still refuses to open before the record is locked", () => {
    const consentedUnlocked: TransitionContext = { ...approved, respondentConsented: true, recordLocked: false };
    expect(canTransition("record_lock", "deliberating", consentedUnlocked)).toBe(false);
  });
});

describe("hypothetical de-identification enforcement (readiness addition)", () => {
  const approved: TransitionContext = { ...hypothetical, benchApproved: true };

  it("bench approval alone cannot lock a hypothetical record without the de-id attestation", () => {
    expect(canTransition("bench_review", "record_lock", approved)).toBe(false);
  });

  it("with the de-id attestation, the hypothetical path runs end to end", () => {
    const attested: TransitionContext = { ...approved, deidentifiedConfirmed: true };
    expect(canTransition("bench_review", "record_lock", attested)).toBe(true);
    const locked: TransitionContext = { ...attested, recordLocked: true };
    expect(canTransition("record_lock", "deliberating", locked)).toBe(true);
    expect(canTransition("deliberating", "verdict_ready", locked)).toBe(true);
    expect(canTransition("verdict_ready", "closed", locked)).toBe(true);
  });

  it("respondent consent is irrelevant in hypothetical mode (no named respondent exists)", () => {
    const attestedNoConsent: TransitionContext = {
      ...approved,
      deidentifiedConfirmed: true,
      respondentConsented: false,
      recordLocked: true,
    };
    expect(canTransition("record_lock", "deliberating", attestedNoConsent)).toBe(true);
  });
});

describe("transition table integrity", () => {
  const full: TransitionContext = {
    mode: "public_two_sided",
    respondentConsented: true,
    benchApproved: true,
    recordLocked: true,
    deidentifiedConfirmed: true,
  };

  it("terminal states never move", () => {
    for (const to of ["draft", "bench_review", "record_lock", "deliberating", "closed"] as CaseStatus[]) {
      expect(canTransition("closed", to, full)).toBe(false);
      expect(canTransition("rejected", to, full)).toBe(false);
    }
  });

  it("skips are refused even with every gate satisfied", () => {
    expect(canTransition("draft", "deliberating", full)).toBe(false);
    expect(canTransition("draft", "closed", full)).toBe(false);
    expect(canTransition("bench_review", "verdict_ready", full)).toBe(false);
  });

  it("bench can still reject or disable from review states", () => {
    expect(canTransition("bench_review", "rejected", twoSided)).toBe(true);
    expect(canTransition("bench_review", "changes_requested", twoSided)).toBe(true);
    expect(canTransition("record_lock", "disabled", twoSided)).toBe(true);
  });
});
