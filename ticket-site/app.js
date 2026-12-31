// The ticket site's page: search listings, see offers, hold, confirm and check bookings.
//
// The page's own buttons and the assistant's website_* actions call the same methods on
// App.page, so both follow one set of rules. Business rules live on the site's server
// (/api); this module only calls it and shows the result.

const API = new URL("./api/", import.meta.url).href;
const BOOKINGS_KEY = "ticket-site.bookings";
const DISCOUNTS_KEY = "ticket-site.discounts";

/**
 * Call the site's API.
 *
 * :param path: The path under /api/.
 * :param body: A JSON body for POST, or undefined for GET.
 * :return: The parsed JSON reply.
 */
async function api(path, body) {
  const response = await fetch(API + path, body === undefined
    ? { cache: "no-store" }
    : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return response.json();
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

export function rupees(n) {
  return `₹${Number(n).toLocaleString("en-IN")}`;
}

const TRIP_TABS = { flight: { label: "Flights", icon: "✈️", who: "Travellers" }, train: { label: "Trains", icon: "🚆", who: "Travellers" }, hotel: { label: "Hotels", icon: "🏨", who: "Rooms" } };

function when(local) {
  const [date, time] = local.split("T");
  const d = new Date(`${date}T00:00:00Z`);
  return `${d.toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" })}, ${time}`;
}

/**
 * The page object. One instance, created at startup, as App.page.
 */
class TicketPage {
  constructor() {
    this.info = null;
    this.offers = [];
    this.filters = { date: "", category: "", q: "" };
    this.defaultQty = 2;
    this.listings = [];
    this.holds = new Map();
    this.bookings = JSON.parse(localStorage.getItem(BOOKINGS_KEY) || "[]");
    this.discounts = JSON.parse(localStorage.getItem(DISCOUNTS_KEY) || '{"banks":[],"concessions":[]}');
    this.version = 0;
  }

  async init() {
    [this.info, { offers: this.offers }] = await Promise.all([api("info"), api("offers")]);
    this.filters.date = this.info.today;
    this.renderStatic();
    // A trip site asks where from and where to before it lists anything.
    if (this.tripCategories().length) this.renderListings();
    else await this.search({ date: this.info.today });
    this.renderBookings();
    setInterval(() => this.renderHolds(), 1000);
  }

  /**
   * Read the page's data and state as plain JSON.
   *
   * :return: Site facts, offers, the current search and its results, this visitor's
   *   holds and bookings, and the discounts saved on this page.
   */
  getState() {
    return {
      site: this.info,
      page_url: new URL("./", import.meta.url).href,
      offers: this.offers,
      filters: { ...this.filters },
      listings: this.listings.map(TicketPage.compact),
      holds: [...this.holds.values()].map((h) => ({ hold_id: h.hold_id, listing: TicketPage.compact(h.listing), qty: h.qty, total: h.price.total, payment: TicketPage.payNote(h.payment), seconds_left: TicketPage.secondsLeft(h) })),
      bookings: this.bookings,
      saved_discounts: this.discounts,
      version: this.version,
    };
  }

  static compact(l) {
    return { id: l.id, title: l.title, category: l.category, venue: l.venue?.name, from: l.from, to: l.to, nights: l.nights, price_per_night: l.price_per_night, starts_at: l.starts_at, ends_at: l.ends_at, price: l.price, available: l.available, status: l.status, notice: l.notice };
  }

  /**
   * One line on how this booking is paid (demo payment, no real money).
   */
  static payNote(p) {
    if (!p) return "";
    if (p.status === "paid") return `paid ${rupees(p.amount)}`;
    if (p.status === "refunded") return `refunded ${rupees(p.amount)}`;
    if (p.mode === "prepay") return p.status === "authorized" ? "payment approved, charged on booking" : "paid in advance: booking charges the demo card";
    return p.note || "pay at the venue";
  }

  static secondsLeft(hold) {
    return Math.max(0, Math.round((Date.parse(hold.expires_at) - Date.now()) / 1000));
  }

  /**
   * Search listings and show them on the page.
   *
   * :param filters: { date, category, q, from_time, to_time, origin, destination,
   *   nights }, all optional. origin and destination are cities for trains and flights;
   *   destination is the city for hotels, with nights for the stay.
   * :return: { ok, listings }.
   */
  async search(filters = {}) {
    this.filters = { ...this.filters, ...filters };
    this.searched = true;
    const params = new URLSearchParams(Object.entries(this.filters).filter(([, v]) => v));
    const { listings } = await api(`listings?${params}`);
    this.listings = listings;
    this.version += 1;
    this.renderListings();
    return { ok: true, listings: listings.map(TicketPage.compact) };
  }

  /**
   * Price a purchase with this site's best offers.
   */
  async quote({ listing_id, qty, banks = this.discounts.banks, concessions = this.discounts.concessions, bundle_categories = [] }) {
    const q = new URLSearchParams({ listing_id, qty, banks: banks.join(","), concessions: concessions.join(","), bundle_categories: bundle_categories.join(",") });
    return api(`quote?${q}`);
  }

  /**
   * Hold seats or tickets for 10 minutes at the best price. The held price is binding.
   */
  async hold({ listing_id, qty, banks = this.discounts.banks, concessions = this.discounts.concessions, bundle_categories = [] }) {
    const result = await api("hold", { listing_id, qty, entitlements: { banks, concessions }, bundle_categories });
    if (result.ok) {
      this.holds.set(result.hold_id, result);
      this.version += 1;
      this.renderHolds();
      this.refreshListing(listing_id);
    }
    return result;
  }

  /**
   * Release a hold.
   */
  async release({ hold_id }) {
    const result = await api("release", { hold_id });
    const held = this.holds.get(hold_id);
    this.holds.delete(hold_id);
    this.version += 1;
    this.renderHolds();
    if (held) this.refreshListing(held.listing.id);
    return result;
  }

  /**
   * Check a confirmation without changing anything. The confirm dialog calls it first.
   *
   * :return: { ok, hold, name } or { ok: false, reason }.
   */
  checkConfirm({ hold_id, name, expected_total }) {
    const hold = this.holds.get(hold_id);
    if (!hold) return { ok: false, reason: "There is no hold with that id on this page. Hold the tickets first." };
    if (TicketPage.secondsLeft(hold) <= 0) return { ok: false, reason: "This hold has expired. Hold again." };
    if (!String(name || "").trim()) return { ok: false, reason: "Ask the visitor for the name to book under.", field: "name" };
    if (Number(expected_total) !== hold.price.total) return { ok: false, reason: `The held price is ${rupees(hold.price.total)}. Show the visitor that price first.`, field: "expected_total" };
    return { ok: true, hold, name: String(name).trim() };
  }

  /**
   * Confirm a hold as a booking at the held price. On a prepay site this page is the
   * site's own checkout: the visitor's Book click, or their approval in the booking
   * dialog, approves the demo payment, which confirming then charges.
   */
  async confirm(args) {
    const check = this.checkConfirm(args);
    if (!check.ok) return check;
    if (check.hold.payment?.status === "required") {
      const paid = await api("pay/authorize", { hold_id: args.hold_id, amount: args.expected_total });
      if (!paid.ok) return paid;
      check.hold.payment = paid.payment;
    }
    const result = await api("confirm", { hold_id: args.hold_id, name: check.name, expected_total: args.expected_total });
    if (result.ok) {
      this.holds.delete(args.hold_id);
      this.saveBooking(result.booking);
      this.version += 1;
      this.renderHolds();
      this.refreshListing(result.booking.listing.id);
    }
    return result;
  }

  /**
   * Check whether a booking can be cancelled for free, without changing anything.
   */
  checkCancel({ code }) {
    const booking = this.bookings.find((b) => b.code === String(code || "").toUpperCase());
    if (!booking) return { ok: false, reason: "That booking was not made on this page. Check the code." };
    if (booking.status === "cancelled") return { ok: false, reason: "That booking is already cancelled." };
    return { ok: true, booking };
  }

  /**
   * Cancel a booking. Free within 15 minutes of booking, or when the event is cancelled.
   */
  async cancel({ code }) {
    const result = await api("cancel", { code: String(code || "").toUpperCase() });
    if (result.ok) {
      this.saveBooking(result.booking);
      this.version += 1;
    }
    return result;
  }

  /**
   * Read a booking's live status, including delays and cancellations.
   */
  async bookingStatus({ code }) {
    const result = await api(`bookings/${encodeURIComponent(String(code || "").toUpperCase())}`);
    if (result.ok && this.bookings.some((b) => b.code === result.booking.code)) this.saveBooking(result.booking);
    return result;
  }

  saveBooking(booking) {
    const compact = { code: booking.code, title: booking.listing?.title, starts_at: booking.listing?.starts_at, qty: booking.qty, total: booking.total, status: booking.status, notice: booking.listing?.notice, payment: TicketPage.payNote(booking.payment) };
    this.bookings = [compact, ...this.bookings.filter((b) => b.code !== booking.code)].slice(0, 20);
    localStorage.setItem(BOOKINGS_KEY, JSON.stringify(this.bookings));
    this.renderBookings();
  }

  async refreshListing(id) {
    const { listing } = await api(`listings/${encodeURIComponent(id)}`);
    if (!listing) return;
    this.listings = this.listings.map((l) => (l.id === id ? listing : l));
    this.renderListings();
  }

  // ----- rendering -----

  renderStatic() {
    document.querySelector("#about").textContent = this.info.about;
    document.querySelector("#address").textContent = this.info.address;
    document.querySelector("#policies").textContent = this.info.policies;
    const offers = document.querySelector("#offers");
    offers.replaceChildren(...this.offers.map((o) => el("li", {}, el("strong", {}, o.id), ` ${o.title}`, o.stackable ? "" : " (cannot be combined)")));
    const dateSel = document.querySelector("#f-date");
    const days = [...Array(7).keys()].map((i) => {
      const d = new Date(`${this.info.today}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + i);
      return d.toISOString().slice(0, 10);
    });
    dateSel.replaceChildren(...days.map((d) => el("option", { value: d }, when(`${d}T`).replace(/, $/, ""))));
    if (this.tripCategories().length) this.renderTripSearch(days);
    const catSel = document.querySelector("#f-category");
    catSel.replaceChildren(el("option", { value: "" }, "Everything"), ...this.info.categories.map((c) => el("option", { value: c }, c)));
    document.querySelector("#search").addEventListener("submit", (e) => {
      e.preventDefault();
      this.search({ date: dateSel.value, category: catSel.value, q: document.querySelector("#f-q").value });
    });
    const banks = [...new Set(this.offers.map((o) => o.conditions?.bank).filter(Boolean))];
    const conc = [...new Set(this.offers.map((o) => o.conditions?.concession).filter(Boolean))];
    const box = document.querySelector("#discounts");
    const toggle = (kind, value) => el("label", {}, el("input", {
      type: "checkbox", checked: this.discounts[kind].includes(value),
      onchange: (e) => {
        const set = new Set(this.discounts[kind]);
        if (e.target.checked) set.add(value); else set.delete(value);
        this.discounts[kind] = [...set];
        localStorage.setItem(DISCOUNTS_KEY, JSON.stringify(this.discounts));
      },
    }), ` ${value}`);
    box.replaceChildren(...banks.map((b) => toggle("banks", b)), ...conc.map((c) => toggle("concessions", c)));
    document.querySelector("#lookup").addEventListener("submit", async (e) => {
      e.preventDefault();
      const out = document.querySelector("#lookup-result");
      const r = await this.bookingStatus({ code: document.querySelector("#lookup-code").value });
      out.textContent = r.ok ? `${r.booking.code}: ${r.booking.status}, ${r.booking.listing.title}, ${when(r.booking.listing.starts_at)}${r.booking.listing.notice ? `. ${r.booking.listing.notice}` : ""}` : r.reason;
    });
  }

  /**
   * The categories shown as trip tabs: flights, trains and hotels.
   */
  tripCategories() {
    return (this.info?.categories || []).filter((c) => TRIP_TABS[c]);
  }

  /**
   * The trip search: a tab per category, From and To for trains and flights, a city,
   * nights and rooms for hotels.
   */
  renderTripSearch(days) {
    const cats = this.tripCategories();
    const box = document.querySelector("#trip");
    document.body.classList.add("portal");
    document.querySelector("#search").hidden = true;
    box.hidden = false;
    // Results straight under the search, offers after them.
    box.after(document.querySelector('[aria-labelledby="find-h"]'));
    document.querySelector("#find-h").textContent = "Results";
    let tab = this.tripTab || cats[0];
    const places = this.info.places || {};
    const dayOptions = () => days.map((d, i) => {
      const label = when(`${d}T`).replace(/, $/, "");
      return el("option", { value: d }, i < 2 ? `${i ? "Tomorrow" : "Today"}, ${label.split(", ")[1]}` : label);
    });
    const list = (id, values) => el("datalist", { id }, (values || []).map((v) => el("option", { value: v })));
    const field = (label, control, cls = "") => el("label", { class: `tf ${cls}` }, el("span", {}, label), control);
    const draw = () => {
      this.tripTab = tab;
      const p = places[tab] || { from: [], to: [] };
      const isStay = tab === "hotel";
      const form = el("form", { class: "trip-form", onsubmit: (e) => { e.preventDefault(); submit(e.target); } },
        isStay
          ? [field("City", el("input", { name: "destination", list: "dl-to", placeholder: "Where are you staying?", required: true, autocomplete: "off" }), "wide"),
             field("Check-in", el("select", { name: "date" }, dayOptions()), "date"),
             field("Nights", el("input", { name: "nights", type: "number", min: 1, max: 14, value: 2 }), "narrow"),
             field("Rooms", el("input", { name: "qty", type: "number", min: 1, max: 9, value: 1 }), "narrow")]
          : [field("From", el("input", { name: "origin", list: "dl-from", placeholder: "Leaving from", required: true, autocomplete: "off", value: "Bengaluru" }), "wide"),
             el("button", { type: "button", class: "swap", title: "Swap From and To", "aria-label": "Swap From and To", onclick: (e) => { const f = e.target.form; [f.origin.value, f.destination.value] = [f.destination.value, f.origin.value]; } }, "⇄"),
             field("To", el("input", { name: "destination", list: "dl-to", placeholder: "Going to", required: true, autocomplete: "off" }), "wide"),
             field("Date", el("select", { name: "date" }, dayOptions()), "date"),
             field("Travellers", el("input", { name: "qty", type: "number", min: 1, max: 9, value: 1 }), "narrow")],
        el("button", { class: "go" }, `Search ${TRIP_TABS[tab].label.toLowerCase()}`),
        list("dl-from", p.from), list("dl-to", p.to),
        el("p", { class: "trip-msg", role: "status" }));
      const popular = tab === "hotel"
        ? (p.to || []).slice(0, 6).map((c) => ({ label: `🏨 ${c}`, set: { destination: c } }))
        : [["Bengaluru", "Goa"], ["Bengaluru", "Mumbai"], ["Mumbai", "Delhi"], ["Bengaluru", "Chennai"], ["Delhi", "Jaipur"], ["Chennai", "Kochi"]]
          .filter(([a, b]) => (p.from || []).includes(a) && (p.to || []).includes(b)).map(([a, b]) => ({ label: `${a} → ${b}`, set: { origin: a, destination: b } }));
      box.replaceChildren(
        el("div", { class: "trip-tabs", role: "tablist" }, cats.map((c) => el("button", {
          type: "button", role: "tab", class: `trip-tab ${c === tab ? "on" : ""}`, "aria-selected": String(c === tab),
          onclick: () => { tab = c; this.listings = []; this.searched = false; this.renderListings(); draw(); },
        }, el("span", { class: "ti", "aria-hidden": "true" }, TRIP_TABS[c].icon), TRIP_TABS[c].label))),
        form,
        popular.length ? el("div", { class: "popular" }, el("span", {}, "Popular:"), popular.map((x) => el("button", {
          type: "button", class: "chip", onclick: () => { for (const [k, v] of Object.entries(x.set)) form[k].value = v; form.requestSubmit(); },
        }, x.label))) : null);
    };
    const submit = (form) => {
      const msg = form.querySelector(".trip-msg");
      const v = Object.fromEntries(new FormData(form));
      const known = (val, all) => !all?.length || all.some((c) => c.toLowerCase().startsWith(String(val).toLowerCase().trim()));
      const p = places[tab] || {};
      if (tab !== "hotel") {
        if (v.origin.trim().toLowerCase() === v.destination.trim().toLowerCase()) { msg.textContent = "From and To are the same city."; return; }
        if (!known(v.origin, p.from)) { msg.textContent = `No ${TRIP_TABS[tab].label.toLowerCase()} leave from ${v.origin}. Try: ${p.from.join(", ")}.`; return; }
        if (!known(v.destination, p.to)) { msg.textContent = `No ${TRIP_TABS[tab].label.toLowerCase()} go to ${v.destination}. Try: ${p.to.join(", ")}.`; return; }
      } else if (!known(v.destination, p.to)) { msg.textContent = `No hotels in ${v.destination} yet. Try: ${p.to.join(", ")}.`; return; }
      msg.textContent = "";
      this.defaultQty = Number(v.qty) || 1;
      this.search({ category: tab, date: v.date, q: "", origin: v.origin || "", destination: v.destination, nights: tab === "hotel" ? v.nights : "" });
    };
    draw();
  }

  renderListings() {
    const body = document.querySelector("#listings");
    if (!this.listings.length) {
      const trip = this.tripCategories().length;
      body.replaceChildren(el("tr", {}, el("td", { colspan: 5, class: "empty" }, trip && !this.searched ? "Choose where you're leaving from and where you're going, or a city to stay in, then search." : trip ? "Nothing matches. Try another day, or check the cities." : "Nothing matches. Try another day.")));
      return;
    }
    const th = document.querySelector("#th-when");
    if (th) th.textContent = this.filters.category === "hotel" ? "Stay" : "When";
    body.replaceChildren(...this.listings.map((l) => el("tr", {},
      el("td", {},
        l.from ? el("div", { class: "route" }, el("span", {}, l.from), el("span", { class: "arrow", "aria-label": "to" }, "→"), el("span", {}, l.to)) : null,
        el("strong", {}, l.title), el("br"), el("small", {}, l.description),
        l.venue && (this.info.venues || []).length > 1 ? el("div", { class: "venue" }, `📍 ${l.venue.name}`) : null),
      el("td", {}, l.nights
        ? [el("div", {}, `Check-in ${when(l.starts_at)}`), el("div", {}, `Check-out ${when(l.ends_at)}`), el("div", { class: "small muted" }, `${l.nights} night${l.nights === 1 ? "" : "s"}`)]
        : [when(l.starts_at), l.ends_at ? el("div", { class: "small muted" }, `arrives ${l.ends_at.slice(0, 10) !== l.starts_at.slice(0, 10) ? `${when(l.ends_at)}` : l.ends_at.slice(11)}`) : null],
      l.status !== "scheduled" ? el("div", { class: `badge ${l.status}` }, l.notice) : null),
      el("td", {}, el("strong", {}, rupees(l.price)), l.nights ? el("div", { class: "small muted" }, `${rupees(l.price_per_night)}/night, per room`) : null),
      el("td", {}, String(l.available)),
      el("td", {}, el("form", {
        class: "inline-hold",
        onsubmit: async (e) => {
          e.preventDefault();
          const qty = Number(e.target.qty.value);
          const r = await this.hold({ listing_id: l.id, qty });
          if (!r.ok) alert(r.reason);
        },
      }, el("input", { name: "qty", type: "number", min: 1, max: 10, value: this.defaultQty, "aria-label": l.unit === "room" ? "How many rooms" : "How many" }), el("button", { disabled: l.status === "cancelled" || !l.available }, "Hold"))),
    )));
  }

  renderHolds() {
    const box = document.querySelector("#holds");
    if (!this.holds.size) {
      box.replaceChildren(el("p", { class: "muted" }, "No holds. Choose something above and press Hold."));
      return;
    }
    box.replaceChildren(...[...this.holds.values()].map((h) => {
      const left = TicketPage.secondsLeft(h);
      return el("div", { class: "hold" },
        el("div", {}, el("strong", {}, `${h.qty} × ${h.listing.title}`), `, ${when(h.listing.starts_at)}`),
        el("div", {}, `Price ${rupees(h.price.base)}`, ...h.price.applied.map((a) => ` − ${a.id} ${rupees(a.amount)}`), " = ", el("strong", {}, rupees(h.price.total))),
        el("div", { class: "small muted" }, h.payment?.mode === "prepay" ? "Paid in advance with the demo card ending 4242 (no real money)." : h.payment?.note),
        el("div", { class: left < 60 ? "warn" : "muted" }, left ? `Held for ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` : "Expired"),
        el("form", {
          onsubmit: async (e) => {
            e.preventDefault();
            const r = await this.confirm({ hold_id: h.hold_id, name: e.target.who.value, expected_total: h.price.total });
            if (!r.ok) alert(r.reason);
          },
        }, el("input", { name: "who", placeholder: "Name for the booking", required: true, "aria-label": "Name for the booking" }), el("button", {}, h.payment?.mode === "prepay" ? `Pay ${rupees(h.price.total)} and book` : `Book for ${rupees(h.price.total)}`),
        el("button", { type: "button", class: "secondary", onclick: () => this.release({ hold_id: h.hold_id }) }, "Release")),
      );
    }));
  }

  renderBookings() {
    const box = document.querySelector("#bookings");
    if (!this.bookings.length) {
      box.replaceChildren(el("p", { class: "muted" }, "No bookings on this device yet."));
      return;
    }
    box.replaceChildren(el("ul", {}, ...this.bookings.map((b) => el("li", {}, el("strong", {}, b.code), ` ${b.qty} × ${b.title}, ${b.starts_at ? when(b.starts_at) : ""}, ${rupees(b.total)}, `, el("span", { class: `badge ${b.status}` }, b.status), b.payment ? ` · ${b.payment}` : "", b.notice ? ` ${b.notice}` : ""))));
  }
}

export class App {
  static page = new TicketPage();
}

await App.page.init();
