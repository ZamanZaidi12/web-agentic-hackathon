// Registers PlanLock's operations with the agent runtime. Each wraps a method of
// App.page, which the page's own buttons also use.
//
// Descriptions are kept short on purpose: the runtime sends every tool definition with
// every model call, so each word here is paid for many times per visitor message.
import { App } from "./app.js";

const CATEGORY = { type: "string", enum: ["movie", "concert", "sport", "dining", "ride", "train", "flight", "hotel"] };
const NONE = { type: "object", properties: {}, additionalProperties: false };

// ----- What the model sees -----
// The page methods return everything the page itself needs. The model gets a lean view:
// no descriptions, no repeated fields, and listings as one line each. Every tool result
// stays in the conversation and is sent again with each later model call of the turn.

const LISTINGS_PER_SITE = 10;

function span(startsAt, endsAt, withDate) {
  const [date, start] = String(startsAt || "").split("T");
  const end = String(endsAt || "").slice(11);
  const nextDay = endsAt && String(endsAt).slice(0, 10) !== date ? " (+1 day)" : "";
  return `${withDate ? `${date} ` : ""}${start}${end ? `-${end}${nextDay}` : ""}`;
}

function line(l, withDate) {
  const where = l.from ? `${l.from}>${l.to}` : l.venue ? `${l.venue.area}${l.km !== undefined && l.km !== null ? ` ${l.km}km` : ""}` : "-";
  const when = l.nights ? `in ${l.starts_at.slice(0, 10)} ${l.nights}n out ${l.ends_at.slice(0, 10)}` : span(l.starts_at, l.ends_at, withDate);
  const parts = [l.id, l.title, where, when, `₹${l.price}`, `${l.available} left`];
  if (l.status && l.status !== "scheduled") parts.push(`${l.status}${l.notice ? `: ${l.notice}` : ""}`);
  return parts.join(" | ");
}

function planView(r) {
  if (!r || !r.items) return r;
  const items = r.items.map((i) => {
    const v = { item_id: i.item_id, site: i.site, title: i.title, when: i.nights ? `check-in ${i.starts_at}, ${i.nights} nights, out ${i.ends_at}` : span(i.starts_at, i.ends_at, true), qty: i.qty };
    if (i.from) v.where = `${i.from} to ${i.to}`;
    else if (i.venue) v.where = i.venue.name;
    if (i.leg) v.getting_there = `${i.leg.text} from ${i.leg.from}, ${i.leg.gap_min} min gap${i.leg.tight ? ": NOT ENOUGH TIME" : ""}`;
    if (i.price) {
      v.price = i.price.total;
      if (i.price.savings) v.offers = i.price.applied.map((a) => `${a.id} -₹${a.amount}`).join(", ");
    }
    if (i.held) v.hold_seconds_left = i.hold_seconds_left;
    v.pay = payView(i);
    if (i.problem) v.problem = i.problem;
    return v;
  });
  const out = { ok: r.ok, items, total: r.total, savings: r.savings, all_held: r.all_held };
  if (r.near) out.visitor_area = r.near;
  if (r.unpaid?.length) out.visitor_must_press_pay = r.unpaid;
  if (r.reason) out.reason = r.reason;
  if (r.errors?.length) out.errors = r.errors;
  return out;
}

function payView(i) {
  const p = i.payment || {};
  if (p.mode !== "prepay") return `later: ${p.note || "at the venue"}`;
  if (p.status === "authorized") return "prepaid: approved";
  return i.held ? "prepaid: not yet, visitor presses Pay" : "prepaid after hold";
}

function searchView(r) {
  if (!r?.ok) return r;
  const dates = new Set(r.results.map((x) => x.listing.starts_at.slice(0, 10)));
  const withDate = dates.size > 1;
  const bySite = new Map();
  for (const x of r.results) {
    if (!bySite.has(x.origin)) bySite.set(x.origin, { site: x.site, origin: x.origin, listings: [] });
    const s = bySite.get(x.origin);
    if (s.listings.length < LISTINGS_PER_SITE) s.listings.push(line(x.listing, withDate));
  }
  // Say when a site had more than fits, so the model narrows instead of guessing.
  for (const s of bySite.values()) {
    const more = (r.found?.[s.origin] ?? 0) - s.listings.length;
    if (more > 0) s.more = `${more} more not shown: search again with q (a destination or title) or a time range`;
  }
  const out = { ok: true, format: "id | title | area km-from-near, or from>to | time | price before offers | left", sites: [...bySite.values()] };
  if (!withDate && dates.size) out.date = [...dates][0];
  if (r.errors?.length) out.errors = r.errors;
  return out;
}

function bookingLine(b) {
  return [b.code, b.site, b.title, `x${b.qty}`, span(b.starts_at, b.ends_at, true), b.status, `₹${b.total}`, b.payment ? `${b.payment.status}${b.payment.status === "pay_later" ? "" : ` ₹${b.payment.amount}`}` : null, `plan ${b.plan_id}`].filter(Boolean).join(" | ");
}

