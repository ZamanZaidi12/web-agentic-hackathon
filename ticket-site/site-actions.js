// Registers this ticket site's operations with the agent runtime. Each wraps a method of
// App.page, which the page's own buttons also use.
import { App } from "./app.js";

const ENTITLEMENT_PROPS = {
  banks: {
    type: "array",
    items: { type: "string", maxLength: 40 },
    maxItems: 5,
    description: "Bank or card names the visitor said they will pay with, exactly as an offer names them. Omit to use the discounts saved on this page.",
  },
  concessions: {
    type: "array",
    items: { type: "string", enum: ["student", "senior"] },
    maxItems: 2,
    description: "Concessions the visitor said they qualify for. Omit to use the discounts saved on this page.",
  },
  bundle_categories: {
    type: "array",
    items: { type: "string", enum: ["movie", "concert", "sport", "dining", "ride", "train", "flight", "hotel"] },
    maxItems: 5,
    description: "Categories of other bookings in the visitor's plan, for bundle offers. Omit if none.",
  },
};

class SiteActions {
  static registerActions(actions) {
    actions.register({
      name: "get_site_info",
      description: "Read this site's facts (name, about, address, policies, today's date), its offers, the current search results, this visitor's holds and bookings on this page, and the page's link. Changes nothing. Call it before answering about offers, policies or this visitor's holds or bookings.",
      effect: "read",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: () => App.page.getState(),
    });
    actions.register({
      name: "search_listings",
      description: "Search what can be booked, with live availability and any delay or cancellation notice, and show it on the page. Dates are YYYY-MM-DD within the next 7 days; times are 24-hour HH:MM, India time. Returns listing ids for quote and hold.",
      effect: "read",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          date: { type: "string", format: "date", description: "Day to search, YYYY-MM-DD." },
          category: { type: "string", description: "One of the site's categories, or omit." },
          q: { type: "string", maxLength: 60, description: "Words from a title, such as a film name. Omit to see everything." },
          from_time: { type: "string", minLength: 5, maxLength: 5, description: "Earliest start, HH:MM." },
          to_time: { type: "string", minLength: 5, maxLength: 5, description: "Latest start, HH:MM." },
          origin: { type: "string", maxLength: 40, description: "Trains, flights: city leaving from." },
          destination: { type: "string", maxLength: 40, description: "Trains, flights: city going to. Hotels: the city." },
          nights: { type: "integer", minimum: 1, maximum: 14, description: "Hotels: nights; date is check-in." },
        },
      },
      execute: (args) => App.page.search({ origin: "", destination: "", nights: "", ...args }),
    });
    actions.register({
      name: "quote",
      description: "Get the best price for a listing and quantity, with every offer the visitor qualifies for applied by the site. Changes nothing.",
      effect: "read",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["listing_id", "qty"],
        properties: {
          listing_id: { type: "string", maxLength: 80, description: "A listing id from website_search_listings." },
          qty: { type: "integer", minimum: 1, maximum: 10 },
          ...ENTITLEMENT_PROPS,
        },
      },
      execute: (args) => App.page.quote(args),
    });
    actions.register({
      name: "hold_tickets",
      description: "Hold seats, tickets or hotel rooms for 10 minutes at the best price, so nobody else can take them. Holding is free and releases itself. Returns hold_id and the binding price. Does not book.",
      effect: "write",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["listing_id", "qty"],
        properties: {
          listing_id: { type: "string", maxLength: 80, description: "A listing id from website_search_listings." },
          qty: { type: "integer", minimum: 1, maximum: 10 },
          ...ENTITLEMENT_PROPS,
        },
      },
      execute: (args) => App.page.hold(args),
    });
    actions.register({
      name: "release_hold",
      description: "Release a hold the visitor no longer wants.",
      effect: "write",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["hold_id"],
        properties: { hold_id: { type: "string", maxLength: 20 } },
      },
      execute: (args) => App.page.release(args),
    });
    actions.register({
      name: "confirm_booking",
      description: "Book a held listing at its held price. First ask for the name to book under. Pass the held total exactly as website_hold_tickets returned it. The browser asks the visitor to confirm. On a prepaid site the visitor's approval also pays (demo card). Returns the booking code.",
      effect: "irreversible",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["hold_id", "name", "expected_total"],
        properties: {
          hold_id: { type: "string", maxLength: 20 },
          name: { type: "string", minLength: 1, maxLength: 80, description: "The name the visitor gave for the booking." },
          expected_total: { type: "integer", minimum: 0, description: "The held price total, in rupees." },
        },
      },
      execute: (args) => App.page.confirm(args),
    });
    actions.register({
      name: "booking_status",
      description: "Read a booking's live status by its code, including delays and cancellations by the site.",
      effect: "read",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["code"],
        properties: { code: { type: "string", maxLength: 20 } },
      },
      execute: (args) => App.page.bookingStatus(args),
    });
    actions.register({
      name: "cancel_booking",
      description: "Cancel a booking made on this page. Free within 15 minutes of booking or when the site cancelled the event; otherwise the site refuses with its policy. The browser asks the visitor to confirm.",
      effect: "irreversible",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["code"],
        properties: { code: { type: "string", maxLength: 20 } },
      },
      execute: (args) => App.page.cancel(args),
    });
  }
}

export const registerActions = SiteActions.registerActions;
