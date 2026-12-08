/**
 * Shared party-role type. The recovered schema defines the same enum
 * (party_role) in supabase/schema-recovered.sql.
 */
export const partyRoles = ["petitioner", "respondent"] as const;
export type PartyRole = (typeof partyRoles)[number];
