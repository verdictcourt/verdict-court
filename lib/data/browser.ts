"use client";

import { createClient } from "@/lib/supabase/client";
import { isAuthEnabled, type Profile } from "@/lib/auth-shared";
import {
  createCaseRepository,
  type CaseRepository,
  type DataClient,
} from "@/lib/data/repository";

/**
 * Browser wiring for the data path (2026-12-08). The client component
 * calls getBrowserData() once on mount:
 *  - flag OFF or Supabase unconfigured -> null, and the component runs
 *    VC-01's local-state prototype exactly as before (this module's
 *    client factory is never even invoked in that case);
 *  - flag ON -> a repository over the browser Supabase client, plus the
 *    signed-in session user and their profile when a session exists.
 * There is deliberately no sign-up/log-in UI yet: identity arrives with
 * the founder's Supabase project (checklist F2/F6), and until then a
 * flag-ON visit without a session shows a notice instead of writing.
 */

export type BrowserData = {
  repo: CaseRepository;
  userId: string | null;
  profile: Profile | null;
};

export async function getBrowserData(): Promise<BrowserData | null> {
  if (!isAuthEnabled()) return null;
  const supabase = createClient();
  if (!supabase) return null;

  const repo = createCaseRepository(supabase as unknown as DataClient);

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { repo, userId: null, profile: null };

  const { data: profile } = await supabase
    .from("profiles")
    .select("user_id, display_name, handle, is_adult_verified, is_moderator")
    .eq("user_id", user.id)
    .maybeSingle();

  return { repo, userId: user.id, profile: (profile as Profile | null) ?? null };
}
