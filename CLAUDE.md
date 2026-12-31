# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

PlanLock, an entry for the Open Agentic Web Challenge (spec: https://github.com/cognizant-ai-labs/agentic-web, MVP Profile 0.3). One coordinator site (PlanLock) books every ticket in a plan across five separate demo ticket sites at the best price, all or nothing. Every site is a conforming "agentic website". All names, banks and offers are fictional on purpose: the challenge forbids third-party trademarks, so never introduce real brands.

## Commands

Node 22+, no npm dependencies, no test suite, no linter.

```bash
npm run dev                         # build all sites, then serve them
npm run build                       # node build.mjs: rebuild dist/ only
npm start                           # serve dist/ + ticket API without rebuilding
node build.mjs --tickets-only       # rebuild only the five ticket sites
node build.mjs --origin-host <host> # origins written into PlanLock's partner list (default localhost)
node build.mjs --origins origins.json # public origins per site id (+ "planlock"), e.g. https hosts; others fall back to http://<host>:<port>
npm run vercel:config               # writes vercel.json + deploy/origins.json (six *.vercel.app hosts; --prefix to rename)
npm run nanda                       # dry run of the NANDA Index listing (nanda/register.mjs); --send needs NANDA_TOKEN or NANDA_EMAIL/NANDA_PASSWORD in the user's own terminal
HOLD_SECONDS=60 npm start           # shorter hold expiry for testing (default 600)
npm run reset                       # delete data/ (saved bookings) for a fresh demo
npm run otari / otari:stop / otari:logs  # self-hosted Otari LLM gateway in Docker on :8000 (otari/config.yml)
```

Ports: PlanLock 8100, cinema 8101, arena 8102, restaurant 8103, cab 8104, travel 8105 (flights, trains and hotels) (`port` in `sites/<id>.json`). Each ticket site saves holds, bookings and disruptions to `data/<id>.json` after every POST and reloads them on start; `npm run reset` clears them. Each ticket site has `operator.html` to delay or cancel listings; the same is available as `POST /api/demo/disrupt`.

Always edit sources, never `dist/` (it is wiped and regenerated). After changing anything under `planlock/`, `ticket-site/`, `sites/` or `shared/`, rebuild; the server only serves `dist/`.

Check a partner network is callable: `node vendor/agentify-website/scripts/check_partner.mjs` (see its usage).

Judges run the challenge's conformance check (`conformance/check_site.mjs` in the spec repo, not vendored here): clone the spec repo and run `node conformance/check_site.mjs http://localhost:8100/ --local-site` per site (8100–8105). It calls actions with made-up values, so run it on a copy, not a server with real demo bookings. Expected: PASS on all six. Two warnings remain on purpose: S2 (http until hosted), and on ticket sites P4 for hold/release, which are reversible writes.

## Architecture

- **`build.mjs`** turns templates into `dist/<id>/` per site: copies files, fills `{{PLACEHOLDERS}}`, copies `vendor/agentify-website/runtime`, writes `agent-manifest.json` and `links.json`, then runs the spec's own `vendor/agentify-website/scripts/build_network.mjs` on the `.hocon` to produce and validate the network JSON. Treat its warnings as failures to fix.
  - Ticket sites: `ticket-site/` template + data from `sites/<id>.json` (items, times, prices, offers, policies). Adding a ticket site = adding a JSON file there.
  - PlanLock: `planlock/` + generated `known-sites.json` (the discovery list) and `planlock.hocon` from `planlock.hocon.tmpl`, with each ticket site's assistant listed as a partner network.
- **`server/ticketd.mjs`** runs one HTTP server per site on 127.0.0.1, serving static `dist/<id>` (CORS `*`) plus, for ticket sites, the open-ticketing REST API (`/.well-known/ticketing.json`, `/status.json`, `/api/listings`, `/api/quote` (GET, so the check sees it as a read; POST still works), `/api/hold`, `/api/confirm`, `/api/cancel`, ...). **`server/ticket-store.mjs`** (`TicketStore`) holds listings, holds, bookings and disruptions; listing ids are `${key}-${YYYYMMDD}-${HHMM}` in IST.
- **`shared/geo.mjs`**: a km grid of the city (areas, `distanceKm`, `travel`). Sites list `venues` with x/y (cinema 3 branches, restaurant 4, arena, station + airport); `items[].venues` picks branches, and an item at several venues gets the venue key in its listing id (`${key}-${venue}-${date}-${time}`). Search takes `near=x,y` (nearest first, adds `km`). PlanLock draws its own SVG map (no map service, no tiles) and shows walk/ride time between plan items, flagging gaps that are too short.
- **Trips and hotels** (Velora Travel, `sites/travel.json`): train/flight items carry `from`/`to` cities and search takes `origin`/`destination`; PlanLock refuses a trip search without both, so the assistant asks. A hotel listing is a whole stay: `nights` is a search param and sits in the id (`${key}-n3-${date}-1400`), price is per room for the stay, and availability counts overlapping stays (`overlaps()` in ticket-store). `/api/info` gives `places` per category; the ticket-site page switches to a tabbed trip search (`renderTripSearch`) when the site has flight/train/hotel. Per-site assistant rules go in `assistant_rules` in the site JSON (filled into `{{EXTRA_RULES}}`). Pricing supports `min_nights`.
- **`shared/pricing.mjs`** (Best Price) is used both server-side and in PlanLock's page: a deterministic optimiser over a site's offers (bank, concession, min_qty, bundle_category, ...). Stackable offers combine; a non-stackable one is used alone; cheapest wins. The server's held price is binding.
- **Page layer**, same shape in `ticket-site/` and `planlock/`: `app.js` holds the logic (`App.page`), `site-actions.js` exposes it as `website_*` tools for the runtime's agent, `site.js` sets the greeting and confirmation dialogs for irreversible actions. Ticket sites also share read-only actions with other sites via `bridge/bridge-actions.js`.
- **PlanLock flow** (`planlock/app.js`): consent dialog before contacting any site, then it calls the sites' REST API directly (not MCP, which would need a consent card per call). `holdPlan` holds in parallel and releases all if any fails. `confirmPlan` verifies every hold, then confirms site by site, cancelling earlier bookings if a later one refuses. Guardian (`checkBookings`) polls status every 20 s and reports affected later items in the same plan. Only the entitlements a site's offers use are sent to that site.
- **Vercel hosting**: one project, six `*.vercel.app` domains. `vercel.json` (generated by `deploy/vercel-config.mjs`, don't hand-edit) routes by host: a ticket site's `/.well-known/ticketing.json`, `/status.json` and `/api/*` → `api/ticket.js?site=<id>&path=...`, everything else → `dist/<id>/`. The build on Vercel is `node build.mjs --origins deploy/origins.json`. `api/ticket.js` and `server/ticketd.mjs` share `server/ticket-api.mjs` (`handleTicketApi`, returns `{status, body, write}`); keep API changes there. On Vercel, state is `TicketStore.toState()/fromState()` in Upstash Redis (`server/redis-state.mjs`, plain REST): each request loads, handles, and saves only if the version is unchanged (Lua compare-and-set), else retries; without Redis env it falls back to per-instance memory. Not verifiable without the user's Vercel login: it was tested with a local simulator of vercel.json routing plus a fake Redis.
- **Agent cards and NANDA**: `build.mjs` writes an A2A 1.0 Agent Card to `/.well-known/agent-card.json` for every site (interfaces: the agent network URL, and for ticket sites the open-ticketing API; no A2A JSON-RPC endpoint exists, so none is claimed) and `dist/nanda-listings.json`, which `nanda/register.mjs` registers in the NANDA Index (org ids `planlock-demo[-<id>]`, `--nanda-prefix` to change; the index needs public https card URLs). PlanLock looks each site up in the index (`checkNanda`: by org id from known-sites.json, else by host search) and shows a badge in the site list and consent dialog; a listing counts only if its URL is on the site's own origin. Local http sites are never looked up.
- **Demo payment** (no real money): `payment.mode` in `sites/<id>.json`. `prepay` sites (cinema, arena, travel): a hold starts with payment `required`; the visitor approves on the site's own `ticket-site/pay.html` (opened by PlanLock's Pay button, never by the agent) → `POST /api/pay/authorize`; confirm refuses until then and captures; release/expiry voids; cancel or a site-cancelled event refunds. `pay_later` sites (restaurant, cab) just book, with a note. PlanLock confirms pay-later items first so a refusal never needs a refund. On a ticket site's own page the booking dialog/click is the approval.

## Spec constraints that bite

- `agent-manifest.json` lives at the site root, not in `.well-known`.
- Action schemas support only: type, properties, required, additionalProperties (must be `false`), items, enum, minimum, maximum, minLength, maxLength, minItems, maxItems, format (`date`/`email`), title, description, default, `x-*`. `pattern` breaks runtime boot.
- `build_network.mjs`: instructions must stay under 5,000 characters (PlanLock's are near the limit), must name every partner tool, and partner URLs must be https unless the host is exactly `localhost`/`127.0.0.1`/`[::1]` (`*.localhost` is rejected, hence port-per-site origins).
- The `partner_rules` text in the hocon templates must stay as the spec template has it.
- Token budget: the runtime resends instructions, every tool definition and all earlier tool results on each model step, and visitors often use free-tier keys with low tokens-per-minute limits. Keep tool descriptions short, and return the lean views in `planlock/site-actions.js` (one line per listing, no descriptions) rather than raw `App.page` results.
- `vendor/agentify-website/` is copied unchanged from the spec repo (Apache-2.0); don't edit it.

## Not built yet

Guardian repairs (hold a later slot, swap on one approval), background checks with the tab closed (scheduled checker + Web Push), the actual Vercel deploy and NANDA listing (need the user's accounts), verifiable credentials for concessions.
