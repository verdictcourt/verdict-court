import type { PartyRole } from "@/lib/parties";

/**
 * Vote qualification — the TypeScript mirror of the database rule.
 *
 * The `votes.qualified` column in supabase/schema-recovered.sql is a STORED
 * generated column: (both_sides_viewed AND required_exhibits_viewed AND
 * comprehension_passed). The database is the enforcement of record; this
 * helper exists so application code (and the test floor) applies the exact
 * same rule before a vote is ever written, and so tallies never count an
 * unqualified vote.
 */

export type VoteQualificationInput = {
  bothSidesViewed: boolean;
  requiredExhibitsViewed: boolean;
  comprehensionPassed: boolean;
};

export function isQualifiedVote(vote: VoteQualificationInput): boolean {
  return Boolean(
    vote.bothSidesViewed && vote.requiredExhibitsViewed && vote.comprehensionPassed,
  );
}

export type CastVote = VoteQualificationInput & {
  selectedParty: PartyRole;
};

/** Count only qualified votes, per side. Unqualified votes are excluded entirely. */
export function tallyQualifiedVotes(votes: readonly CastVote[]): Record<PartyRole, number> {
  const tally: Record<PartyRole, number> = { petitioner: 0, respondent: 0 };
  for (const vote of votes) {
    if (isQualifiedVote(vote)) tally[vote.selectedParty] += 1;
  }
  return tally;
}
