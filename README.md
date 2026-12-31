# PlanLock

Movies, concerts, matches, dinners, rides, trains, flights and hotels: one request books every ticket in a
plan across separate agentic websites, at the best price, **all or nothing**, and
Guardian flags what a delay breaks. Built for the Open Agentic Web Challenge on the
[open agentic web spec](https://github.com/cognizant-ai-labs/agentic-web).

All sites, names, banks and offers here are fictional.

## Run it

Node 22 or newer, no dependencies.

```bash
npm run dev
```

Then open http://localhost:8100/ (PlanLock). Bookings are saved in `data/`, so they survive restarts; `npm run reset` clears them for a fresh demo. The ticket sites run on their own origins:

| Site | Address | Sells |
|---|---|---|
| PlanLock | http://localhost:8100/ | the coordinator |
| Lumiere Cinemas | http://localhost:8101/ | movies |
| Echo Arena | http://localhost:8102/ | concerts, cricket |
| Saffron Table | http://localhost:8103/ | dinner tables |
| ZipRide | http://localhost:8104/ | rides |
| Velora Travel | http://localhost:8105/ | flights, trains, hotels |

Each ticket site has an **Operator desk (demo)** page to delay or cancel a listing.
To chat, add your own key in **⚙ AI model settings** (keys stay in your browser; on
localhost the runtime also keeps them in a cookie every local site can read, so use a
key with a low limit).

## AI model through self-hosted Otari (optional)

The chat runs on the visitor's own AI key. To route it through
[Otari](https://github.com/mozilla-ai/otari), Mozilla AI's open-source gateway
(Apache-2.0), run it locally with Docker:

```bash
npm run otari        # start Otari on http://localhost:8000 (config: otari/config.yml)
npm run otari:logs   # first start only: shows the one-time setup link
npm run otari:stop
```

1. Open the setup link from the log and choose your email and password. The link
   carries the master key and is shown once.
2. In Otari's dashboard, add your provider keys under **Hosted providers** (for example
   Groq, Google Gemini or OpenRouter), then create an API key (`tk-...`) under **API keys**.
3. In PlanLock's **⚙ AI model settings**: API key = your `tk-...` key, Provider URL =
   `http://localhost:8000/api/v1`, Model = one from the list (written `provider:model`).

`otari/config.yml` lets the six demo origins call Otari's model endpoints from the
browser (`cors_inference_origins`) and holds no secrets. Otari's data lives in the
`planlock-otari` Docker volume.

## Host it on Vercel

All six sites run on one Vercel project, each on its own `https://<name>.vercel.app`
address. The pages are static files from `dist/`; the ticket sites' API is one serverless
function (`api/ticket.js`), and holds and bookings are kept in Upstash Redis (free plan).

1. Push this folder to a GitHub repository.
2. On vercel.com, **Add New → Project**, import the repository and press **Deploy**.
   `vercel.json` sets the build command and output folder.
3. In the project, open **Storage** (or the Marketplace), add **Upstash for Redis** and
   connect it to the project. Vercel adds `KV_REST_API_URL` and `KV_REST_API_TOKEN` itself.
4. In **Settings → Domains**, add the six addresses from `deploy/origins.json`:
   `planlock-demo.vercel.app` (PlanLock), `planlock-demo-lumiere`, `-echo-arena`,
   `-saffron`, `-zipride` and `-velora` (each `.vercel.app`).
5. Redeploy (**Deployments → ⋯ → Redeploy**), so the function picks up Redis.

If a name is taken, run `npm run vercel:config -- --prefix <another-prefix>`, commit the
new `vercel.json` and `deploy/origins.json`, and add those names instead.

Locally, `npm run dev` still works as before and keeps state in `data/`.

## Agent cards and the NANDA Index

Every site publishes an A2A Agent Card at `/.well-known/agent-card.json`, so other agents
can find what it does. `npm run nanda` checks the cards and shows what would be listed in
the [NANDA Index](https://nandaindex.org), the public registry where agents find and
verify one another. Once the sites are on public https origins
(`node build.mjs --origins origins.json`), `node nanda/register.mjs --send` lists them,
using your NANDA account (set `NANDA_TOKEN`, or `NANDA_EMAIL` and `NANDA_PASSWORD`, in your
own terminal). PlanLock looks every partner site up in the index and shows
"Listed in the NANDA Index" in its site list and consent dialog.

## What is in it

- **Six conforming agentic websites.** Each has `agent-manifest.json`, a network JSON
  built and validated by the spec repo's own `build_network.mjs`, the browser runtime,
  a chat with BYOK settings, and an action bridge. Ticket sites share their public reads
  (listings, offers, quotes) with every site; PlanLock lists each ticket site's assistant
  as a partner network.
- **Open ticketing actions** (`/.well-known/ticketing.json`, RFC 8615 well-known path,
  `open-ticketing/0.1`): search, list_offers, quote, hold, release, confirm, cancel,
  status, plus a public `status.json` feed. Any ticket site can adopt it.
- **Best Price** (`shared/pricing.mjs`): plain code picks the cheapest valid combination
  of a site's offers (bank card, student/senior, quantity, bundle with other plan
  categories). The site prices on its own server, and the held price is binding.
  PlanLock sends each site only the discounts that site's offers use.
- **PlanLock** (`planlock/app.js`): asks before contacting any site; holds every item
  or none; books every item or none, cancelling earlier ones in their free-cancel
  window if a later site refuses; one confirmation dialog for the whole plan.
- **Guardian (in-page, v0)**: checks bookings every 20 seconds while the page is open
  and names the other bookings in the plan a delay affects.

## Layout

```
build.mjs              builds dist/<site> for every site
server/ticketd.mjs     serves every site + the ticket API (in-memory)
server/ticket-store.mjs  listings, holds, bookings, disruptions
shared/pricing.mjs     Best Price
sites/*.json           the five demo ticket sites' data and offers
ticket-site/           template for every ticket site
planlock/              the coordinator site
vendor/agentify-website/  runtime, build scripts and templates from the spec repo (Apache-2.0)
```

## Not done yet

- Guardian repairs (hold a later ride, then one approval) and background checks with
  the tab closed (scheduled checker + Web Push).
- Concessions are self-declared; a verifiable credential would prove them.
