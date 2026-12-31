// One ticket site's inventory, holds and bookings, kept in memory. Its state (holds,
// bookings, disruptions) saves to a local file (npm start), or, on Vercel, to Redis
// through toState() and fromState() (api/ticket.js).
//
// Every demo site (cinema, arena, restaurant, cab, travel) uses this same store with its
// own config from sites/<id>.json. Holds reserve stock for everyone until they expire,
// which is why a ticket site needs a small server and cannot be a static page alone.

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { bestPrice } from "../shared/pricing.mjs";
import { distanceKm, parsePoint } from "../shared/geo.mjs";

/** All demo sites use India Standard Time. */
export const TZ = "+05:30";
const TZ_MS = 5.5 * 3600 * 1000;

/** How long a hold lasts, in seconds. */
export const HOLD_SECONDS = Number(process.env.HOLD_SECONDS || 600);

/** How long after booking a free cancellation is allowed, in seconds. */
export const GRACE_SECONDS = 15 * 60;

/** How many days of listings each site publishes, starting today. */
const DAYS = 7;

/**
 * Today's date in India, as YYYY-MM-DD, offset by some days.
 *
 * :param offset: Days to add.
 * :return: The date string.
 */
export function istDate(offset = 0) {
  return new Date(Date.now() + TZ_MS + offset * 86400000).toISOString().slice(0, 10);
}

/**
 * Add minutes to a local "YYYY-MM-DDTHH:MM" time.
 *
 * :param local: The local time.
 * :param minutes: Minutes to add.
 * :return: The new local time string.
 */
export function addMinutes(local, minutes) {
  const ms = Date.parse(`${local}:00Z`) + minutes * 60000;
  return new Date(ms).toISOString().slice(0, 16);
}

/** The most bookings a site keeps; older ones drop off when it saves. */
const MAX_BOOKINGS = 2000;

/** The longest hotel stay one listing covers. */
const MAX_NIGHTS = 14;

/**
 * Tell whether a held or booked listing id is a stay in the same room as `listing`
 * on at least one of the same nights.
 */
function overlaps(listing, id) {
  const m = /^(.*)-n(\d+)-(\d{4})(\d{2})(\d{2})-\d{4}$/.exec(id);
  if (!m || m[1] !== listing.stay_key) return false;
  const start = Date.parse(`${m[3]}-${m[4]}-${m[5]}T00:00:00Z`);
  const end = start + Number(m[2]) * 86400000;
  const myStart = Date.parse(`${listing.date}T00:00:00Z`);
  const myEnd = myStart + listing.nights * 86400000;
  return start < myEnd && myStart < end;
}

/**
 * Turn a local India time into epoch milliseconds.
 */
function localToMs(local) {
  return Date.parse(`${local}:00${TZ}`);
}

function code(prefix) {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(5);
  let out = "";
  for (const b of bytes) out += chars[b % chars.length];
  return `${prefix}-${out}`;
}

export class TicketStore {
  /**
   * :param config: The site's config from sites/<id>.json.
   */
  constructor(config, { file } = {}) {
    this.config = config;
    // Where this site keeps its state between restarts, or null to keep it in memory only.
    this.file = file || null;
    // "prepay": pay before booking (movies, concerts). "pay_later": book now, pay at the venue.
    this.payment = { mode: "pay_later", note: "Pay at the venue.", ...config.payment };
    this.holds = new Map();
    this.bookings = new Map();
    // Disruptions by listing id: { delay_min, cancelled, notice, at }.
    this.disruptions = new Map();
    this.load();
  }

  /**
   * Read holds, bookings and disruptions saved by an earlier run, so a restart does not
   * forget bookings that PlanLock and visitors still hold codes for.
   */
  load() {
    if (!this.file) return;
    try {
      this.fromState(JSON.parse(readFileSync(this.file, "utf8")));
    } catch (error) {
      if (error.code !== "ENOENT") console.error(`${this.config.id}: could not read ${this.file}, starting empty.`, error.message);
    }
  }

