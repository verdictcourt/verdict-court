import { describe, expect, it } from "vitest";
import {
  hypotheticalIdentifiersToRemove,
  launchCategories,
  prohibitedCaseSignals,
} from "@/lib/policy";

describe("policy taxonomy (load-bearing product boundary)", () => {
  it("hypothetical mode's de-identification list covers the core identifiers", () => {
    for (const identifier of ["full names", "handles", "employers", "addresses", "schools", "phone numbers"]) {
      expect(hypotheticalIdentifiersToRemove).toContain(identifier);
    }
  });

  it("prohibited signals keep the entertainment boundary: no crime, minors, or active litigation", () => {
    for (const signal of [
      "violent crime allegation",
      "child abuse",
      "domestic violence adjudication",
      "active litigation",
      "minor as a party",
      "intimate imagery",
      "self-harm threat",
    ]) {
      expect(prohibitedCaseSignals).toContain(signal);
    }
  });

  it("launch categories stay in low-risk interpersonal territory", () => {
    expect(launchCategories).toContain("relationships");
    expect(launchCategories).toContain("small informal money disagreements");
    expect(launchCategories.length).toBe(8);
  });
});
