/**
 * Auth flag + profile types shared by server and browser code.
 *
 * Kept free of server-only imports (next/headers) so the client bundle
 * can read the flag: lib/auth.ts (server seam) re-exports these, and
 * lib/data/browser.ts imports them directly.
 */

export function isAuthEnabled(): boolean {
  return process.env.NEXT_PUBLIC_VC_AUTH_ENABLED === "true";
}

export type Profile = {
  user_id: string;
  display_name: string;
  handle: string | null;
  is_adult_verified: boolean;
  is_moderator: boolean;
};
