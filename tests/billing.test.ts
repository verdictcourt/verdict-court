import { describe, expect, it, vi } from "vitest";
import {
  billingConfigFromEnv,
  mapVerifiedSale,
  processGumroadPing,
  type BillingConfig,
  type PingDeps,
  type SubscriptionRecord,
  type VerifiedSale,
} from "@/lib/billing/gumroad";

const config: BillingConfig = {
  enabled: true,
  pingSecret: "test-ping-secret",
  accessToken: "test-access-token",
  sellerId: "seller-1",
  productId: "verdict-court-monthly",
  priceUsd: 49,
};

const goodSale: VerifiedSale = {
  id: "sale-1",
  seller_id: "seller-1",
  product_permalink: "verdict-court-monthly",
  email: "Juror@Example.com",
  price: 4900,
  subscription_id: "sub-1",
};

function makeDeps(sale: VerifiedSale | null, userId: string | null = "user-1") {
  const upserts: SubscriptionRecord[] = [];
  const deps: PingDeps = {
    config,
    fetchSale: vi.fn(async () => sale),
    resolveUserByEmail: vi.fn(async () => userId),
    upsertSubscription: vi.fn(async (record: SubscriptionRecord) => {
      upserts.push(record);
    }),
  };
  return { deps, upserts };
}

const form = (entries: Record<string, string>) => new URLSearchParams(entries);

describe("processGumroadPing", () => {
  it("is inert when billing is disabled", async () => {
    const { deps } = makeDeps(goodSale);
    deps.config = { ...config, enabled: false };
    const outcome = await processGumroadPing({ secret: "test-ping-secret", form: form({ sale_id: "sale-1" }) }, deps);
    expect(outcome.httpStatus).toBe(404);
    expect(deps.fetchSale).not.toHaveBeenCalled();
  });

  it("rejects a bad secret before any sale is fetched", async () => {
    const { deps, upserts } = makeDeps(goodSale);
    const outcome = await processGumroadPing({ secret: "wrong", form: form({ sale_id: "sale-1" }) }, deps);
    expect(outcome).toEqual({ httpStatus: 401, code: "bad_secret" });
    expect(deps.fetchSale).not.toHaveBeenCalled();
    expect(upserts).toHaveLength(0);
  });

  it("requires a sale_id", async () => {
    const { deps } = makeDeps(goodSale);
    const outcome = await processGumroadPing({ secret: "test-ping-secret", form: form({}) }, deps);
    expect(outcome.httpStatus).toBe(400);
  });

  it("fails closed (503) when the sale cannot be re-fetched and verified", async () => {
    const { deps, upserts } = makeDeps(null);
    const outcome = await processGumroadPing({ secret: "test-ping-secret", form: form({ sale_id: "sale-1" }) }, deps);
    expect(outcome.httpStatus).toBe(503);
    expect(upserts).toHaveLength(0);
  });

  it("ignores Gumroad test sales", async () => {
    const { deps, upserts } = makeDeps({ ...goodSale, test: true });
    const outcome = await processGumroadPing({ secret: "test-ping-secret", form: form({ sale_id: "sale-1" }) }, deps);
    expect(outcome.code).toBe("test_sale_ignored");
    expect(upserts).toHaveLength(0);
  });

  it("activates a verified $49 sale for the resolved buyer, email normalized", async () => {
    const { deps, upserts } = makeDeps(goodSale);
    const outcome = await processGumroadPing({ secret: "test-ping-secret", form: form({ sale_id: "sale-1" }) }, deps);
    expect(outcome).toEqual({ httpStatus: 200, code: "processed", state: "Active" });
    expect(deps.resolveUserByEmail).toHaveBeenCalledWith("juror@example.com");
    expect(upserts).toEqual([
      {
        userId: "user-1",
        buyerEmail: "juror@example.com",
        externalSubscriptionId: "sub-1",
        externalSaleId: "sale-1",
        state: "Active",
        priceUsd: 49,
        source: "gumroad",
      },
    ]);
  });

  it("never creates state for an unknown buyer (404, no upsert)", async () => {
    const { deps, upserts } = makeDeps(goodSale, null);
    const outcome = await processGumroadPing({ secret: "test-ping-secret", form: form({ sale_id: "sale-1" }) }, deps);
    expect(outcome.httpStatus).toBe(404);
    expect(upserts).toHaveLength(0);
  });

  it("is idempotent: a replayed ping upserts the identical record", async () => {
    const { deps, upserts } = makeDeps(goodSale);
    await processGumroadPing({ secret: "test-ping-secret", form: form({ sale_id: "sale-1" }) }, deps);
    await processGumroadPing({ secret: "test-ping-secret", form: form({ sale_id: "sale-1" }) }, deps);
    expect(upserts).toHaveLength(2);
    expect(upserts[0]).toEqual(upserts[1]);
  });
});

describe("mapVerifiedSale identity + price verification", () => {
  it("rejects a wrong seller", () => {
    expect(() => mapVerifiedSale({ ...goodSale, seller_id: "someone-else" }, config)).toThrowError(/seller/);
  });

  it("rejects a wrong product", () => {
    expect(() =>
      mapVerifiedSale({ ...goodSale, product_permalink: "other-product", product_id: "other" }, config),
    ).toThrowError(/product/);
  });

  it("rejects any amount other than the exact ruled $49 (4900 cents)", () => {
    expect(() => mapVerifiedSale({ ...goodSale, price: 9899 }, config)).toThrowError(/amount/);
    expect(() => mapVerifiedSale({ ...goodSale, price: 0 }, config)).toThrowError(/amount/);
    expect(() => mapVerifiedSale({ ...goodSale, price: undefined }, config)).toThrowError(/amount/);
  });

  it("maps refund / chargeback / dispute to Past Due", () => {
    expect(mapVerifiedSale({ ...goodSale, refunded: true }, config).state).toBe("Past Due");
    expect(mapVerifiedSale({ ...goodSale, chargebacked: true }, config).state).toBe("Past Due");
    expect(mapVerifiedSale({ ...goodSale, disputed: true }, config).state).toBe("Past Due");
  });

  it("maps an ended subscription to Cancelled, which wins over Past Due", () => {
    expect(mapVerifiedSale({ ...goodSale, subscription_ended_at: "2027-01-01T00:00:00Z" }, config).state).toBe(
      "Cancelled",
    );
    expect(
      mapVerifiedSale({ ...goodSale, refunded: true, cancelled_at: "2027-01-01T00:00:00Z" }, config).state,
    ).toBe("Cancelled");
  });

  it("falls back to the sale id when no subscription id is present", () => {
    const mapped = mapVerifiedSale({ ...goodSale, subscription_id: undefined }, config);
    expect(mapped.externalSubscriptionId).toBe("sale-1");
  });
});

describe("billingConfigFromEnv", () => {
  it("defaults to disabled with the ruled $49 price", () => {
    const cfg = billingConfigFromEnv({});
    expect(cfg.enabled).toBe(false);
    expect(cfg.priceUsd).toBe(49);
  });
});
