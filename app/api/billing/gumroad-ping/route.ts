import { createClient } from "@supabase/supabase-js";
import {
  billingConfigFromEnv,
  fetchGumroadSale,
  processGumroadPing,
  type SubscriptionRecord,
} from "@/lib/billing/gumroad";

/**
 * Gumroad native-ping endpoint for Verdict Court billing (readiness build).
 *
 * Gumroad cannot set custom headers on pings, so the shared secret travels
 * in the ping URL as ?key=<VC_BILLING_PING_SECRET> (the x-vc-webhook-secret
 * header is also accepted, for API-level tests). Configure the product's
 * Ping URL as:
 *   https://<your-domain>/api/billing/gumroad-ping?key=<VC_BILLING_PING_SECRET>
 * Keep raw query strings out of proxy/access logs — the URL carries the secret.
 *
 * The route is inert (404) until VC_BILLING_ENABLED is set with complete
 * config. User resolution and subscription writes use the Supabase
 * service-role key, which is server-only and never shipped to the browser.
 */
export async function POST(request: Request) {
  const config = billingConfigFromEnv(process.env);
  if (!config.enabled) return new Response("Not found", { status: 404 });

  const url = new URL(request.url);
  const secret = url.searchParams.get("key") ?? request.headers.get("x-vc-webhook-secret");
  const form = new URLSearchParams(await request.text());

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey || !config.accessToken) {
    return Response.json({ ok: false, code: "billing_misconfigured" }, { status: 503 });
  }
  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const outcome = await processGumroadPing(
    { secret, form },
    {
      config,
      fetchSale: (saleId) => fetchGumroadSale(saleId, config.accessToken as string),
      // Pilot-grade resolution: match the verified buyer email against the
      // Supabase auth user list. Replaced by a billing-identities table if
      // the user base outgrows a list scan (see deploy package).
      resolveUserByEmail: async (email) => {
        const { data, error } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
        if (error || !data) return null;
        const match = data.users.find((u) => (u.email ?? "").toLowerCase() === email);
        return match?.id ?? null;
      },
      upsertSubscription: async (record: SubscriptionRecord) => {
        const { error } = await admin.from("subscriptions").upsert(
          {
            user_id: record.userId,
            buyer_email: record.buyerEmail,
            source: record.source,
            external_subscription_id: record.externalSubscriptionId,
            external_sale_id: record.externalSaleId,
            state: record.state,
            price_usd: record.priceUsd,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "source,external_subscription_id" },
        );
        if (error) throw error;
      },
    },
  );

  return Response.json(
    { ok: outcome.httpStatus < 300, code: outcome.code, state: outcome.state ?? null },
    { status: outcome.httpStatus },
  );
}
