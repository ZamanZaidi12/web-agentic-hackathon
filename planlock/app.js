// PlanLock: one plan across many ticket sites, booked all or nothing at the best price.
//
// Discovery:  known-sites.json (layer 1) + any site the visitor adds by URL, checked
//             through its /.well-known/ticketing.json capability file (RFC 8615).
// Consent:    nothing is sent to a ticket site until the visitor allows that site.
// Best Price: each site prices with its own offers (shared/pricing.mjs on its server);
//             PlanLock sends each site only the discounts its offers use, plus the
//             categories of the rest of the plan for bundle offers.
// PlanLock:   hold every item; if any hold fails, release the rest. Confirm all; if a
//             later confirm fails, cancel the earlier ones in their free-cancel window.
// Trust:      each site is looked up in the NANDA Index agent registry (public, no data
//             about the visitor): "listed" only when the listing's URL is on that
//             site's own origin. Local http sites can't be listed and aren't looked up.
// Guardian:   while the page is open, check booked items' status and flag delays.
// Payment:    demo payment, no real money. Prepay sites (movies, concerts, trains, flights) take payment
//             on their own checkout page, which the visitor opens with Pay: it reserves
//             the amount, confirming charges it, releasing voids it. Pay-later sites
//             (dining, rides) are paid at the venue. PlanLock never sees a card.
//
// The page's own buttons and the assistant's website_* actions call the same methods.

import { relevantEntitlements } from "./shared/pricing.mjs";
import { AREAS, MAP_BOUNDS, findArea, travel, distanceKm } from "./shared/geo.mjs";

const NANDA_API = "https://api.nandaindex.org";
const NANDA_TEXT = {
  listed: "✓ Listed in the NANDA Index",
  "not-listed": "Not in the NANDA Index",
  mismatch: "⚠ Its NANDA listing points at another address",
};
const KEYS = { nanda: "planlock.nanda", sites: "planlock.sites", discounts: "planlock.discounts", plan: "planlock.plan", bookings: "planlock.bookings", allowed: "planlock.allowed", near: "planlock.near" };
const CATEGORIES = ["movie", "concert", "sport", "dining", "ride", "train", "flight", "hotel"];
const TRIPS = ["train", "flight"];
const MIN_SECONDS_TO_CONFIRM = 20;

function load(key, fallback, store = localStorage) {
  try { return JSON.parse(store.getItem(key)) ?? fallback; } catch { return fallback; }
}
function save(key, value, store = localStorage) {
  store.setItem(key, JSON.stringify(value));
}

export function rupees(n) {
  return `₹${Number(n).toLocaleString("en-IN")}`;
}

export function when(local) {
  if (!local) return "";
  const [date, time] = local.split("T");
  const d = new Date(`${date}T00:00:00Z`);
  return `${d.toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" })}, ${time}`;
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined) node.append(c instanceof Node ? c : String(c));
  return node;
}

const ICON = { movie: "🎬", concert: "🎤", sport: "🏏", dining: "🍽️", ride: "🚕", train: "🚆", flight: "✈️", hotel: "🏨" };

/** A place the map can draw: one with km coordinates in this city. */
const onMap = (v) => v && v.x !== undefined && v.y !== undefined;

/**
 * When a listing runs: start, end, "next day", or a hotel stay's nights and check-out.
 */
function span(l) {
  if (l.nights) return `check-in ${when(l.starts_at)} · ${l.nights} night${l.nights === 1 ? "" : "s"}, out ${when(l.ends_at)}`;
  return `${when(l.starts_at)}${l.ends_at ? `–${l.ends_at.slice(11)}` : ""}${l.ends_at && l.ends_at.slice(0, 10) !== l.starts_at.slice(0, 10) ? " next day" : ""}`;
}

function icon(category, small) {
  return el("span", { class: `ico ${small ? "sm " : ""}${category || ""}`, "aria-hidden": "true" }, ICON[category] || "🎟️");
}

/**
 * A short message in the corner instead of a blocking alert.
 */
function toast(text, kind = "") {
  const box = document.querySelector("#toasts");
  if (!box) return;
  const node = el("div", { class: `toast ${kind}`, role: kind === "bad" ? "alert" : "status" }, text);
  box.append(node);
  setTimeout(() => node.remove(), kind === "bad" ? 9000 : 5000);
}

