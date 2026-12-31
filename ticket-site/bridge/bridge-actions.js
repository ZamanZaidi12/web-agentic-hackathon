// The reads this ticket site shares with other agent sites, through its action bridge.
// They run in a hidden frame on this site's origin and call this site's own API. They
// return only what the public page shows: listings, availability, offers and prices.
// Holds and bookings are not shared here: PlanLock-style coordinators use the site's
// open ticketing API (see /.well-known/ticketing.json) after their visitor agrees.

const API = new URL("../api/", import.meta.url).href;

async function api(path, body) {
  const response = await fetch(API + path, body === undefined
    ? { cache: "no-store" }
    : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return response.json();
}

class BridgeActions {
  /** Every site may call these reads: they return only public facts. */
  static EVERY_SITE = ["*"];

  static registerActions(actions) {
    actions.register({
      name: "get_site_info",
      description: "Read this site's facts (name, about, address, policies, today's date), its offers and its page link. Changes nothing.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.EVERY_SITE,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => {
        const [site, { offers }] = await Promise.all([api("info"), api("offers")]);
        return { site, offers, page_url: new URL("../", import.meta.url).href };
      },
    });
    actions.register({
      name: "search_listings",
      description: "Search what can be booked, with live availability and any delay or cancellation notice. Dates are YYYY-MM-DD within the next 7 days; times are HH:MM, India time.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.EVERY_SITE,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          date: { type: "string", format: "date" },
          category: { type: "string" },
          q: { type: "string", maxLength: 60 },
          from_time: { type: "string", minLength: 5, maxLength: 5 },
          to_time: { type: "string", minLength: 5, maxLength: 5 },
        },
      },
      execute: async (args) => {
        const params = new URLSearchParams(Object.entries(args || {}).filter(([, v]) => v));
        return api(`listings?${params}`);
      },
    });
    actions.register({
      name: "quote",
      description: "Get the best price for a listing and quantity with the offers the visitor qualifies for. Changes nothing.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.EVERY_SITE,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["listing_id", "qty"],
        properties: {
          listing_id: { type: "string", maxLength: 80 },
          qty: { type: "integer", minimum: 1, maximum: 10 },
          bundle_categories: { type: "array", items: { type: "string" }, maxItems: 5 },
        },
      },
      execute: (args) => api("quote", { listing_id: args.listing_id, qty: args.qty, entitlements: {}, bundle_categories: args.bundle_categories || [] }),
    });
  }
}

export const registerActions = BridgeActions.registerActions;
