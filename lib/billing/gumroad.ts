import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Verdict Court — Gumroad billing (readiness build, 2026-12-07).
 *
 * Fleet pattern, adapted to this stack (Next.js route handler instead of a
 * Python webhook): Gumroad's native ping is NEVER trusted. The ping only
 * carries a sale id; the sale is re-fetched from the Gumroad API with a
 * server-only token and verified for seller identity, product identity, and
 * the exact founder-ruled price ($49/user/month, server config only) before
 * any state changes. The subscriber is resolved from the VERIFIED sale's
 * buyer email only — a ping can never invent or reassign a user.
 *
 * Everything is behind VC_BILLING_ENABLED (default OFF). When off, the route
 * returns 404 and this module changes nothing.
 *
 * The verified-sale field names follow Gumroad's documented Sales API; they
 * are re-confirmed against the live API at staging with the founder's token
 * (founder checklist F5) before the flag is ever flipped.
 *
 * Verdict Court is an entertainment product — structured community
 * deliberation. It is not a court, arbitration service, or source of legal
 * advice; billing copy keeps that boundary.
 */

export const subscriptionStates = ["Active", "Past Due", "Cancelled"] as const;
export type SubscriptionState = (typeof subscriptionStates)[number];

export type BillingConfig = {
  enabled: boolean;
  pingSecret: string | null;
  accessToken: string | null;
  sellerId: string | null;
  productId: string | null;
  /** Founder-ruled unit price, whole USD. Server config only — never the payload. */
  priceUsd: number;
};

export function billingConfigFromEnv(env: Record<string, string | undefined>): BillingConfig {
  const price = Number.parseInt(env.VC_BILLING_PRICE_USD ?? "49", 10);
  return {
    enabled: env.VC_BILLING_ENABLED === "1" || env.VC_BILLING_ENABLED === "true",
    pingSecret: env.VC_BILLING_PING_SECRET || null,
    accessToken: env.VC_GUMROAD_ACCESS_TOKEN || null,
    sellerId: env.VC_GUMROAD_SELLER_ID || null,
    productId: env.VC_GUMROAD_PRODUCT_ID || null,
    priceUsd: Number.isFinite(price) && price > 0 ? price : 49,
  };
}

/** Fail-closed completeness check, mirroring the fleet's startup refusals. */
export function billingConfigProblems(config: BillingConfig): string[] {
  if (!config.enabled) return [];
  const problems: string[] = [];
  if (!config.pingSecret) problems.push("VC_BILLING_PING_SECRET is required when billing is enabled");
  if (!config.accessToken) problems.push("VC_GUMROAD_ACCESS_TOKEN is required when billing is enabled");
  if (!config.sellerId) problems.push("VC_GUMROAD_SELLER_ID is required when billing is enabled");
  if (!config.productId) problems.push("VC_GUMROAD_PRODUCT_ID is required when billing is enabled");
  return problems;
}

function constantTimeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

/** Subset of the Gumroad Sales API sale object this module relies on. */
export type VerifiedSale = {
  id: string;
  seller_id?: string;
  product_id?: string;
  product_permalink?: string;
  email?: string;
  price?: number; // cents
  test?: boolean;
  refunded?: boolean;
  chargebacked?: boolean;
  disputed?: boolean;
  subscription_id?: string;
  cancelled_at?: string | null;
  subscription_ended_at?: string | null;
  ended_at?: string | null;
};

export type SubscriptionRecord = {
  userId: string;
  buyerEmail: string;
  externalSubscriptionId: string;
  externalSaleId: string;
  state: SubscriptionState;
  priceUsd: number;
  source: "gumroad";
};

export class BillingError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Validate a re-fetched sale and map it to a subscription state.
 * Throws BillingError (no state may change) on any identity/price mismatch.
 */
