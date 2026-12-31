// Best Price: picks the cheapest valid combination of a site's offers.
//
// This is plain code, not the AI. Each ticket site runs it on its own server, so the
// price inside a hold is the site's binding price. PlanLock never trusts a price that
// an agent or a reply text claims.
//
// Offer shape (published by each site at GET /api/offers):
//   { id, title, type: "percent" | "flat", value, max_discount?, stackable,
//     conditions: { bank?, concession?, min_qty?, min_nights?, bundle_category?, listing_ids?, categories? } }

/**
 * Tell whether one offer applies to this purchase.
 *
 * :param offer: The offer.
 * :param ctx: { listing, qty, entitlements: {banks, concessions}, bundleCategories }.
 * :return: True when every condition holds.
 */
export function offerApplies(offer, ctx) {
  const c = offer.conditions || {};
  const ent = ctx.entitlements || {};
  if (c.bank && !(ent.banks || []).includes(c.bank)) return false;
  if (c.concession && !(ent.concessions || []).includes(c.concession)) return false;
  if (c.min_qty && ctx.qty < c.min_qty) return false;
  if (c.min_nights && (ctx.listing.nights || 0) < c.min_nights) return false;
  if (c.bundle_category && !(ctx.bundleCategories || []).includes(c.bundle_category)) return false;
  if (c.listing_ids && !c.listing_ids.includes(ctx.listing.id)) return false;
  if (c.categories && !c.categories.includes(ctx.listing.category)) return false;
  return true;
}

/**
 * Work out how much one offer takes off a base amount.
 *
 * :param offer: The offer.
 * :param base: The amount before this offer, in whole rupees.
 * :return: The discount in whole rupees, never more than base.
 */
export function discountFor(offer, base) {
  let off = offer.type === "percent" ? Math.floor((base * offer.value) / 100) : offer.value;
  if (offer.max_discount) off = Math.min(off, offer.max_discount);
  return Math.max(0, Math.min(off, base));
}

/**
 * Apply a list of offers one after another.
 *
 * :param offers: The offers, in the order to apply them.
 * :param base: The starting amount.
 * :return: { total, applied: [{id, title, amount}] }.
 */
function applyAll(offers, base) {
  let total = base;
  const applied = [];
  for (const offer of offers) {
    const amount = discountFor(offer, total);
    if (amount > 0) {
      applied.push({ id: offer.id, title: offer.title, amount });
      total -= amount;
    }
  }
  return { total, applied };
}

/**
 * Find the best price for one listing.
 *
 * Stackable offers combine with each other. A non-stackable offer is used alone. The
 * result is the cheapest of: all eligible stackable offers together, or any single
 * eligible non-stackable offer.
 *
 * :param listing: The listing, with id, price and category.
 * :param qty: How many.
 * :param offers: The site's offers.
 * :param entitlements: { banks: [...], concessions: [...] } the visitor chose to share.
 * :param bundleCategories: Categories of other items in the same plan.
 * :return: { base, total, savings, applied, considered }.
 */
export function bestPrice(listing, qty, offers, entitlements = {}, bundleCategories = []) {
  const base = listing.price * qty;
  const ctx = { listing, qty, entitlements, bundleCategories };
  const eligible = offers.filter((o) => offerApplies(o, ctx));
  const stackable = eligible.filter((o) => o.stackable)
    // Percent before flat gives the visitor the larger total discount.
    .sort((a, b) => (a.type === b.type ? 0 : a.type === "percent" ? -1 : 1));
  const options = [applyAll(stackable, base)];
  for (const single of eligible.filter((o) => !o.stackable)) {
    options.push(applyAll([single], base));
  }
  const best = options.reduce((a, b) => (b.total < a.total ? b : a));
  return {
    base,
    total: best.total,
    savings: base - best.total,
    applied: best.applied,
    considered: eligible.map((o) => o.id),
  };
}

/**
 * List the entitlements a site's offers could use, so the visitor shares only those.
 *
 * :param offers: The site's public offers.
 * :param entitlements: Everything the visitor saved.
 * :return: The subset of entitlements that some offer on this site mentions.
 */
export function relevantEntitlements(offers, entitlements = {}) {
  const banks = new Set(offers.map((o) => o.conditions?.bank).filter(Boolean));
  const concessions = new Set(offers.map((o) => o.conditions?.concession).filter(Boolean));
  return {
    banks: (entitlements.banks || []).filter((b) => banks.has(b)),
    concessions: (entitlements.concessions || []).filter((c) => concessions.has(c)),
  };
}
