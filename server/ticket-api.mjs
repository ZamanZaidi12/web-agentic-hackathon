// One ticket site's open-ticketing REST API, without any HTTP server around it, so the
// local server (server/ticketd.mjs) and the Vercel function (api/ticket.js) answer the
// same way.

import { istDate } from "./ticket-store.mjs";

/**
 * The cities a trip site serves, per category, for its search form: where trips leave
 * from and go to, and the cities with hotels.
 */
export function places(c) {
  const out = {};
  for (const i of c.items) {
    if (!i.from && !i.city) continue;
    const p = (out[i.category] ??= { from: new Set(), to: new Set() });
    if (i.from) p.from.add(i.from);
    p.to.add(i.to || i.city);
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, { from: [...v.from].sort(), to: [...v.to].sort() }]));
}

/**
 * Answer one API request.
 *
 * :param req: { method, pathname, query (object), body (parsed JSON, or undefined when
 *   a POST's body was not JSON), store (TicketStore), origin (the site's public origin) }.
 * :return: { status, body, write } where write says the store changed and must be
 *   saved, or null when the path is not part of the API (a static file, say).
 */
export function handleTicketApi({ method, pathname: p, query: q, body, store, origin }) {
  if (method === "GET") {
    const ok = (data) => ({ status: 200, body: data, write: false });
    if (p === "/.well-known/ticketing.json") return ok(store.capability(origin));
    if (p === "/status.json") return ok(store.statusFeed());
    if (p === "/api/info") {
      const c = store.config;
      return ok({ name: c.name, about: c.about, city: c.city, address: c.address, venues: c.venues || [], places: places(c), categories: c.categories, unit: c.unit, policies: c.policies, today: istDate(0) });
    }
    if (p === "/api/offers") return ok({ offers: store.config.offers });
    // A quote only reads, so it is a GET: lists are comma-separated. POST still works.
    if (p === "/api/quote") {
      const list = (k) => (q[k] ? q[k].split(",").filter(Boolean) : []);
      return ok(store.quote({ listing_id: q.listing_id, qty: Number(q.qty), entitlements: { banks: list("banks"), concessions: list("concessions") }, bundle_categories: list("bundle_categories") }));
    }
    if (p === "/api/listings") return ok({ listings: store.search(q) });
    if (p.startsWith("/api/listings/")) {
      const l = store.listing(decodeURIComponent(p.slice("/api/listings/".length)));
      return l ? ok({ ok: true, listing: l }) : { status: 404, body: { ok: false, reason: "No such listing." }, write: false };
    }
    if (p.startsWith("/api/holds/")) return ok(store.getHold(decodeURIComponent(p.slice("/api/holds/".length))));
    if (p.startsWith("/api/bookings/")) return ok(store.booking(decodeURIComponent(p.slice("/api/bookings/".length))));
    return null;
  }
  if (method === "POST") {
    const routes = {
      "/api/quote": () => store.quote(body),
      "/api/hold": () => store.hold(body),
      "/api/release": () => store.release(body),
      "/api/pay/authorize": () => store.authorize(body),
      "/api/confirm": () => store.confirm(body),
      "/api/cancel": () => store.cancel(body),
      // Demo control for the video: the operator delays or cancels a listing.
      "/api/demo/disrupt": () => store.disrupt(body),
    };
    if (!routes[p]) return null;
    if (body === undefined || body === null || typeof body !== "object") return { status: 400, body: { ok: false, reason: "Send a JSON body." }, write: false };
    return { status: 200, body: routes[p](), write: p !== "/api/quote" };
  }
  return null;
}