export function mapVerifiedSale(
  sale: VerifiedSale,
  config: BillingConfig,
): { buyerEmail: string; externalSubscriptionId: string; state: SubscriptionState } {
  if (config.sellerId && sale.seller_id !== config.sellerId) {
    throw new BillingError(422, "seller_mismatch", "Verified sale seller does not match the configured seller.");
  }
  if (
    config.productId &&
    sale.product_id !== config.productId &&
    sale.product_permalink !== config.productId
  ) {
    throw new BillingError(422, "product_mismatch", "Verified sale product does not match the configured product.");
  }
  if (typeof sale.price !== "number" || sale.price !== config.priceUsd * 100) {
    throw new BillingError(422, "amount_mismatch", "Verified sale amount does not equal the configured price.");
  }
  const buyerEmail = (sale.email ?? "").trim().toLowerCase();
  if (!buyerEmail) {
    throw new BillingError(422, "buyer_missing", "Verified sale carries no buyer email.");
  }
  let state: SubscriptionState = "Active";
  if (sale.refunded || sale.chargebacked || sale.disputed) state = "Past Due";
  if (sale.cancelled_at || sale.subscription_ended_at || sale.ended_at) state = "Cancelled";
  return {
    buyerEmail,
    externalSubscriptionId: sale.subscription_id ?? sale.id,
    state,
  };
}

export type PingDeps = {
  config: BillingConfig;
  fetchSale: (saleId: string) => Promise<VerifiedSale | null>;
  resolveUserByEmail: (email: string) => Promise<string | null>;
  upsertSubscription: (record: SubscriptionRecord) => Promise<void>;
};

export type PingOutcome = { httpStatus: number; code: string; state?: SubscriptionState };

/**
 * Process one native Gumroad ping. The ping form is used ONLY for the sale
 * id; every fact that matters comes from the re-fetched sale. Upserts are
 * keyed by the external subscription id, so replayed pings are idempotent.
 */
export async function processGumroadPing(
  input: { secret: string | null; form: URLSearchParams },
  deps: PingDeps,
): Promise<PingOutcome> {
  const { config } = deps;
  if (!config.enabled) return { httpStatus: 404, code: "billing_disabled" };
  const problems = billingConfigProblems(config);
  if (problems.length > 0) return { httpStatus: 503, code: "billing_misconfigured" };
  if (!input.secret || !config.pingSecret || !constantTimeEqual(input.secret, config.pingSecret)) {
    return { httpStatus: 401, code: "bad_secret" };
  }
  const saleId = input.form.get("sale_id");
  if (!saleId) return { httpStatus: 400, code: "sale_id_missing" };

  let sale: VerifiedSale | null;
  try {
    sale = await deps.fetchSale(saleId);
  } catch {
    return { httpStatus: 503, code: "sale_unverifiable" };
  }
  if (!sale) return { httpStatus: 503, code: "sale_unverifiable" };
  if (sale.test) return { httpStatus: 200, code: "test_sale_ignored" };

  let mapped: ReturnType<typeof mapVerifiedSale>;
  try {
    mapped = mapVerifiedSale(sale, config);
  } catch (err) {
    if (err instanceof BillingError) return { httpStatus: err.httpStatus, code: err.code };
    throw err;
  }

  const userId = await deps.resolveUserByEmail(mapped.buyerEmail);
  if (!userId) return { httpStatus: 404, code: "buyer_unknown" };

  await deps.upsertSubscription({
    userId,
    buyerEmail: mapped.buyerEmail,
    externalSubscriptionId: mapped.externalSubscriptionId,
    externalSaleId: sale.id,
    state: mapped.state,
    priceUsd: config.priceUsd,
    source: "gumroad",
  });
  return { httpStatus: 200, code: "processed", state: mapped.state };
}

/** Real Gumroad Sales API fetch (server-only token). Used by the route; tests inject a stub. */
export async function fetchGumroadSale(saleId: string, accessToken: string): Promise<VerifiedSale | null> {
  const res = await fetch(`https://api.gumroad.com/v2/sales/${encodeURIComponent(saleId)}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return null;
  const body = (await res.json()) as { success?: boolean; sale?: VerifiedSale };
  return body.success && body.sale ? body.sale : null;
}
