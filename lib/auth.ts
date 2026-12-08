import { createClient } from "@/lib/supabase/server";
import { isAuthEnabled, type Profile } from "@/lib/auth-shared";

/**
 * Auth seam (readiness build, 2026-12-07) — flag-OFF by default.
 *
 * VC-01 shipped Supabase browser/server helpers that nothing imported, and
 * no sign-up/log-in UI at all. This module is the server-side seam the real
 * auth build plugs into: when NEXT_PUBLIC_VC_AUTH_ENABLED is not "true", or
 * Supabase is not configured, every function reports "disabled" and the
 * prototype behaves exactly as VC-01 did. Turning the flag on is a founder
 * go-live step (checklist F3), after a Supabase project exists.
 *
 * The flag check and Profile type live in lib/auth-shared.ts (no
 * server-only imports) so browser code can use them too; they are
 * re-exported here for the readiness build's original import sites.
 */

export { isAuthEnabled };
export type { Profile };

export type CurrentUserResult =
  | { enabled: false }
  | { enabled: true; userId: string | null; profile: Profile | null };

export async function getCurrentUser(): Promise<CurrentUserResult> {
  if (!isAuthEnabled()) return { enabled: false };
  const supabase = await createClient();
  if (!supabase) return { enabled: true, userId: null, profile: null };

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { enabled: true, userId: null, profile: null };

  const { data: profile } = await supabase
    .from("profiles")
    .select("user_id, display_name, handle, is_adult_verified, is_moderator")
    .eq("user_id", user.id)
    .maybeSingle();

  return { enabled: true, userId: user.id, profile: (profile as Profile | null) ?? null };
}