function stateView(s) {
  return {
    today: s.today,
    plan: planView({ ...s.plan, ok: undefined }),
    discounts: s.saved_discounts,
    sites: s.known_sites.map((k) => ({ name: k.name, link: k.page_url, categories: k.categories.join(","), allowed: k.allowed })),
    bookings: s.bookings.map(bookingLine),
    alerts: s.alerts.map((a) => ({ site: a.site, title: a.title, now: a.now.notice || a.now.status, affects: a.affected.map((x) => `${x.title} (${x.site})`) })),
  };
}

function sitesView(r) {
  return {
    sites: r.sites.map((s) => ({
      name: s.name, origin: s.origin, categories: (s.categories || []).join(","), policies: s.policies,
      offers: (s.offers || []).map((o) => `${o.id}: ${o.title}${o.stackable ? "" : " (not combinable)"}`),
      ...(["listed", "not-listed", "mismatch"].includes(s.nanda) ? { nanda_index: s.nanda } : {}),
      ...(s.error ? { error: s.error } : {}),
    })),
  };
}

function bookingsView(r) {
  return { ok: r.ok, bookings: r.bookings.map(bookingLine), changes: r.changes };
}

class SiteActions {
  static registerActions(actions) {
    actions.register({
      name: "get_plan",
      description: "Today's date, the plan with prices and holds, saved discounts, sites with links, bookings and alerts.",
      effect: "read",
      inputSchema: NONE,
      execute: () => stateView(App.page.getState()),
    });
    actions.register({
      name: "find_sites",
      description: "Ticket sites PlanLock can book, with their offers and policies.",
      effect: "read",
      inputSchema: { type: "object", additionalProperties: false, properties: { category: CATEGORY } },
      execute: async (args) => sitesView(await App.page.findSites(args)),
    });
    actions.register({
      name: "add_site",
      description: "Add a ticket site by the web address the visitor gives.",
      effect: "write",
      inputSchema: { type: "object", additionalProperties: false, required: ["url"], properties: { url: { type: "string", maxLength: 200 } } },
      execute: (args) => App.page.addSite(args),
    });
    actions.register({
      name: "search_listings",
      description: "Search all sites for one category. Prices are before offers. India time.",
      effect: "read",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["category"],
        properties: {
          category: CATEGORY,
          date: { type: "string", format: "date" },
          q: { type: "string", maxLength: 60, description: "Words: a title or destination" },
          from_time: { type: "string", minLength: 5, maxLength: 5, description: "HH:MM" },
          to_time: { type: "string", minLength: 5, maxLength: 5, description: "HH:MM" },
          near: { type: "string", maxLength: 60, description: "Area, or a plan item_id: nearest first" },
          origin: { type: "string", maxLength: 40, description: "Train/flight: city from" },
          destination: { type: "string", maxLength: 40, description: "Train/flight: city to. Hotel: city" },
          nights: { type: "integer", minimum: 1, maximum: 14, description: "Hotel: nights; date is check-in" },
        },
      },
      execute: async (args) => searchView(await App.page.searchListings(args)),
    });
    actions.register({
      name: "add_to_plan",
      description: "Add a listing to the plan and re-price it. Releases holds.",
      effect: "write",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["origin", "listing_id", "qty"],
        properties: {
          origin: { type: "string", maxLength: 100, description: "Site origin from the search" },
          listing_id: { type: "string", maxLength: 80 },
          qty: { type: "integer", minimum: 1, maximum: 10 },
        },
      },
      execute: async (args) => planView(await App.page.addToPlan(args)),
    });
    actions.register({
      name: "drop_from_plan",
      description: "Remove a plan item and re-price.",
      effect: "write",
      inputSchema: { type: "object", additionalProperties: false, required: ["item_id"], properties: { item_id: { type: "string", maxLength: 40 } } },
      execute: async (args) => planView(await App.page.removeFromPlan(args)),
    });
    actions.register({
      name: "set_discounts",
      description: "Save the visitor's bank cards and concessions, then re-price. Never ask for card numbers.",
      effect: "write",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          banks: { type: "array", items: { type: "string", enum: ["Kaveri Bank", "Northstar Card"] }, maxItems: 2 },
          concessions: { type: "array", items: { type: "string", enum: ["student", "senior"] }, maxItems: 2 },
        },
      },
      execute: async (args) => planView(await App.page.setDiscounts(args)),
    });
    actions.register({
      name: "hold_plan",
      description: "Hold every item for 10 minutes, all or nothing. Free. Returns the binding held total.",
      effect: "write",
      inputSchema: NONE,
      execute: async () => planView(await App.page.holdPlan()),
    });
    actions.register({
      name: "release_plan",
      description: "Release every hold.",
      effect: "write",
      inputSchema: NONE,
      execute: async () => planView(await App.page.releasePlan()),
    });
    actions.register({
      name: "confirm_plan",
      description: "Book every held item, all or nothing. Prepaid items must be paid first. Pass the exact held total and the visitor's booking name. The browser asks the visitor to confirm.",
      effect: "irreversible",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["name", "expected_total"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 80 },
          expected_total: { type: "integer", minimum: 0, description: "Held total, rupees" },
        },
      },
      execute: (args) => App.page.confirmPlan(args),
    });
    actions.register({
      name: "check_bookings",
      description: "Live status of bookings: delays, cancellations and what they affect.",
      effect: "read",
      inputSchema: NONE,
      execute: async () => bookingsView(await App.page.checkBookings()),
    });
  }
}

export const registerActions = SiteActions.registerActions;