  /**
   * Write the state to disk. A temporary file and a rename keep a crash from leaving a
   * half-written file.
   */
  save() {
    if (!this.file) return;
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.toState()));
    renameSync(tmp, this.file);
  }

  /**
   * Put back a state from toState(), dropping holds that have expired since.
   */
  fromState(saved) {
    this.holds = new Map(saved?.holds || []);
    this.bookings = new Map(saved?.bookings || []);
    this.disruptions = new Map(saved?.disruptions || []);
    this.expireHolds();
  }

  /**
   * The state to save: live holds, bookings (the newest MAX_BOOKINGS, so a public demo
   * cannot grow without end) and disruptions.
   */
  toState() {
    this.expireHolds();
    return { saved_at: new Date().toISOString(), holds: [...this.holds], bookings: [...this.bookings].slice(-MAX_BOOKINGS), disruptions: [...this.disruptions] };
  }

  /**
   * Build this week's listings from the config's schedule. Ids hold the date, so they
   * stay the same all day.
   *
   * A hotel listing is a whole stay: check-in on its date for `nights` nights, with the
   * nights in its id (`${key}-n3-20261230-1400`) and the price for the whole stay.
   *
   * :param opts: { nights } for hotel stays, default 1.
   * :return: Every listing for the next DAYS days, without availability.
   */
  allListings({ nights = 1 } = {}) {
    const n = Math.min(MAX_NIGHTS, Math.max(1, Math.floor(Number(nights)) || 1));
    const out = [];
    for (let d = 0; d < DAYS; d += 1) {
      const date = istDate(d);
      const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
      for (const item of this.config.items) {
        if (item.days && !item.days.includes(weekday)) continue;
        const venues = this.venuesOf(item);
        for (const venue of venues.length ? venues : [null]) for (const time of item.times) {
          const starts = `${date}T${time}`;
          // An item shown at several venues gets the venue in its id: each has its own seats.
          const base = venues.length > 1 ? `${item.key}-${venue.key}` : item.key;
          const stay = item.category === "hotel";
          const key = stay ? `${base}-n${n}` : base;
          out.push({
            id: `${key}-${date.replaceAll("-", "")}-${time.replace(":", "")}`,
            item: item.key,
            venue: venue ? { key: venue.key, name: venue.name, area: venue.area, address: venue.address, x: venue.x, y: venue.y } : undefined,
            title: item.title,
            category: item.category,
            description: item.description,
            date,
            starts_at: starts,
            ends_at: stay ? `${addMinutes(starts, n * 1440).slice(0, 11)}${item.check_out || "11:00"}` : addMinutes(starts, item.duration_min),
            price: stay ? item.price * n : item.price,
            unit: item.unit || this.config.unit,
            capacity: item.capacity,
            ...(item.from ? { from: item.from } : {}),
            ...(item.to || item.city ? { to: item.to || item.city } : {}),
            ...(stay ? { nights: n, price_per_night: item.price, city: item.city, stay_key: base } : {}),
          });
        }
      }
    }
    return out;
  }

  /**
   * The venues an item is at: its own list, else the site's venues for its category,
   * else all the site's venues. A site without venues (rides) has none.
   */
  venuesOf(item) {
    const all = this.config.venues || [];
    if (item.venues) return all.filter((v) => item.venues.includes(v.key));
    const forCategory = all.filter((v) => !v.categories || v.categories.includes(item.category));
    return forCategory.length ? forCategory : all;
  }

  /**
   * Find one listing with its live availability and any disruption.
   *
   * :param id: The listing id.
   * :return: The listing, or null.
   */
  listing(id) {
    const nights = /-n(\d+)-\d{8}-\d{4}$/.exec(id)?.[1];
    const found = this.allListings({ nights }).find((l) => l.id === id);
    return found ? this.withLive(found) : null;
  }

  /**
   * Add availability and disruption details to a listing.
   */
  withLive(listing) {
    this.expireHolds();
    let taken = 0;
    // A hotel room is taken on every night of a stay, so overlapping stays count too.
    const uses = listing.stay_key ? (id) => overlaps(listing, id) : (id) => id === listing.id;
    for (const h of this.holds.values()) if (uses(h.listing_id)) taken += h.qty;
    for (const b of this.bookings.values()) if (uses(b.listing_id) && b.status !== "cancelled") taken += b.qty;
    const dis = this.disruptions.get(listing.id);
    const live = { ...listing, available: Math.max(0, listing.capacity - taken) };
    if (dis) {
      live.status = dis.cancelled ? "cancelled" : "delayed";
      live.notice = dis.notice;
      if (!dis.cancelled) {
        live.starts_at = addMinutes(listing.starts_at, dis.delay_min);
        live.ends_at = addMinutes(listing.ends_at, dis.delay_min);
        live.delay_min = dis.delay_min;
      }
    } else {
      live.status = "scheduled";
    }
    return live;
  }

  /**
   * Search listings.
   *
   * :param filters: { date, q, category, from_time, to_time, near, origin, destination,
   *   nights }. near is "x,y" in km from the city centre: listings then carry km and
   *   come nearest first. origin and destination match a trip's cities (destination
   *   also matches a hotel's city); nights sets the length of hotel stays.
   * :return: Matching listings with availability, at most 60.
   */
  search({ date, q, category, from_time, to_time, near, origin, destination, nights } = {}) {
    const here = parsePoint(near);
    const city = (want, have) => !want || (have && have.toLowerCase().startsWith(String(want).toLowerCase().trim()));
    const words = (q || "").toLowerCase().split(/\s+/).filter(Boolean);
    const nowLocal = new Date(Date.now() + TZ_MS).toISOString().slice(0, 16);
    return this.allListings({ nights })
      .filter((l) => l.starts_at > nowLocal)
      .filter((l) => (l.nights ? true : city(origin, l.from)) && city(destination, l.to))
      .filter((l) => !date || l.date === date)
      .filter((l) => !category || l.category === category)
      .filter((l) => !from_time || l.starts_at.slice(11) >= from_time)
      .filter((l) => !to_time || l.starts_at.slice(11) <= to_time)
      .filter((l) => words.every((w) => `${l.title} ${l.description} ${l.category} ${l.venue?.name || ""} ${l.venue?.area || ""}`.toLowerCase().includes(w)))
      .map((l) => (here && l.venue?.x !== undefined ? { ...l, km: distanceKm(here, l.venue) } : l))
      .sort((a, b) => (here ? (a.km ?? 999) - (b.km ?? 999) : 0) || a.starts_at.localeCompare(b.starts_at))
      .slice(0, 60)
      .map((l) => this.withLive(l));
  }

  /**
   * Price a purchase with the site's best offer combination.
   *
   * :param body: { listing_id, qty, entitlements, bundle_categories }.
   * :return: { ok, listing, qty, price } or { ok: false, reason }.
   */
  quote(body) {
    const check = this.checkPurchase(body);
    if (!check.ok) return check;
    const price = bestPrice(check.listing, check.qty, this.config.offers, body.entitlements || {}, body.bundle_categories || []);
    return { ok: true, listing: check.listing, qty: check.qty, price };
  }

  /**
   * Check a purchase request without changing anything.
   */
  checkPurchase(body) {
    const qty = Number(body?.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 10) {
      return { ok: false, reason: "Quantity must be a whole number from 1 to 10.", field: "qty" };
    }
    const listing = this.listing(String(body?.listing_id || ""));
    if (!listing) return { ok: false, reason: "No such listing. Search again for current ids.", field: "listing_id" };
    if (listing.status === "cancelled") return { ok: false, reason: `This listing is cancelled: ${listing.notice}`, field: "listing_id" };
    if (listing.available < qty) {
      return { ok: false, reason: listing.available ? `Only ${listing.available} ${listing.unit}(s) left for this listing.` : "Sold out: none left for this listing.", field: "qty" };
    }
    return { ok: true, listing, qty };
  }

  /**
   * Hold stock for HOLD_SECONDS at the best price. The held price is binding.
   *
   * :param body: { listing_id, qty, entitlements, bundle_categories }.
   * :return: The hold, or { ok: false, reason }.
   */
  hold(body) {
    const quoted = this.quote(body);
    if (!quoted.ok) return quoted;
    const hold = {
      hold_id: code("H"),
      listing_id: quoted.listing.id,
      qty: quoted.qty,
      price: quoted.price,
      shared_entitlements: body.entitlements || {},
      // Demo payment, no real money. A prepay hold needs the visitor's approval on this
      // site's checkout page (pay.html) before it can be confirmed.
      payment: this.payment.mode === "prepay" ? { status: "required", amount: quoted.price.total } : { status: "pay_later" },
      created_at: Date.now(),
      expires_at: Date.now() + HOLD_SECONDS * 1000,
    };
    this.holds.set(hold.hold_id, hold);
    return { ok: true, ...this.describeHold(hold) };
  }

  describeHold(hold) {
    return {
      hold_id: hold.hold_id,
      site: this.config.name,
      listing: this.listing(hold.listing_id),
      qty: hold.qty,
      price: hold.price,
      payment: this.describePayment(hold.payment, hold),
      expires_at: new Date(hold.expires_at).toISOString(),
      seconds_left: Math.max(0, Math.round((hold.expires_at - Date.now()) / 1000)),
    };
  }

  /**
   * Read a hold.
   */
  getHold(id) {
    this.expireHolds();
    const hold = this.holds.get(id);
    return hold ? { ok: true, ...this.describeHold(hold) } : { ok: false, reason: "This hold has expired or was released." };
  }

  /**
   * Release a hold. Releasing one that is already gone is not an error. An approved
   * payment on it is voided: nothing was charged.
   */
  release(body) {
    const id = String(body?.hold_id || "");
    const voided = this.holds.get(id)?.payment?.status === "authorized";
    const existed = this.holds.delete(id);
    return { ok: true, released: existed, payment_voided: voided };
  }

  /**
   * The payment details a reply shows, with the checkout page for a prepay hold.
   */
  describePayment(payment, hold) {
    const out = { mode: this.payment.mode, note: this.payment.note, demo: true, ...payment };
    if (hold && payment?.status === "required") out.checkout = `pay.html?hold=${encodeURIComponent(hold.hold_id)}`;
    return out;
  }

  /**
   * Demo checkout: the visitor approves paying for a prepay hold. The amount is
   * reserved, not charged; confirm charges it, and a release or expiry voids it. In a
   * real site a payment provider's page does this, and card details never reach the
   * site's assistant or any coordinator.
   *
   * :param body: { hold_id, amount }.
   * :return: { ok, payment } or { ok: false, reason }.
   */
  authorize(body) {
    this.expireHolds();
    const hold = this.holds.get(String(body?.hold_id || ""));
    if (!hold) return { ok: false, reason: "This hold has expired or was released. Hold again." };
    if (this.payment.mode !== "prepay") return { ok: false, reason: `${this.config.name} does not take payment in advance. ${this.payment.note}` };
    if (Number(body?.amount) !== hold.price.total) return { ok: false, reason: `The amount to approve is ₹${hold.price.total}.`, field: "amount" };
    if (hold.payment.status !== "authorized") {
      hold.payment = { status: "authorized", amount: hold.price.total, payment_id: code("PAY"), method: "Demo card ending 4242" };
    }
    return { ok: true, payment: this.describePayment(hold.payment, hold) };
  }

  /**
   * Check a confirmation without changing anything.
   */
  checkConfirm(body) {
    this.expireHolds();
    const hold = this.holds.get(String(body?.hold_id || ""));
    if (!hold) return { ok: false, reason: "This hold has expired or was released. Hold again." };
    const name = String(body?.name || "").trim();
    if (!name || name.length > 80) return { ok: false, reason: "Give the name for the booking (1 to 80 characters).", field: "name" };
    if (Number(body?.expected_total) !== hold.price.total) {
      return { ok: false, reason: `The held price is ₹${hold.price.total}, not ₹${body?.expected_total}. Show the visitor the held price.`, field: "expected_total" };
    }
    if (hold.payment.status === "required") {
      return { ok: false, payment_required: true, reason: `${this.config.name} needs payment before booking. The visitor approves ₹${hold.price.total} on the site's checkout page; an assistant cannot pay.` };
    }
    return { ok: true, hold, name };
  }

  /**
   * Turn a hold into a booking at the held price.
   *
   * :param body: { hold_id, name, expected_total }.
   * :return: { ok, booking } or { ok: false, reason }.
   */
  confirm(body) {
    const check = this.checkConfirm(body);
    if (!check.ok) return check;
    const { hold, name } = check;
    this.holds.delete(hold.hold_id);
    const booking = {
      code: code(this.config.prefix),
      listing_id: hold.listing_id,
      qty: hold.qty,
      price: hold.price,
      // Confirming charges (captures) an approved payment.
      payment: hold.payment.status === "authorized" ? { ...hold.payment, status: "paid" } : { status: "pay_later" },
      name,
      status: "confirmed",
      booked_at: Date.now(),
    };
    this.bookings.set(booking.code, booking);
    return { ok: true, booking: this.describeBooking(booking) };
  }

  /**
   * Cancel a booking for free within GRACE_SECONDS of booking, or when the listing is
   * cancelled by the site. PlanLock uses this to undo part of a plan.
   */
  cancel(body) {
    const booking = this.bookings.get(String(body?.code || "").toUpperCase());
    if (!booking) return { ok: false, reason: "No booking with that code." };
    if (booking.status === "cancelled") return { ok: true, booking: this.describeBooking(booking) };
    const listing = this.listing(booking.listing_id);
    const inGrace = Date.now() - booking.booked_at <= GRACE_SECONDS * 1000;
    // Some sites, such as rides, also allow free cancellation until shortly before start.
    const beforeMin = this.config.free_cancel_before_min;
    const earlyEnough = beforeMin && listing && localToMs(listing.starts_at) - Date.now() >= beforeMin * 60000;
    if (!inGrace && !earlyEnough && listing?.status !== "cancelled") {
      return { ok: false, reason: `Free cancellation has ended. ${this.config.policies}` };
    }
    booking.status = "cancelled";
    this.refund(booking);
    return { ok: true, booking: this.describeBooking(booking) };
  }

  /**
   * Refund a paid booking in full. A pay-later booking had nothing charged.
   */
  refund(booking) {
    if (booking.payment?.status !== "paid") return;
    booking.payment = { ...booking.payment, status: "refunded", refunded_at: Date.now() };
    booking.refund = booking.payment.amount;
  }

  describeBooking(booking) {
    const listing = this.listing(booking.listing_id);
    // The site cancelled the event: refund paid tickets automatically.
    if (listing?.status === "cancelled") this.refund(booking);
    return {
      code: booking.code,
      site: this.config.name,
      status: booking.status === "cancelled" ? "cancelled" : listing?.status === "cancelled" ? "event_cancelled" : listing?.status === "delayed" ? "delayed" : "confirmed",
      listing,
      qty: booking.qty,
      total: booking.price.total,
      refund: booking.refund,
      payment: this.describePayment(booking.payment),
      free_cancel_until: new Date(booking.booked_at + GRACE_SECONDS * 1000).toISOString(),
    };
  }

  /**
   * Read a booking's status. The code is the secret, as on a printed ticket.
   */
  booking(codeValue) {
    const booking = this.bookings.get(String(codeValue || "").toUpperCase());
    return booking ? { ok: true, booking: this.describeBooking(booking) } : { ok: false, reason: "No booking with that code." };
  }

  /**
   * Public feed of disruptions, which watchers read.
   */
  statusFeed() {
    const items = [];
    for (const [id] of this.disruptions) {
      const l = this.listing(id);
      if (l) items.push({ listing_id: id, title: l.title, status: l.status, starts_at: l.starts_at, delay_min: l.delay_min || 0, notice: l.notice });
    }
    return { site: this.config.name, updated_at: new Date().toISOString(), disruptions: items };
  }

  /**
   * Demo control: delay or cancel a listing, as the operator would.
   */
  disrupt(body) {
    const id = String(body?.listing_id || "");
    if (!this.allListings().some((l) => l.id === id)) return { ok: false, reason: "No such listing." };
    if (body.clear) {
      this.disruptions.delete(id);
      return { ok: true, cleared: id };
    }
    const cancelled = body.cancel === true;
    const delay = Number(body.delay_min || 0);
    const notice = String(body.notice || (cancelled ? "Cancelled by the operator." : `Starting ${delay} minutes late.`)).slice(0, 200);
    this.disruptions.set(id, { cancelled, delay_min: cancelled ? 0 : delay, notice, at: Date.now() });
    return { ok: true, listing: this.listing(id) };
  }

  expireHolds() {
    const now = Date.now();
    for (const [id, h] of this.holds) if (h.expires_at <= now) this.holds.delete(id);
  }

  /**
   * The capability file other agents read at /.well-known/ticketing.json (RFC 8615).
   *
   * :param origin: This site's public origin.
   */
  capability(origin) {
    const c = this.config;
    return {
      spec: "open-ticketing/0.1",
      name: c.name,
      about: c.about,
      city: c.city,
      categories: c.categories,
      currency: "INR",
      timezone: TZ,
      network: `${origin}/${c.network}`,
      agent_manifest: `${origin}/agent-manifest.json`,
      api: `${origin}/api`,
      actions: ["search", "list_offers", "quote", "hold", "release", "confirm", "cancel", "status", ...(this.payment.mode === "prepay" ? ["authorize_payment"] : [])],
      // Demo payment, no real money. prepay: the visitor approves on the checkout page,
      // confirm charges, release or expiry voids, cancel refunds. pay_later: pay at the venue.
      payment: { ...this.payment, demo: true, ...(this.payment.mode === "prepay" ? { checkout: `${origin}/pay.html`, authorize: `${origin}/api/pay/authorize` } : {}) },
      hold_seconds: HOLD_SECONDS,
      free_cancel_seconds: GRACE_SECONDS,
      status_feed: `${origin}/status.json`,
      offers: `${origin}/api/offers`,
      entitlements_used: {
        banks: [...new Set(c.offers.map((o) => o.conditions?.bank).filter(Boolean))],
        concessions: [...new Set(c.offers.map((o) => o.conditions?.concession).filter(Boolean))],
      },
      // Where the site's venues are: km east (x) and north (y) of the city centre. Search
      // takes near=x,y to sort nearest first.
      venues: (c.venues || []).map((v) => ({ key: v.key, name: v.name, area: v.area, x: v.x, y: v.y })),
      search_params: ["date", "category", "q", "from_time", "to_time", "near", "origin", "destination", "nights"],
      policies: c.policies,
    };
  }
}

/** Epoch ms of a listing's local start, for tests and sorting. */
export { localToMs };
