import { createClient } from "@/lib/supabase/server";
import { isAuthEnabled } from "@/lib/auth";
import {
  createCaseRepository,
  type CaseRow,
  type DataClient,
  type NewCaseDraft,
} from "@/lib/data/repository";

/**
 * Case data layer — server-side entry points (flag-OFF by default).
 *
 * Since the 2026-12-08 data-path build-out, the actual data access lives
 * in lib/data/repository.ts (an injectable-client repository the browser
 * wiring in lib/data/browser.ts shares). These wrappers keep the
 * readiness build's original contract: when auth is disabled, every
 * function returns { enabled: false } and VC-01's local-state behavior is
 * unchanged; public reads go through the `public_cases` VIEW only.
 */

export type PublicCase = Pick<
  CaseRow,
  | "id"
  | "mode"
  | "status"
  | "title"
  | "jury_question"
  | "category"
  | "public_slug"
  | "published_at"
>;

export type DataResult<T> = { enabled: false } | { enabled: true; data: T };

export type { NewCaseDraft };

async function withRepository<T>(
  run: (repo: ReturnType<typeof createCaseRepository>) => Promise<T>,
  empty: T,
): Promise<DataResult<T>> {
  if (!isAuthEnabled()) return { enabled: false };
  const supabase = await createClient();
  if (!supabase) return { enabled: true, data: empty };
  return {
    enabled: true,
    data: await run(createCaseRepository(supabase as unknown as DataClient)),
  };
}

export async function listPublicCases(): Promise<DataResult<PublicCase[]>> {
  return withRepository((repo) => repo.listPublicCases() as Promise<PublicCase[]>, []);
}

export async function listMyCases(userId: string): Promise<DataResult<PublicCase[]>> {
  return withRepository(
    (repo) => repo.listMyCases(userId) as Promise<PublicCase[]>,
    [],
  );
}

/** Creates a private draft. RLS enforces adult-verified filer; status starts at 'draft'. */
export async function createCaseDraft(
  userId: string,
  draft: NewCaseDraft,
): Promise<DataResult<{ id: string }>> {
  return withRepository((repo) => repo.createCaseDraft(userId, draft), { id: "" });
}