function clock(s) {
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function secondsLeft(expiresAt) {
  return Math.max(0, Math.round((Date.parse(expiresAt) - Date.now()) / 1000));
}

function istToday() {
  return new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
}

class PlanPage {
  constructor() {
    this.sites = [];            // { origin, name, categories, capability, source }
    this.offers = new Map();    // origin -> offers
    this.allowed = new Set(load(KEYS.allowed, [], sessionStorage));
    this.discounts = load(KEYS.discounts, { banks: [], concessions: [] });
    this.plan = load(KEYS.plan, []);
    this.bookings = load(KEYS.bookings, []);
    this.results = [];
    this.alerts = [];
    this.version = 0;
    this.near = load(KEYS.near, null);  // { label, x, y }: where distances are measured from
    this.venueFilter = null;            // "origin|venue key": results narrowed to one pin
  }

  async init() {
    const known = await (await fetch(new URL("./known-sites.json", import.meta.url), { cache: "no-store" })).json();
    const added = load(KEYS.sites, []);
    this.sites = [...known.sites.map((s) => ({ ...s, source: "known" })), ...added.filter((a) => !known.sites.some((k) => k.origin === a.origin))];
    this.nanda = new Map(Object.entries(load(KEYS.nanda, {}, sessionStorage)));
    this.renderAll();
    this.checkNanda(this.sites).then(() => this.renderSites());
    setInterval(() => this.tick(), 1000);
    setInterval(() => { this.checkBookings({ quiet: true }); this.refreshPlan(); }, 20000);
    if (this.bookings.length) this.checkBookings({ quiet: true });
    if (this.plan.length) this.refreshPlan();
    // A site's checkout page says when the visitor approved a payment. The message is
    // only a hint: PlanLock reads the hold from the site itself.
    window.addEventListener("message", (e) => {
      if (e.data?.type !== "open-ticketing.payment") return;
      const item = this.plan.find((i) => i.origin === e.origin && i.hold?.hold_id === e.data.hold_id);
      if (item) this.refreshPayment(item);
    });
  }

  /**
   * How a site takes payment: "prepay" or "pay_later", from its capability file.
   */
  paymentOf(origin) {
    return this.sites.find((s) => s.origin === origin)?.capability?.payment || { mode: "pay_later", note: "Pay at the venue." };
  }

  /**
   * Open a prepay site's own checkout page for one held item. Only the visitor's click
   * can open it, so an assistant cannot pay.
   */
  payFor(item_id) {
    const item = this.plan.find((i) => i.item_id === item_id);
    if (!item?.hold?.payment?.checkout) return { ok: false, reason: "Nothing to pay for this item." };
    const win = window.open(new URL(item.hold.payment.checkout, `${item.origin}/`).href, "planlock-pay", "popup,width=480,height=640");
    if (!win) return { ok: false, reason: "The browser blocked the checkout window. Allow pop-ups for this page." };
    const timer = setInterval(() => { if (win.closed) { clearInterval(timer); this.refreshPayment(item); } }, 1000);
    return { ok: true };
  }

  /**
   * Re-read a held item's payment status from its site.
   */
  async refreshPayment(item) {
    if (!item.hold) return;
    try {
      const h = await this.siteFetch(item.origin, `api/holds/${encodeURIComponent(item.hold.hold_id)}`);
      if (h.ok && item.hold) item.hold.payment = h.payment;
    } catch { /* try again on Book */ }
    this.persist();
    this.announceReady();
  }

  /**
   * Once the last prepaid item is paid and everything is held, tell the page once per set
   * of holds, so the assistant's chat can ask the visitor to book. site.js listens.
   */
  announceReady() {
    const s = this.summary();
    if (!s.all_held || s.unpaid.length || !this.plan.some((i) => i.hold?.payment?.mode === "prepay")) return;
    const key = this.plan.map((i) => i.hold.hold_id).join(",");
    if (this.readyKey === key) return;
    this.readyKey = key;
    window.dispatchEvent(new CustomEvent("planlock:ready", { detail: s }));
  }

  /**
   * Seconds until the first hold in the plan expires, or 0 when something is not held.
   */
  holdSecondsLeft() {
    if (!this.plan.length || this.plan.some((i) => !i.hold)) return 0;
    return Math.min(...this.plan.map((i) => secondsLeft(i.hold.expires_at)));
  }

  /**
   * Book the plan from the page: check, show the visitor the review dialog, then book.
   * The plan form and the chat's ready card both use it.
   *
   * :return: The confirmPlan result, { declined: true }, or a failed check.
   */
  async bookFromPage(name) {
    const total = this.summary().total;
    const check = this.checkConfirm({ name, expected_total: total });
    if (!check.ok) { toast(check.reason, "bad"); return check; }
    localStorage.setItem("planlock.name", check.name);
    if (!(await PlanPage.reviewPlan(this.reviewDetails(check)))) return { ok: false, declined: true };
    const r = await this.confirmPlan({ name: check.name, expected_total: total });
    toast(r.ok ? `🎉 All booked: ${r.bookings.map((b) => `${b.site} ${b.code}`).join(", ")}. Guardian is watching them.` : `${r.reason}${r.undone?.length ? `\n${r.undone.join("\n")}` : ""}`, r.ok ? "good" : "bad");
    return r;
  }

  /**
   * Remove bookings from this page's list, for example ones a restarted demo site forgot.
   *
   * :param codes: The booking codes to remove.
   */
  forgetBookings(codes) {
    const drop = new Set(codes);
    this.bookings = this.bookings.filter((b) => !drop.has(b.code));
    this.alerts = this.alerts.filter((a) => !drop.has(a.code));
    this.persist();
  }

  /**
   * Re-read every plan item from its own site, so the plan always shows the site's live
   * time and status, never a copy from when the item was added. Only sites the visitor
   * has allowed this session are asked.
   *
   * :return: The items whose time or status changed.
   */
  async refreshPlan() {
    const changed = [];
    await Promise.all(this.plan.filter((i) => this.allowed.has(i.origin)).map(async (item) => {
      try {
        const r = await this.siteFetch(item.origin, `api/listings/${encodeURIComponent(item.listing.id)}`);
        if (!r.ok) { item.problem = `${item.site} no longer lists this. Remove it from the plan.`; return; }
        const live = PlanPage.compact(r.listing);
        if (live.starts_at !== item.listing.starts_at || live.status !== item.listing.status) {
          changed.push({ item_id: item.item_id, title: live.title, was: item.listing.starts_at, now: live.starts_at, status: live.status, notice: live.notice });
          item.problem = live.status === "cancelled"
            ? `${item.site} cancelled this: ${live.notice || "no reason given"}. Remove it from the plan.`
            : `Time changed by ${item.site}: was ${when(item.listing.starts_at)}, now ${when(live.starts_at)}${live.notice ? ` (${live.notice.replace(/\.$/, "")})` : ""}.`;
        }
        item.listing = live;
        // The hold's payment can change on the site's checkout page, even after a reload here.
        if (item.hold) {
          const h = await this.siteFetch(item.origin, `api/holds/${encodeURIComponent(item.hold.hold_id)}`);
          if (!h.ok) { item.hold = null; changed.push({ item_id: item.item_id, hold: "gone" }); }
          else if (h.payment?.status !== item.hold.payment?.status) { item.hold.payment = h.payment; changed.push({ item_id: item.item_id, payment: h.payment.status }); }
        }
      } catch { /* site unreachable: try again next time */ }
    }));
    if (changed.length) { this.persist(); this.announceReady(); }
    return changed;
  }

  // ----- consent and discovery -----

  /**
   * Ask the visitor once per session before PlanLock contacts a ticket site.
   *
   * :param origins: The sites about to be contacted.
   * :param purpose: What will be sent, in plain words.
   * :return: The origins the visitor allowed.
   */
  async ensureAllowed(origins, purpose) {
    const needed = [...new Set(origins)].filter((o) => !this.allowed.has(o));
    if (needed.length) {
      await this.checkNanda(needed.map((o) => this.sites.find((s) => s.origin === o) || { origin: o }));
      const ok = await PlanPage.askConsent(needed.map((o) => this.siteName(o)), needed, purpose, needed.map((o) => this.nandaBadge(o)));
      if (ok) {
        for (const o of needed) this.allowed.add(o);
        save(KEYS.allowed, [...this.allowed], sessionStorage);
        this.renderSites();
      }
    }
    return origins.filter((o) => this.allowed.has(o));
  }

  static askConsent(names, origins, purpose, badges = []) {
    return new Promise((resolve) => {
      const dialog = el("dialog", { class: "consent", "aria-labelledby": "consent-title" },
        el("h2", { id: "consent-title", tabindex: "-1" }, `Let PlanLock contact ${names.length === 1 ? "this site" : `these ${names.length} sites`}?`),
        el("ul", {}, ...names.map((n, i) => el("li", {}, el("strong", {}, n), ` (${new URL(origins[i]).host})`, badges[i] ? " " : null, badges[i] || null))),
        el("p", {}, purpose),
        el("p", { class: "small" }, "PlanLock never sends your card numbers. It sends each site only the discounts that site's offers use. You can review everything before anything is booked."),
        el("button", { value: "allow", onclick: () => dialog.close("allow") }, "Allow for this visit"),
        el("button", { class: "secondary", onclick: () => dialog.close("decline") }, "Don't contact"),
      );
      dialog.addEventListener("close", () => { dialog.remove(); resolve(dialog.returnValue === "allow"); });
      document.body.append(dialog);
      dialog.showModal();
      dialog.querySelector("h2").focus();
    });
  }

  /**
   * Look sites up in the NANDA Index: by their org id when PlanLock knows it, else by
   * searching for the site's host. A site counts as listed only when its live listing's
   * URL is on the site's own origin, so a listing can't vouch for another address. Results last for the visit.
   *
   * :return: Nothing; this.nanda maps origin to listed, not-listed, mismatch, local or
   *   unknown (the index could not be reached).
   */
  async checkNanda(sites) {
    await Promise.all(sites.filter((s) => !this.nanda.has(s.origin)).map(async (s) => {
      this.nanda.set(s.origin, await PlanPage.nandaLookup(s));
    }));
    save(KEYS.nanda, Object.fromEntries(this.nanda), sessionStorage);
  }

  static async nandaLookup(site) {
    const url = new URL(site.origin);
    if (url.protocol !== "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return "local";
    // A listing vouches for the site when its URL (card or catalog) is on the site's origin.
    const ours = (u) => { try { return new URL(u).origin === site.origin; } catch { return false; } };
    const get = async (path) => {
      const r = await fetch(`${NANDA_API}${path}`, { credentials: "omit", signal: AbortSignal.timeout(5000) });
      return { status: r.status, data: r.ok ? await r.json() : null };
    };
    try {
      if (site.nanda) {
        const r = await get(`/api/v1/index/${encodeURIComponent(site.nanda)}`);
        if (r.status === 404) return "not-listed";
        if (r.status !== 200) return "unknown";
        return ours(r.data.url) ? "listed" : "mismatch";
      }
      // The index's search matches a domain, not its subdomains, so try both.
      for (const q of new Set([url.hostname, url.hostname.split(".").slice(-2).join(".")])) {
        const r = await get(`/api/v1/search?q=${encodeURIComponent(q)}`);
        if (r.status !== 200) return "unknown";
        if ((r.data.results || []).some((e) => e.status === "active" && ours(e.registry_url))) return "listed";
      }
      return "not-listed";
    } catch {
      return "unknown";
    }
  }

  nandaBadge(origin) {
    const status = this.nanda.get(origin);
    return NANDA_TEXT[status] ? el("span", { class: `nanda nanda-${status}`, title: "NANDA Index: the public registry where agents find and verify one another" }, NANDA_TEXT[status]) : null;
  }

  siteName(origin) {
    return this.sites.find((s) => s.origin === origin)?.name || new URL(origin).host;
  }

  async siteFetch(origin, path, body) {
    const url = new URL(path, `${origin}/`);
    const response = await fetch(url, body === undefined
      ? { cache: "no-store", credentials: "omit" }
      : { method: "POST", credentials: "omit", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(`${this.siteName(origin)} answered HTTP ${response.status}`);
    return response.json();
  }

  /**
   * Read a site's capability file and offers. Called only for allowed sites.
   */
  async loadCapability(site) {
    if (site.capability && this.offers.has(site.origin)) return site;
    site.capability = await this.siteFetch(site.origin, ".well-known/ticketing.json");
    if (site.capability.spec !== "open-ticketing/0.1") throw new Error(`${site.origin} does not follow open-ticketing/0.1`);
    site.name = site.capability.name;
    site.categories = site.capability.categories;
    this.offers.set(site.origin, (await this.siteFetch(site.origin, "api/offers")).offers || []);
    return site;
  }

  /**
   * List the ticket sites PlanLock can use, optionally for one category.
   *
   * :return: { sites: [{ origin, name, categories, allowed, page_url, offers }] }.
   */
  async findSites({ category } = {}) {
    const matching = this.sites.filter((s) => !category || (s.categories || []).includes(category));
    const allowed = await this.ensureAllowed(matching.map((s) => s.origin), "To find sites, PlanLock reads each site's public capability file and offers. Nothing about you is sent.");
    const out = [];
    for (const s of matching) {
      if (allowed.includes(s.origin)) {
        try { await this.loadCapability(s); } catch (error) { s.error = error.message; }
      }
      out.push({ origin: s.origin, name: s.name, categories: s.categories, allowed: allowed.includes(s.origin), page_url: `${s.origin}/`, about: s.capability?.about, policies: s.capability?.policies, offers: this.offers.get(s.origin) || [], nanda: this.nanda.get(s.origin), error: s.error });
    }
    this.renderSites();
    return { sites: out };
  }

  /**
   * Add a ticket site by URL (protocol discovery through /.well-known/ticketing.json).
   */
  async addSite({ url }) {
    let origin;
    try { origin = new URL(url).origin; } catch { return { ok: false, reason: "That is not a web address." }; }
    if (this.sites.some((s) => s.origin === origin)) return { ok: true, already: true };
    const allowed = await this.ensureAllowed([origin], "PlanLock will read this site's public ticketing capability file. Nothing about you is sent.");
    if (!allowed.length) return { ok: false, reason: "The visitor did not allow contacting that site." };
    const site = { origin, name: new URL(origin).host, categories: [], source: "added" };
    try {
      await this.loadCapability(site);
    } catch (error) {
      return { ok: false, reason: `No open ticketing support found at ${origin}/.well-known/ticketing.json (${error.message}).` };
    }
    this.sites.push(site);
    save(KEYS.sites, this.sites.filter((s) => s.source === "added").map(({ origin: o, name, categories, source }) => ({ origin: o, name, categories, source })));
    this.renderSites();
    return { ok: true, site: { origin, name: site.name, categories: site.categories } };
  }

  // ----- search and plan -----

  /**
   * Search every allowed site that offers a category.
   *
   * :return: { ok, results: [{ site, origin, listing }] }.
   */
  async searchListings({ category, date, q, from_time, to_time, site, near, origin, destination, nights } = {}) {
    if (TRIPS.includes(category) && (!origin || !destination)) {
      return { ok: false, reason: `Ask the visitor where they are leaving from and where they are going, then search ${category}s with origin and destination.` };
    }
    if (category === "hotel" && !destination) return { ok: false, reason: "Ask the visitor which city they are staying in, the check-in day and how many nights, then search with destination and nights." };
    if (near !== undefined) {
      const point = this.resolveNear(near);
      if (near && !point) return { ok: false, reason: `Unknown place "${near}". Use an area such as ${AREAS.slice(0, 4).map((a) => a.name).join(", ")}, or a plan item_id.` };
      this.setNear(point, { search: false });
    }
    this.lastSearch = { category, date, q, from_time, to_time, site, origin, destination, nights };
    this.venueFilter = null;
    const targets = this.sites.filter((s) => (!category || (s.categories || []).includes(category)) && (!site || s.origin === site || s.name === site));
    if (!targets.length) return { ok: false, reason: "No known ticket site offers that. Add a site by its address, or try another category." };
    const allowed = await this.ensureAllowed(targets.map((s) => s.origin), `To search, PlanLock sends ${targets.length === 1 ? "this site" : "these sites"} the category${date ? ", date" : ""}${q ? " and search words" : ""} ${origin || destination ? ", the cities" : ""}${nights ? ", the nights" : ""} you asked for${this.near ? ", and the area to measure distance from" : ""}.`);
    const params = new URLSearchParams(Object.entries({ category, date, q, from_time, to_time, origin, destination, nights, near: this.near ? `${this.near.x},${this.near.y}` : "" }).filter(([, v]) => v));
    const results = [];
    const errors = [];
    const found = {};
    await Promise.all(targets.filter((s) => allowed.includes(s.origin)).map(async (s) => {
      try {
        await this.loadCapability(s);
        const { listings } = await this.siteFetch(s.origin, `api/listings?${params}`);
        found[s.origin] = listings.length;
        for (const l of listings.slice(0, 15)) results.push({ site: s.name, origin: s.origin, listing: PlanPage.compact(l) });
      } catch (error) {
        errors.push(`${s.name}: ${error.message}`);
      }
    }));
    results.sort((a, b) => (this.near ? (a.listing.km ?? 99) - (b.listing.km ?? 99) : 0) || a.listing.starts_at.localeCompare(b.listing.starts_at));
    this.results = results;
    this.searched = true;
    this.renderResults();
    this.renderMap();
    if (!allowed.length) return { ok: false, reason: "The visitor did not allow contacting those sites." };
    return { ok: true, results, errors, found };
  }

  static compact(l) {
    const venue = l.venue ? { key: l.venue.key, name: l.venue.name, area: l.venue.area, x: l.venue.x, y: l.venue.y } : undefined;
    return { id: l.id, title: l.title, category: l.category, description: l.description, venue, km: l.km, from: l.from, to: l.to, nights: l.nights, price_per_night: l.price_per_night, starts_at: l.starts_at, ends_at: l.ends_at, price: l.price, available: l.available, status: l.status, notice: l.notice };
  }

  // ----- places -----

  /**
   * Turn an area name, a plan item_id or a plan item's title into a point.
   *
   * :return: { label, x, y }, or null.
   */
  resolveNear(text) {
    if (!text) return null;
    if (typeof text === "object") return text;
    const t = String(text).toLowerCase();
    const item = this.plan.find((i) => onMap(i.listing.venue) && (i.item_id === text || i.listing.title.toLowerCase().includes(t) || i.listing.venue.name.toLowerCase().includes(t)));
    if (item) return { label: item.listing.venue.name, x: item.listing.venue.x, y: item.listing.venue.y, plan: true };
    const area = findArea(text);
    return area ? { label: area.name, x: area.x, y: area.y } : null;
  }

  /**
   * Set where distances are measured from, and search again so results re-sort.
   */
  setNear(point, { search = true } = {}) {
    this.near = point ? { label: point.label, x: point.x, y: point.y, plan: !!point.plan } : null;
    save(KEYS.near, this.near);
    const select = document.querySelector("#near");
    if (select) this.fillNearSelect(select);
    if (search && this.lastSearch) this.searchListings(this.lastSearch);
    else { this.renderResults(); this.renderMap(); }
  }

  /**
   * Add a listing to the plan and re-price the whole plan.
   */
  async addToPlan({ origin, listing_id, qty }) {
    const site = this.sites.find((s) => s.origin === origin || s.name === origin);
    if (!site) return { ok: false, reason: "Unknown site. Use an origin from website_search_listings." };
    if (!this.allowed.has(site.origin)) {
      const ok = await this.ensureAllowed([site.origin], "PlanLock will ask this site for a price.");
      if (!ok.length) return { ok: false, reason: "The visitor did not allow contacting that site." };
    }
    await this.releaseHolds();
    const { listing, ok, reason } = await this.siteFetch(site.origin, `api/listings/${encodeURIComponent(listing_id)}`);
    if (!ok) return { ok: false, reason };
    this.plan.push({ item_id: `i${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, origin: site.origin, site: site.name, listing: PlanPage.compact(listing), qty, quote: null, hold: null });
    return this.repricePlan();
  }

  async removeFromPlan({ item_id }) {
    const before = this.plan.length;
    await this.releaseHolds();
    this.plan = this.plan.filter((i) => i.item_id !== item_id);
    if (this.plan.length === before) return { ok: false, reason: "No plan item with that id." };
    return this.repricePlan();
  }

  /**
   * Ask each site for its best price, sharing only the discounts its offers use and the
   * categories of the other plan items, for bundle offers.
   */
  async repricePlan() {
    const errors = [];
    await Promise.all(this.plan.map(async (item) => {
      const others = [...new Set(this.plan.filter((o) => o !== item).map((o) => o.listing.category))];
      const site = this.sites.find((s) => s.origin === item.origin);
      try {
        await this.loadCapability(site);
        const shared = relevantEntitlements(this.offers.get(site.origin) || [], this.discounts);
        const q = new URLSearchParams({ listing_id: item.listing.id, qty: item.qty, banks: (shared.banks || []).join(","), concessions: (shared.concessions || []).join(","), bundle_categories: others.join(",") });
        const r = await this.siteFetch(item.origin, `api/quote?${q}`);
        if (r.ok) {
          item.quote = r.price;
          item.listing = PlanPage.compact(r.listing);
          item.shared = shared;
          item.problem = null;
        } else {
          item.problem = r.reason;
        }
      } catch (error) {
        item.problem = error.message;
        errors.push(error.message);
      }
    }));
    this.persist();
    return { ok: true, ...this.summary(), errors };
  }

  summary() {
    const base = this.plan.reduce((t, i) => t + (i.quote?.base ?? i.listing.price * i.qty), 0);
    const total = this.plan.reduce((t, i) => t + (i.hold?.price.total ?? i.quote?.total ?? i.listing.price * i.qty), 0);
    const out = {
      items: this.plan.map((i) => ({
        item_id: i.item_id,
        site: i.site,
        origin: i.origin,
        title: i.listing.title,
        category: i.listing.category,
        starts_at: i.listing.starts_at,
        ends_at: i.listing.ends_at,
        qty: i.qty,
        price: i.hold?.price || i.quote,
        held: !!i.hold,
        hold_seconds_left: i.hold ? secondsLeft(i.hold.expires_at) : null,
        problem: i.problem || null,
        payment: i.hold?.payment || this.paymentOf(i.origin),
        venue: i.listing.venue,
        from: i.listing.from,
        to: i.listing.to,
        nights: i.listing.nights,
      })).sort((a, b) => a.starts_at.localeCompare(b.starts_at)),
      base,
      total,
      savings: base - total,
      pay_now: this.plan.filter((i) => this.paymentOf(i.origin).mode === "prepay").reduce((t, i) => t + (i.hold?.price.total ?? i.quote?.total ?? i.listing.price * i.qty), 0),
      all_held: this.plan.length > 0 && this.plan.every((i) => i.hold && secondsLeft(i.hold.expires_at) > 0),
      unpaid: this.plan.filter((i) => i.hold?.payment?.status === "required").map((i) => i.listing.title),
      near: this.near?.label,
    };
    PlanPage.addLegs(out.items);
    return out;
  }

  /**
   * For each item with a venue, how to get there from the previous one, and whether the
   * gap between them is long enough.
   */
  static addLegs(items) {
    let prev = null;
    for (const i of items) {
      if (!onMap(i.venue)) continue;
      if (prev) {
        const t = travel(prev.venue, i.venue);
        const gap = prev.ends_at ? Math.round((Date.parse(`${i.starts_at}:00Z`) - Date.parse(`${prev.ends_at}:00Z`)) / 60000) : null;
        i.leg = { from: prev.venue.name, ...t, gap_min: gap, tight: gap !== null && t.minutes > gap };
      }
      prev = i;
    }
  }

  /**
   * Hold every item in the plan, or nothing: if one hold fails, release the others.
   */
  async holdPlan() {
    if (!this.plan.length) return { ok: false, reason: "The plan is empty." };
    const origins = this.plan.map((i) => i.origin);
    const allowed = await this.ensureAllowed(origins, "PlanLock will hold the items in your plan for 10 minutes at each site.");
    if (allowed.length < new Set(origins).size) return { ok: false, reason: "The visitor did not allow contacting every site in the plan." };
    await this.releaseHolds();
    const outcomes = await Promise.all(this.plan.map(async (item) => {
      const others = [...new Set(this.plan.filter((o) => o !== item).map((o) => o.listing.category))];
      const shared = relevantEntitlements(this.offers.get(item.origin) || [], this.discounts);
      try {
        const r = await this.siteFetch(item.origin, "api/hold", { listing_id: item.listing.id, qty: item.qty, entitlements: shared, bundle_categories: others });
        return { item, r };
      } catch (error) {
        return { item, r: { ok: false, reason: error.message } };
      }
    }));
    const failed = outcomes.filter((o) => !o.r.ok);
    for (const o of outcomes) {
      if (!o.r.ok) continue;
      o.item.hold = { hold_id: o.r.hold_id, expires_at: o.r.expires_at, price: o.r.price, payment: o.r.payment };
      // The site's own listing, as held: its time is what will be booked.
      if (o.r.listing) o.item.listing = PlanPage.compact(o.r.listing);
      o.item.problem = null;
    }
    if (failed.length) {
      await this.releaseHolds();
      for (const f of failed) f.item.problem = f.r.reason;
      this.persist();
      return { ok: false, reason: `Nothing is held, because ${failed.map((f) => `${f.item.site} said: ${f.r.reason}`).join("; ")}`, ...this.summary() };
    }
    this.persist();
    return { ok: true, ...this.summary() };
  }

  async releaseHolds() {
    await Promise.all(this.plan.filter((i) => i.hold).map(async (i) => {
      try { await this.siteFetch(i.origin, "api/release", { hold_id: i.hold.hold_id }); } catch { /* it expires anyway */ }
      i.hold = null;
    }));
    this.persist();
  }

  async releasePlan() {
    await this.releaseHolds();
    return { ok: true, ...this.summary() };
  }

  /**
   * Check that the whole plan can be confirmed, without changing anything.
   */
  checkConfirm({ name, expected_total }) {
    if (!this.plan.length) return { ok: false, reason: "The plan is empty." };
    const notHeld = this.plan.filter((i) => !i.hold || secondsLeft(i.hold.expires_at) < MIN_SECONDS_TO_CONFIRM);
    if (notHeld.length) return { ok: false, reason: `Hold the plan first: ${notHeld.map((i) => i.listing.title).join(", ")} ${notHeld.length === 1 ? "is" : "are"} not held or about to expire.` };
    const total = this.plan.reduce((t, i) => t + i.hold.price.total, 0);
    if (Number(expected_total) !== total) return { ok: false, reason: `The held total is ${rupees(total)}. Show the visitor that total first.`, field: "expected_total" };
    if (!String(name || "").trim()) return { ok: false, reason: "Ask the visitor for the name to book under.", field: "name" };
    const unpaid = this.plan.filter((i) => i.hold.payment?.status === "required");
    if (unpaid.length) return { ok: false, payment_required: true, reason: `Paid in advance and not paid yet: ${unpaid.map((i) => `${i.listing.title} (${i.site}, ${rupees(i.hold.price.total)})`).join(", ")}. The visitor presses Pay on each in the plan and approves on that site's checkout page; an assistant cannot pay.` };
    return { ok: true, total, name: String(name).trim(), items: this.plan };
  }

  /**
   * Confirm every held item. If one fails, cancel the ones already confirmed, so the
   * visitor ends with all of the plan or none of it.
   */
  async confirmPlan(args) {
    const check = this.checkConfirm(args);
    if (!check.ok) return check;
    // Phase 1: every site still has the hold, at the time the visitor saw and approved.
    for (const item of this.plan) {
      const h = await this.siteFetch(item.origin, `api/holds/${item.hold.hold_id}`);
      if (!h.ok) return { ok: false, reason: `${item.site} no longer holds ${item.listing.title}: ${h.reason} Nothing was booked. Hold the plan again.` };
      item.hold.payment = h.payment;
      if (h.payment?.status === "required") {
        this.persist();
        return { ok: false, payment_required: true, reason: `${item.site} has no approved payment for ${item.listing.title}. Nothing was booked. The visitor presses Pay on it in the plan.` };
      }
      const live = h.listing ? PlanPage.compact(h.listing) : null;
      if (live && (live.starts_at !== item.listing.starts_at || live.status === "cancelled")) {
        const was = item.listing.starts_at;
        item.listing = live;
        item.problem = live.status === "cancelled"
          ? `${item.site} cancelled this: ${live.notice || "no reason given"}.`
          : `Time changed by ${item.site}: was ${when(was)}, now ${when(live.starts_at)}${live.notice ? ` (${live.notice.replace(/\.$/, "")})` : ""}.`;
        await this.releaseHolds();
        return { ok: false, reason: `${item.site} changed ${item.listing.title} after you reviewed the plan (${item.problem}) Nothing was booked. Show the visitor the new time, then hold the plan again.` };
      }
    }
    // Phase 2: confirm each; compensate on failure. Pay-later sites go first: undoing
    // them costs nothing, so a refusal there means no card was ever charged.
    const order = [...this.plan].sort((a, b) => (a.hold.payment?.mode === "prepay") - (b.hold.payment?.mode === "prepay"));
    const done = [];
    for (const item of order) {
      let r;
      try {
        r = await this.siteFetch(item.origin, "api/confirm", { hold_id: item.hold.hold_id, name: check.name, expected_total: item.hold.price.total });
      } catch (error) {
        r = { ok: false, reason: error.message };
      }
      if (!r.ok) {
        const undone = [];
        for (const d of done) {
          try {
            const c = await this.siteFetch(d.item.origin, "api/cancel", { code: d.booking.code });
            const money = c.booking?.payment?.status === "refunded" ? `${rupees(c.booking.payment.amount)} refunded` : "nothing was charged";
            undone.push(`${d.item.site} ${d.booking.code}: ${c.ok ? `cancelled, ${money}` : `could not cancel (${c.reason})`}`);
          } catch (error) {
            undone.push(`${d.item.site} ${d.booking.code}: could not cancel (${error.message})`);
          }
        }
        await this.releaseHolds();
        return { ok: false, reason: `${item.site} refused: ${r.reason} So nothing stays booked, and approved payments that were not charged are released.`, undone };
      }
      done.push({ item, booking: r.booking });
    }
    const planId = `P${Date.now().toString(36).toUpperCase()}`;
    for (const d of done) {
      this.bookings.unshift({ plan_id: planId, origin: d.item.origin, site: d.item.site, code: d.booking.code, title: d.booking.listing.title, category: d.booking.listing.category, starts_at: d.booking.listing.starts_at, ends_at: d.booking.listing.ends_at, qty: d.booking.qty, total: d.booking.total, status: d.booking.status, payment: PlanPage.payment(d.booking.payment) });
    }
    this.plan = [];
    this.persist();
    return { ok: true, plan_id: planId, total: check.total, bookings: done.map((d) => ({ site: d.item.site, code: d.booking.code, title: d.booking.listing.title, starts_at: d.booking.listing.starts_at, total: d.booking.total, payment: PlanPage.payNote(d.booking.payment) })) };
  }

  /**
   * The payment fields a booking keeps: mode, status, amount, note.
   */
  static payment(p) {
    return p ? { mode: p.mode, status: p.status, amount: p.amount, note: p.note } : null;
  }

  /**
   * One line on a payment, for the page and the assistant.
   */
  static payNote(p) {
    if (!p) return "";
    if (p.status === "paid") return `paid ${rupees(p.amount)}`;
    if (p.status === "refunded") return `refunded ${rupees(p.amount)}`;
    if (p.status === "authorized") return `${rupees(p.amount)} approved, charged on booking`;
    if (p.mode === "prepay") return "paid in advance: press Pay";
    return p.note || "pay at the venue";
  }

  /**
   * Guardian: read the live status of every booking and flag changes.
   */
  async checkBookings({ quiet = false } = {}) {
    if (!quiet && this.bookings.length) {
      await this.ensureAllowed(this.bookings.map((b) => b.origin), "To check your bookings, PlanLock sends each site only its own booking codes.");
    }
    const changes = [];
    await Promise.all(this.bookings.map(async (b) => {
      if (!this.allowed.has(b.origin)) { b.check = "not_allowed"; return; }
      try {
        const r = await this.siteFetch(b.origin, `api/bookings/${b.code}`);
        // Say so rather than stay quiet: a demo site forgets its bookings when its server restarts.
        if (!r.ok) { b.check = "missing"; return; }
        b.check = "ok";
        const nb = r.booking;
        // A cancelled event is refunded by the site; keep the payment line current.
        if (nb.payment) b.payment = PlanPage.payment(nb.payment);
        if (nb.status !== b.status || nb.listing.starts_at !== b.starts_at) {
          changes.push({ code: b.code, site: b.site, title: b.title, was: { status: b.status, starts_at: b.starts_at }, now: { status: nb.status, starts_at: nb.listing.starts_at, notice: nb.listing.notice } });
          b.status = nb.status;
          b.starts_at = nb.listing.starts_at;
          b.ends_at = nb.listing.ends_at;
          b.notice = nb.listing.notice;
        }
      } catch { b.check = "unreachable"; /* try again next time */ }
    }));
    this.lastCheck = new Date().toLocaleTimeString("en-IN");
    if (changes.length) {
      for (const c of changes) {
        const affected = this.affectedBy(c);
        this.alerts.unshift({ at: new Date().toLocaleTimeString("en-IN"), ...c, affected });
      }
      this.persist();
      PlanPage.notify(changes);
    }
    this.renderBookings();
    return { ok: true, bookings: this.bookings, changes };
  }

  /**
   * Which other bookings in the same plan a change affects: anything that starts after
   * the changed item's original end, such as the ride home after a film.
   */
  affectedBy(change) {
    const b = this.bookings.find((x) => x.code === change.code);
    if (!b) return [];
    return this.bookings
      .filter((x) => x.plan_id === b.plan_id && x.code !== b.code && x.starts_at >= change.was.starts_at)
      .map((x) => ({ code: x.code, site: x.site, title: x.title, starts_at: x.starts_at }));
  }

  static notify(changes) {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    for (const c of changes) {
      new Notification(`PlanLock: ${c.title}`, { body: c.now.notice || `Now ${c.now.status}, ${when(c.now.starts_at)}` });
    }
  }

  async setDiscounts({ banks, concessions }) {
    if (banks) this.discounts.banks = banks;
    if (concessions) this.discounts.concessions = concessions;
    save(KEYS.discounts, this.discounts);
    this.renderDiscounts();
    if (this.plan.length) return this.repricePlan();
    return { ok: true, discounts: this.discounts };
  }

  getState() {
    return {
      today: istToday(),
      page_url: new URL("./", import.meta.url).href,
      plan: this.summary(),
      saved_discounts: this.discounts,
      known_sites: this.sites.map((s) => ({ origin: s.origin, name: s.name, categories: s.categories, allowed: this.allowed.has(s.origin), page_url: `${s.origin}/` })),
      bookings: this.bookings,
      alerts: this.alerts.slice(0, 5),
      version: this.version,
    };
  }

  persist() {
    this.version += 1;
    save(KEYS.plan, this.plan);
    save(KEYS.bookings, this.bookings);
    this.renderPlan();
    this.renderResults();
    this.renderBookings();
    this.renderMap();
    const near = document.querySelector("#near");
    if (near) this.fillNearSelect(near);
  }

  tick() {
    let expired = false;
    for (const i of this.plan) if (i.hold && secondsLeft(i.hold.expires_at) === 0) { i.hold = null; expired = true; }
    if (expired) this.persist(); else this.renderPlan();
  }

  // ----- rendering -----

  renderAll() {
    this.renderSites();
    this.renderDiscounts();
    this.renderPlan();
    this.renderResults();
    this.renderBookings();
    const form = document.querySelector("#search");
    form.date.value = istToday();
    const nearSelect = document.querySelector("#near");
    if (nearSelect) {
      this.fillNearSelect(nearSelect);
      nearSelect.addEventListener("change", () => {
        const v = nearSelect.value;
        const plan = this.plan.find((i) => i.item_id === v);
        const area = AREAS.find((a) => a.key === v);
        if (v === "__current") return;
        this.setNear(plan ? this.resolveNear(plan.item_id) : area ? { label: area.name, x: area.x, y: area.y } : null);
      });
    }
    this.renderMap();
    document.querySelector("#confirm-all").who.value = localStorage.getItem("planlock.name") || "";
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const button = form.querySelector("button");
      button.disabled = true;
      button.textContent = "Searching…";
      const cat = form.category.value;
      const trip = TRIPS.includes(cat);
      if (trip && (!form.origin.value.trim() || !form.destination.value.trim())) {
        toast(`Where are you leaving from, and where are you going?`, "bad");
        (form.origin.value.trim() ? form.destination : form.origin).focus();
        button.disabled = false;
        button.textContent = "Search all sites";
        return;
      }
      if (cat === "hotel" && !form.destination.value.trim()) {
        toast("Which city are you staying in?", "bad");
        form.destination.focus();
        button.disabled = false;
        button.textContent = "Search all sites";
        return;
      }
      this.searchListings({
        category: cat, date: form.date.value, from_time: form.after.value || undefined, q: form.q.value.trim() || undefined,
        origin: trip ? form.origin.value.trim() : undefined,
        destination: trip || cat === "hotel" ? form.destination.value.trim() : undefined,
        nights: cat === "hotel" ? Number(form.nights.value) || 1 : undefined,
      })
        .finally(() => { button.disabled = false; button.textContent = "Search all sites"; });
    });
    // Picking a category searches straight away, except trips and hotels, which first
    // need where from and where to, or the city.
    const showTripFields = () => {
      const cat = form.category.value;
      form.dataset.kind = TRIPS.includes(cat) ? "trip" : cat === "hotel" ? "hotel" : "";
      form.querySelector(".dest-label").firstChild.textContent = cat === "hotel" ? "City " : "To ";
      form.querySelector("[name=date]").previousSibling.textContent = cat === "hotel" ? "Check-in " : "Day ";
    };
    for (const radio of form.querySelectorAll('input[name="category"]')) radio.addEventListener("change", () => {
      showTripFields();
      this.results = []; this.searched = false; this.renderResults(); this.renderMap();
      if (!form.dataset.kind) form.requestSubmit();
      else (form.dataset.kind === "trip" && !form.origin.value ? form.origin : form.destination).focus();
    });
    form.querySelector(".swap").addEventListener("click", () => { [form.origin.value, form.destination.value] = [form.destination.value, form.origin.value]; });
    showTripFields();
    document.querySelector("#hold-all").addEventListener("click", async () => {
      const r = await this.holdPlan();
      if (r.ok) toast(r.unpaid?.length ? `Everything is held for 10 minutes. Next, press Pay on: ${r.unpaid.join(", ")}.` : "Everything is held for 10 minutes. Add a name and book.", "good");
      else toast(r.reason, "bad");
    });
    document.querySelector("#release-all").addEventListener("click", () => this.releasePlan());
    document.querySelector("#confirm-all").addEventListener("submit", async (e) => {
      e.preventDefault();
      await this.bookFromPage(e.target.who.value);
    });
    document.querySelector("#add-site").addEventListener("submit", async (e) => {
      e.preventDefault();
      const r = await this.addSite({ url: e.target.url.value });
      document.querySelector("#add-site-result").textContent = r.ok ? `Added ${r.site?.name || "site"}.` : r.reason;
    });
    document.querySelector("#guardian-check").addEventListener("click", () => this.checkBookings());
    document.querySelector("#notify").addEventListener("click", () => Notification.requestPermission());
  }

  /**
   * The details the confirmation dialog shows for the whole plan.
   */
  reviewDetails(check) {
    const details = {};
    for (const i of check.items) {
      const pay = i.hold.payment?.mode === "prepay" ? "charged now (approved)" : (i.hold.payment?.note || "pay at the venue").replace(/\.$/, "").toLowerCase();
      details[`${i.site}`] = `${i.qty} × ${i.listing.title}, ${when(i.listing.starts_at)}: ${rupees(i.hold.price.total)}${i.hold.price.applied.length ? ` (${i.hold.price.applied.map((a) => a.id).join(", ")})` : ""}, ${pay}`;
    }
    const now = check.items.filter((i) => i.hold.payment?.mode === "prepay").reduce((t, i) => t + i.hold.price.total, 0);
    const base = check.items.reduce((t, i) => t + i.hold.price.base, 0);
    details["Total"] = `${rupees(check.total)} (you save ${rupees(base - check.total)})`;
    details["Charged now"] = `${rupees(now)} (demo card, no real money)${now < check.total ? `; ${rupees(check.total - now)} paid at the venues` : ""}`;
    details["Name"] = check.name;
    details["If one site refuses"] = "PlanLock cancels the others for free and refunds anything charged, so you get all of it or none.";
    return details;
  }

  static reviewPlan(details) {
    return new Promise((resolve) => {
      const dialog = el("dialog", { class: "assistant-review", "aria-labelledby": "review-title" },
        el("h2", { id: "review-title", tabindex: "-1" }, "Book the whole plan?"),
        el("p", {}, "PlanLock will book every item below at its held price, all or nothing."),
        el("dl", {}, ...Object.entries(details).flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, v)])),
        el("button", { onclick: () => dialog.close("confirm") }, "Book everything"),
        el("button", { class: "assistant-decline", onclick: () => dialog.close("decline") }, "Don't book"),
      );
      dialog.addEventListener("close", () => { dialog.remove(); resolve(dialog.returnValue === "confirm"); });
      document.body.append(dialog);
      dialog.showModal();
      dialog.querySelector("h2").focus();
    });
  }

  renderSites() {
    const box = document.querySelector("#sites");
    if (!box) return;
    box.replaceChildren(...this.sites.map((s) => {
      const on = this.allowed.has(s.origin);
      return el("li", {},
        el("span", { class: `dot ${on ? "on" : ""}`, title: on ? "Allowed this visit" : "Not contacted yet" }),
        el("div", { class: "s-main" },
          el("a", { href: `${s.origin}/`, target: "_blank", rel: "noopener" }, s.name),
          el("div", { class: "s-cats" }, (s.categories || []).map((c) => `${ICON[c] || ""} ${c}`).join("  ·  "), s.source === "added" ? " · added by you" : ""),
          this.nandaBadge(s.origin)),
        el("span", { class: "small muted" }, on ? "allowed" : "not contacted"));
    }));
  }

  renderDiscounts() {
    const box = document.querySelector("#discounts");
    if (!box) return;
    const toggle = (kind, value, label) => el("label", { class: "chip" }, el("input", {
      type: "checkbox", checked: this.discounts[kind].includes(value),
      onchange: (e) => {
        const set = new Set(this.discounts[kind]);
        if (e.target.checked) set.add(value); else set.delete(value);
        this.setDiscounts({ [kind]: [...set] });
      },
    }), el("span", {}, label || value));
    box.replaceChildren(
      el("span", { class: "label" }, "Unlock offers: I pay with"), toggle("banks", "Kaveri Bank"), toggle("banks", "Northstar Card"),
      el("span", { class: "label" }, "I am a"), toggle("concessions", "student", "Student"), toggle("concessions", "senior", "Senior citizen"));
  }

  renderResults() {
    const box = document.querySelector("#results");
    if (!box) return;
    if (!this.results.length) {
      box.replaceChildren(el("div", { class: "empty" }, this.searched ? "Nothing matches. Try another day, time or words." : "Pick a category above to see what every site has, or ask the assistant."));
      return;
    }
    const shown = this.venueFilter ? this.results.filter((r) => `${r.origin}|${r.listing.venue?.key}` === this.venueFilter) : this.results;
    const filterChip = this.venueFilter && shown[0]
      ? el("div", { class: "venue-filter" }, `📍 Only ${shown[0].listing.venue.name}`, el("button", { class: "link", onclick: () => { this.venueFilter = null; this.renderResults(); this.renderMap(); } }, "Show all"))
      : null;
    box.replaceChildren(...(filterChip ? [filterChip] : []), ...shown.map((r) => {
      const l = r.listing;
      const off = l.status === "cancelled" || !l.available;
      const inPlan = this.plan.some((i) => i.origin === r.origin && i.listing.id === l.id);
      return el("div", { class: `result ${off ? "off" : ""}` },
        icon(l.category),
        el("div", { class: "r-main" },
          el("div", { class: "r-title", title: l.title }, l.title),
          l.from ? el("div", { class: "r-route" }, `${l.from} → ${l.to}`) : null,
          el("div", { class: "r-meta" }, `${r.site} · ${span(l)}`),
          onMap(l.venue) ? el("button", {
            class: "r-venue", type: "button", title: "Show on the map",
            onclick: () => { this.venueFilter = `${r.origin}|${l.venue.key}`; this.renderResults(); this.renderMap(); document.querySelector("#map")?.scrollIntoView({ behavior: "smooth", block: "nearest" }); },
          }, `📍 ${l.venue.name}`, l.km !== undefined && l.km !== null && this.near ? el("span", { class: `km ${l.km < 2 ? "close" : ""}` }, ` · ${l.km} km from ${this.near.label}`) : null) : null,
          l.status !== "scheduled" ? el("span", { class: `badge ${l.status}` }, l.notice || l.status) : null),
        el("div", { class: "r-price" }, el("strong", {}, rupees(l.price)), l.nights ? el("div", { class: "small muted" }, `${rupees(l.price_per_night)}/night`) : null, el("div", { class: `r-left ${l.available < 6 ? "low" : ""}` }, l.available ? `${l.available} left` : "sold out")),
        el("form", {
          class: "inline-hold",
          onsubmit: async (e) => {
            e.preventDefault();
            const out = await this.addToPlan({ origin: r.origin, listing_id: l.id, qty: Number(e.target.qty.value) });
            toast(out.ok ? `Added ${l.title} to your plan.` : out.reason, out.ok ? "good" : "bad");
          },
        }, el("input", { name: "qty", type: "number", min: 1, max: 10, value: 2, "aria-label": `How many for ${l.title}` }),
        inPlan ? el("button", { class: "in-plan", disabled: true }, "✓ In plan") : el("button", { disabled: off }, "Add")));
    }));
  }

  /**
   * What the visitor should do next, in one line.
   */
  nextStep(s) {
    if (!s.items.length) return this.bookings.length ? { text: "✓ Booked. Guardian is watching your bookings below. Add more to plan something else.", kind: "done" } : { text: "Start by adding something, or ask the assistant to plan it.", kind: "" };
    if (s.items.some((i) => i.problem)) return { text: "Something changed. Check the highlighted item.", kind: "attention" };
    if (!s.all_held) return { text: "Next: hold everything. It's free and keeps your seats for 10 minutes.", kind: "" };
    if (s.unpaid.length) return { text: `Next: press Pay on ${s.unpaid.length === 1 ? s.unpaid[0] : `${s.unpaid.length} items`}. They're paid in advance.`, kind: "attention" };
    return { text: "Ready. Enter a name and book everything.", kind: "done" };
  }

  renderPlan() {
    const list = document.querySelector("#plan");
    if (!list) return;
    const s = this.summary();
    const next = this.nextStep(s);
    const hint = document.querySelector("#next-step");
    if (hint) { hint.textContent = next.text; hint.className = `next-step ${next.kind}`; }
    const count = document.querySelector("#plan-count");
    if (count) count.textContent = s.items.length ? `${s.items.length} item${s.items.length === 1 ? "" : "s"}` : "";
    if (!s.items.length) {
      list.replaceChildren(el("div", { class: "plan-empty" }, el("span", { class: "big", "aria-hidden": "true" }, "🗺️"), "Your plan is empty. Add a movie, a concert, a table, a ride, a train, a flight or a hotel."));
    } else {
      list.replaceChildren(...s.items.flatMap((i) => [i.leg ? PlanPage.legLine(i.leg) : null, el("div", { class: `plan-item ${i.held ? "held" : ""} ${i.problem ? "problem" : ""}` },
        icon(i.category, true),
        el("div", {},
          el("div", { class: "row" },
            el("span", { class: "title" }, `${i.qty} × ${i.title}`),
            el("button", { class: "link", onclick: () => this.removeFromPlan({ item_id: i.item_id }), "aria-label": `Remove ${i.title}`, title: "Remove" }, "✕")),
          i.from ? el("div", { class: "small r-route" }, `${i.from} → ${i.to}`) : null,
          el("div", { class: "small muted" }, `${onMap(i.venue) && i.venue.name !== i.site ? `📍 ${i.venue.name}` : i.site} · ${span(i)}`),
          i.price ? el("div", { class: "small price-line" },
            i.price.applied.length ? el("s", { class: "muted" }, rupees(i.price.base)) : null,
            el("strong", {}, rupees(i.price.total)),
            ...i.price.applied.map((a) => el("span", { class: "offer" }, `${a.id} −${rupees(a.amount)}`))) : null,
          el("div", { class: "small" }, PlanPage.statusPill(i)),
          PlanPage.payLine(i, () => { const r = this.payFor(i.item_id); if (!r.ok) toast(r.reason, "bad"); }),
          i.problem ? el("div", { class: "warn small" }, i.problem) : null))]).filter(Boolean));
    }
    const total = document.querySelector("#plan-total");
    total.replaceChildren(s.items.length ? rupees(s.total) : "₹0");
    const sub = [];
    if (s.savings) sub.push(el("span", { class: "save" }, `You save ${rupees(s.savings)}`));
    if (s.pay_now && s.pay_now < s.total) sub.push(`${rupees(s.pay_now)} in advance · ${rupees(s.total - s.pay_now)} at the venues`);
    let subBox = total.parentElement.nextElementSibling;
    if (!subBox?.classList.contains("total-sub")) { subBox = el("div", { class: "total-sub" }); total.parentElement.after(subBox); }
    subBox.replaceChildren(...sub.map((x) => el("span", {}, x)));
    document.querySelector("#confirm-all button").disabled = !s.all_held || s.unpaid.length > 0;
    document.querySelector("#hold-all").disabled = !s.items.length;
    document.querySelector("#hold-all").textContent = s.all_held ? "Hold again" : "Hold everything";
    document.querySelector("#release-all").disabled = !s.items.some((i) => i.held);
  }

  /**
   * The line between two plan items: how far, how long, and whether there is time.
   */
  static legLine(leg) {
    const how = leg.mode === "walk" ? "🚶" : "🚕";
    return el("div", { class: `leg ${leg.tight ? "tight" : ""}` },
      el("span", { class: "leg-line", "aria-hidden": "true" }),
      el("span", {}, `${how} ${leg.text}`, leg.gap_min !== null ? ` · ${leg.gap_min} min between` : ""),
      leg.tight ? el("strong", { class: "leg-warn" }, "Not enough time: pick an earlier slot, a later one, or a closer place") : null);
  }

  /**
   * The "Near" picker: areas, plus the venues already in the plan.
   */
  fillNearSelect(select) {
    const planVenues = this.plan.filter((i) => onMap(i.listing.venue));
    const current = this.near ? (planVenues.find((i) => i.listing.venue.name === this.near.label)?.item_id || AREAS.find((a) => a.name === this.near.label)?.key || "") : "";
    const keep = this.near && !current;
    select.replaceChildren(
      el("option", { value: "" }, "Anywhere"),
      keep ? el("option", { value: "__current" }, this.near.label) : null,
      planVenues.length ? el("optgroup", { label: "Near my plan" }, planVenues.map((i) => el("option", { value: i.item_id }, `${ICON[i.listing.category] || ""} ${i.listing.venue.name}`))) : null,
      el("optgroup", { label: "Areas" }, AREAS.map((a) => el("option", { value: a.key }, a.name))));
    select.value = keep ? "__current" : current;
  }

  // ----- the map -----

  /**
   * Draw the city: areas, where you are, a pin per venue in the results and a numbered
   * pin per plan item with the route between them. Click an area to measure from it;
   * click a pin to list only that venue.
   */
  renderMap() {
    const box = document.querySelector("#map");
    if (!box) return;
    const S = 30;
    const { minX, maxX, minY, maxY } = MAP_BOUNDS;
    const W = (maxX - minX) * S;
    const H = (maxY - minY) * S;
    const inside = (p) => p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY;
    const X = (x) => (Math.min(maxX - 0.4, Math.max(minX + 0.4, x)) - minX) * S;
    const Y = (y) => (maxY - Math.min(maxY - 0.5, Math.max(minY + 0.4, y))) * S;
    const NS = "http://www.w3.org/2000/svg";
    const svg = (tag, attrs = {}, ...kids) => {
      const n = document.createElementNS(NS, tag);
      for (const [k, v] of Object.entries(attrs)) if (k.startsWith("on")) n.addEventListener(k.slice(2), v); else if (v !== undefined && v !== null) n.setAttribute(k, v);
      for (const c of kids.flat()) if (c !== null && c !== undefined) n.append(c instanceof Node ? c : document.createTextNode(String(c)));
      return n;
    };
    const path = (pts) => pts.map(([x, y], k) => `${k ? "L" : "M"}${X(x).toFixed(1)},${Y(y).toFixed(1)}`).join(" ");
    const COLOR = { movie: "#c2410c", dining: "#b45309", concert: "#7c3aed", sport: "#7c3aed", train: "#1d4ed8", flight: "#1d4ed8", ride: "#047857" };

    // Pins: one per venue in the results, then the plan's venues.
    const pins = new Map();
    for (const r of this.results) {
      const v = r.listing.venue;
      if (!onMap(v)) continue;
      const id = `${r.origin}|${v.key}`;
      if (!pins.has(id)) pins.set(id, { id, venue: v, site: r.site, category: r.listing.category, count: 0, from: Infinity, km: r.listing.km });
      const p = pins.get(id);
      p.count += 1;
      p.from = Math.min(p.from, r.listing.price);
    }
    const planned = this.summary().items.filter((i) => onMap(i.venue));

    const land = [
      // Drawn past the edges: the box is wider than the map, and the extra shows.
      svg("rect", { x: -W, y: -H, width: 3 * W, height: 3 * H, class: "m-land" }),
      svg("rect", { x: -W, y: -H, width: 3 * W, height: 3 * H, fill: "url(#m-grid)" }),
      // Parks and lakes: decoration only.
      ...[[-0.5, 0.7, 0.9, 1.1], [-1.9, -3.3, 0.6, 0.5], [6, 3.5, 0.8, 0.6]].map(([x, y, rx, ry]) => svg("ellipse", { cx: X(x), cy: Y(y), rx: rx * S, ry: ry * S, class: "m-park" })),
      ...[[2.4, 1.6, 0.6, 0.35], [7.2, -5.6, 1.7, 0.7], [0.9, 8.6, 1.1, 0.45], [-3.7, 4.5, 0.5, 0.3], [5.6, -3.4, 0.6, 0.4], [-5.8, -4.5, 0.9, 0.5]].map(([x, y, rx, ry]) => svg("ellipse", { cx: X(x), cy: Y(y), rx: rx * S, ry: ry * S, class: "m-lake" })),
      svg("ellipse", { cx: X(1.5), cy: Y(-0.6), rx: 9.6 * S, ry: 8 * S, class: "m-ring" }),
      svg("text", { x: X(10.4), y: Y(-5.6), class: "m-road-label" }, "Outer Ring Road"),
      ...[
        [[0, 0], [4.2, 0.6], [8.8, -0.4], [13, 1.2], [15, 1.6]],
        [[0, 0], [0.3, 4], [0.6, 7.8], [1.5, 10]],
        [[0, 0], [-1.2, -3], [-2.6, -6.4], [-3.4, -10]],
        [[0, 0], [1, -2.4], [1.8, -4.8], [4.2, -7.6], [6.5, -10]],
        [[0, 0], [-3.2, 0.8], [-4, 3.6], [-6, 8], [-6.8, 10]],
        [[-3.2, 0.8], [-8, 0.3]],
        [[4.2, 0.6], [5.5, 5], [6.4, 10]],
      ].map((pts) => svg("path", { d: path(pts), class: "m-road" })),
      svg("path", { d: path([[-8, 1.6], [-3.2, 0.9], [2, 2.2], [6, 1.9], [15, 0.2]]), class: "m-rail" }),
    ];
    const areas = AREAS.map((a) => svg("g", {
      class: `m-area ${this.near?.label === a.name ? "on" : ""}`, tabindex: 0, role: "button", "aria-label": `Measure distances from ${a.name}`,
      onclick: () => this.setNear({ label: a.name, x: a.x, y: a.y }),
      onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); this.setNear({ label: a.name, x: a.x, y: a.y }); } },
    }, svg("title", {}, `Measure distances from ${a.name}`), svg("circle", { cx: X(a.x), cy: Y(a.y), r: 3 }), svg("text", { x: X(a.x) + 6, y: Y(a.y) + 4 }, a.name)));

    // Route through the plan, in time order, with the travel time on each leg.
    const route = [];
    for (let k = 1; k < planned.length; k += 1) {
      const a = planned[k - 1].venue;
      const b = planned[k].venue;
      const leg = planned[k].leg;
      route.push(svg("line", { x1: X(a.x), y1: Y(a.y), x2: X(b.x), y2: Y(b.y), class: `m-route ${leg?.tight ? "tight" : ""}` }));
      if (leg && leg.km >= 0.3) {
        const mx = (X(a.x) + X(b.x)) / 2;
        const my = (Y(a.y) + Y(b.y)) / 2;
        const text = `${leg.mode === "walk" ? "🚶" : "🚕"} ${leg.minutes} min`;
        route.push(svg("g", { class: `m-leg ${leg.tight ? "tight" : ""}` }, svg("rect", { x: mx - 30, y: my - 11, width: 60, height: 20, rx: 10 }), svg("text", { x: mx, y: my + 4 }, text)));
      }
    }
    if (this.near && !this.near.plan && planned[0]) {
      const v = planned[0].venue;
      route.unshift(svg("line", { x1: X(this.near.x), y1: Y(this.near.y), x2: X(v.x), y2: Y(v.y), class: "m-route from-you" }));
    }

    const pin = ({ x, y, color, emoji, label, badge, big, number, off, onclick, selected }) => svg("g", {
      class: `m-pin ${big ? "big" : ""} ${selected ? "selected" : ""}`, transform: `translate(${X(x).toFixed(1)},${Y(y).toFixed(1)})`,
      tabindex: onclick ? 0 : undefined, role: onclick ? "button" : undefined, "aria-label": label,
      onclick, onkeydown: onclick ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onclick(); } } : undefined,
    },
    svg("title", {}, label),
    svg("path", { d: big ? "M0,0 C-5,-9 -15,-15 -15,-26 A15,15 0 1 1 15,-26 C15,-15 5,-9 0,0Z" : "M0,0 C-4,-7 -12,-12 -12,-21 A12,12 0 1 1 12,-21 C12,-12 4,-7 0,0Z", fill: color, class: "m-pin-body" }),
    svg("circle", { cx: 0, cy: big ? -26 : -21, r: big ? 11 : 9, fill: "#fff" }),
    svg("text", { x: 0, y: big ? -22 : -17.5, class: "m-emoji" }, emoji),
    number ? svg("g", { class: "m-num" }, svg("circle", { cx: 13, cy: -38, r: 9 }), svg("text", { x: 13, y: -34.5 }, String(number))) : null,
    badge ? svg("g", { class: "m-badge" }, svg("rect", { x: 9, y: -40, width: String(badge).length * 6.5 + 10, height: 15, rx: 7.5 }), svg("text", { x: 14, y: -29 }, badge)) : null,
    off ? svg("text", { x: 0, y: 14, class: "m-off" }, off) : null);

    const planIds = new Set(planned.map((i) => `${i.origin}|${i.venue.key}`));
    const resultPins = [...pins.values()].filter((p) => !planIds.has(p.id)).map((p) => pin({
      x: p.venue.x, y: p.venue.y, color: COLOR[p.category] || "#0f766e", emoji: ICON[p.category] || "📍",
      label: `${p.venue.name}: ${p.count} option${p.count === 1 ? "" : "s"} from ${rupees(p.from)}${p.km !== undefined && this.near ? `, ${p.km} km from ${this.near.label}` : ""}. Select to list only these.`,
      badge: `${p.count} · ${rupees(p.from)}`,
      off: inside(p.venue) ? null : `${p.venue.area}`,
      selected: this.venueFilter === p.id,
      onclick: () => { this.venueFilter = this.venueFilter === p.id ? null : p.id; this.renderResults(); this.renderMap(); },
    }));
    const planPins = planned.map((i, k) => pin({
      x: i.venue.x, y: i.venue.y, color: "#0f766e", emoji: ICON[i.category] || "📍", big: true, number: k + 1,
      label: `${k + 1}. ${i.title} at ${i.venue.name}, ${when(i.starts_at)}`,
      off: inside(i.venue) ? null : i.venue.area,
    }));
    const you = this.near && !this.near.plan ? svg("g", { class: "m-you", transform: `translate(${X(this.near.x)},${Y(this.near.y)})` },
      svg("title", {}, `You: ${this.near.label}`), svg("circle", { r: 16, class: "m-you-pulse" }), svg("circle", { r: 7, class: "m-you-dot" }), svg("text", { x: 0, y: 24 }, "You")) : null;

    const map = svg("svg", { viewBox: `0 0 ${W} ${H}`, class: "m-svg", role: "group", "aria-label": "City map of venues" },
      svg("defs", {}, svg("pattern", { id: "m-grid", width: S, height: S, patternUnits: "userSpaceOnUse" }, svg("path", { d: `M ${S} 0 L 0 0 0 ${S}`, class: "m-gridline" }))),
      land, areas, route, you, resultPins, planPins);

    const caption = this.near
      ? `Distances from ${this.near.label}${this.near.plan ? " (in your plan)" : ""}. Click an area to change.`
      : "Click an area on the map, or pick one under Near, to see what's closest.";
    const legend = el("div", { class: "map-legend" },
      this.near && !this.near.plan ? el("span", {}, el("i", { class: "lg you" }), "You") : null,
      el("span", {}, el("i", { class: "lg plan" }), "In your plan"),
      el("span", {}, el("i", { class: "lg res" }), "Search results"),
      planned.length > 1 ? el("span", {}, el("i", { class: "lg route" }), "Route between plan items") : null);
    box.replaceChildren(el("div", { class: "map-caption small muted" }, caption), map, legend);
  }

  /**
   * The item's state as a small pill: added, held with time left, or paid.
   */
  static statusPill(i) {
    if (!i.held) return el("span", { class: "status" }, "Not held yet");
    const left = i.hold_seconds_left;
    const paid = i.payment?.status === "authorized";
    return el("span", { class: `status ${left < 60 ? "expiring" : paid ? "paid" : "held"}` }, `${paid ? "✓ Paid · " : ""}Held · ${clock(left)} left`);
  }

  /**
   * The plan item's payment line: a Pay button for an unpaid prepay hold.
   */
  static payLine(i, onPay) {
    const p = i.payment || {};
    if (i.held && p.status === "required") {
      return el("div", {}, el("button", { class: "pay", onclick: onPay }, `💳 Pay ${rupees(i.price.total)}`), el("div", { class: "small muted" }, `Opens ${i.site}'s own checkout (demo, no real money).`));
    }
    if (p.status === "authorized") return el("div", { class: "small muted" }, "Approved; charged only when booked.");
    return el("div", { class: "small muted" }, p.mode === "prepay" ? "💳 Paid in advance, after holding." : `🧾 ${p.note || "Pay at the venue."}`);
  }

  renderBookings() {
    const box = document.querySelector("#bookings");
    if (!box) return;
    const alerts = document.querySelector("#alerts");
    alerts.replaceChildren(...this.alerts.slice(0, 5).map((a) => el("div", { class: "alert" },
      el("strong", {}, `⚠️ ${a.title}`), el("div", {}, `${a.site}: ${a.now.notice || a.now.status}`),
      a.affected.length ? el("div", { class: "small" }, `Also affected in this plan: ${a.affected.map((x) => `${x.title} (${x.site}, ${when(x.starts_at)})`).join("; ")}. Ask the assistant to repair the plan.`) : null)));
    if (!this.bookings.length) {
      box.replaceChildren(el("p", { class: "plan-empty" }, "No bookings yet. They appear here once you book a plan."));
      return;
    }
    const CHECK_NOTE = {
      missing: "This site has no record of this booking. Demo sites forget bookings when their server restarts.",
      unreachable: "Could not reach this site.",
      not_allowed: "Not checked: select Check now and allow this site.",
    };
    box.replaceChildren(...this.bookings.map((b) => el("div", { class: "booking" },
      icon(b.category, true),
      el("div", {},
        el("div", { class: "row" }, el("strong", {}, `${b.qty} × ${b.title}`), " ", el("span", { class: `badge ${b.status}` }, String(b.status).replace("_", " "))),
        el("div", { class: "small muted" }, `${b.site} · ${when(b.starts_at)} · ${rupees(b.total)}`, b.payment ? ` · ${PlanPage.payNote(b.payment)}` : ""),
        el("div", { class: "code" }, b.code),
        CHECK_NOTE[b.check] ? el("div", { class: "small warn" }, CHECK_NOTE[b.check],
          b.check === "missing" ? el("button", { class: "link", onclick: () => this.forgetBookings([b.code]) }, " Remove") : null) : null))),
    this.bookings.filter((b) => b.check === "missing").length > 1
      ? el("button", { class: "secondary small", onclick: () => this.forgetBookings(this.bookings.filter((b) => b.check === "missing").map((b) => b.code)) }, "Remove all forgotten bookings")
      : "",
    this.lastCheck ? el("p", { class: "small muted" }, `Last checked ${this.lastCheck}.`) : "");
  }
}

export class App {
  static page = new PlanPage();
}

await App.page.init();
