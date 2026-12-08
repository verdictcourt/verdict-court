import { describe, expect, it } from "vitest";
import { isQualifiedVote, tallyQualifiedVotes, type CastVote } from "@/lib/votes";

const qualified: CastVote = {
  selectedParty: "petitioner",
  bothSidesViewed: true,
  requiredExhibitsViewed: true,
  comprehensionPassed: true,
};

describe("vote qualification (mirrors the votes.qualified generated column)", () => {
  it("all three conditions are required — the full truth table", () => {
    for (const both of [false, true]) {
      for (const exhibits of [false, true]) {
        for (const comprehension of [false, true]) {
          expect(
            isQualifiedVote({
              bothSidesViewed: both,
              requiredExhibitsViewed: exhibits,
              comprehensionPassed: comprehension,
            }),
          ).toBe(both && exhibits && comprehension);
        }
      }
    }
  });

  it("tallies count qualified votes only, per side", () => {
    const votes: CastVote[] = [
      qualified,
      { ...qualified, selectedParty: "respondent" },
      { ...qualified, bothSidesViewed: false }, // unqualified petitioner vote — excluded
      { ...qualified, selectedParty: "respondent", comprehensionPassed: false }, // excluded
      { ...qualified, requiredExhibitsViewed: false }, // excluded
    ];
    expect(tallyQualifiedVotes(votes)).toEqual({ petitioner: 1, respondent: 1 });
  });

  it("an empty jury tallies zero on both sides", () => {
    expect(tallyQualifiedVotes([])).toEqual({ petitioner: 0, respondent: 0 });
  });
});
