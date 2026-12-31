// Builds every site into dist/:
//   dist/<id>/     one ticket site per sites/<id>.json, from the ticket-site/ template
//   dist/planlock/ the PlanLock coordinator, from planlock/
//
// Each output is a conforming open agentic website: agent-manifest.json, a network JSON
// built and validated by the spec repo's own build_network.mjs, the browser runtime,
// a chat with ⚙ AI model settings, and an action bridge for other agent sites.
//
// Each site also gets an A2A Agent Card at /.well-known/agent-card.json, and dist/
// gets nanda-listings.json: what nanda/register.mjs lists in the NANDA Index.
//
// Usage: node build.mjs [--origin-host localhost] [--origins origins.json] [--nanda-prefix planlock-demo]
//   --origins: a JSON file mapping site id (and "planlock") to its public origin, such as
//   {"planlock": "https://planlock.example", "cinema": "https://cinema.example"}. Sites it
//   leaves out use http://<origin-host>:<port>.

import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const VENDOR = path.join(ROOT, "vendor", "agentify-website");
const DIST = path.join(ROOT, "dist");

const TICKET_FILES = ["index.html", "operator.html", "pay.html", "app.js", "site-actions.js", "site.js", "styles.css", "bridge/bridge-actions.js"];
const TICKET_TOOLS = ["get_site_info", "search_listings", "quote", "hold_tickets", "release_hold", "confirm_booking", "booking_status", "cancel_booking"];
const WHAT = { movie: "films and show times", concert: "concerts", sport: "cricket matches", dining: "dinner tables", ride: "city rides", train: "trains", flight: "flights", hotel: "hotel stays" };

function fill(text, vars) {
  return text.replace(/\{\{([A-Z_]+)\}\}/g, (m, k) => (k in vars ? vars[k] : m));
}

/**
 * The manifest, from the skill's template shape.
 */
function manifest({ brand, network, front, description, samples, color, tools, allowedPeers = [], peerNote, tags = [] }) {
  return {
    brand,
    networks: [{ name: network, front_man: front, hocon: `./${network}.network.json`, description, tags: ["agentified-website", ...tags], sample_queries: samples }],
    llm_router: { base_url: "https://api.otari.ai/api/v1", mock: false, byok_router: "https://api.otari.ai/api/v1" },
    allowed_peers: allowedPeers,
    peer_policy: { mode: "closed", deny_origins: [], note: peerNote },
    agent_mcp: { protocol: "nsdeploy-agent-mcp/v1", network, front_man: front, available: false, reason: "This is a static bundle; a public MCP facade requires an application host." },
    theme: { primary: color },
    linking: {
      protocol: "nsdeploy-link/v1",
      exports: [{ network, front_man: front, aliases: [network, front], url: network }],
      imports: [],
      link_updates: { mode: "browser-local" },
    },
    deployment: { mode: "static", self_contained_runtime: true, browser_mock: false, direct_byok: true, direct_mcp_requires_cors: true, public_mcp_facade: false },
    actions: { version: 1, module: "./site-actions.js", bridge: "./bridge/action-bridge.html", agentTools: tools },
  };
}

const PLANLOCK_PORT = 8100;
const VERSION = JSON.parse(await readFile(path.join(ROOT, "package.json"), "utf8")).version;
const arg = (name, fallback) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback);
const HOST = arg("--origin-host", "localhost");
const ORIGINS = process.argv.includes("--origins") ? JSON.parse(await readFile(arg("--origins"), "utf8")) : {};
const NANDA_PREFIX = arg("--nanda-prefix", "planlock-demo");
const MVP_SPEC = "https://github.com/cognizant-ai-labs/agentic-web/blob/main/docs/worldwide_agentic_web_mvp_spec.md";

/** A site's public origin: from --origins, else http://<origin-host>:<port>. */
function originOf(id, port) {
  return (ORIGINS[id] || `http://${HOST}:${port}`).replace(/\/$/, "");
}

/** The site's org_id in the NANDA Index: lower case letters, digits and "-". */
function nandaId(id) {
  return id === "planlock" ? NANDA_PREFIX : `${NANDA_PREFIX}-${id}`;
}

/**
 * An A2A Agent Card (A2A 1.0 field names), for /.well-known/agent-card.json. The MVP spec
 * allows one for A2A interoperability (§3.3), and the NANDA Index lists an agent by its
 * card. The interfaces are the ones the site really serves: its agent network, called the
 * agentic-web way, and for ticket sites the open ticketing REST API. It names no A2A
 * JSON-RPC endpoint, because the sites have none.
 */
function agentCard({ name, description, origin, network, skills, interfaces = [], tags }) {
  return {
    name,
    description,
    version: VERSION,
    supportedInterfaces: [
      { url: `${origin}/${network}`, protocolBinding: "agentic-web-network", protocolVersion: "0.3" },
      ...interfaces,
    ],
    provider: { organization: "PlanLock demo (fictional sites)", url: `${originOf("planlock", PLANLOCK_PORT)}/` },
    documentationUrl: `${origin}/`,
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extensions: [{
        uri: MVP_SPEC,
        description: "An agentic website (MVP Profile 0.3): the manifest names the network, which runs in the visitor's browser on their own model key.",
        required: false,
        params: { manifest: `${origin}/agent-manifest.json`, network: `${origin}/${network}.network.json` },
      }],
    },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: skills.map((k) => ({ ...k, tags: [...(k.tags || []), ...tags] })),
  };
}

/** What nanda/register.mjs sends for one site, from its card. */
function nandaListing(id, card, origin) {
  return {
    site: id,
    org_id: nandaId(id),
    display_name: card.name,
    registry_url: `${origin}/.well-known/agent-card.json`,
    media_type: "application/a2a-agent-card+json",
    description: card.description.slice(0, 1000),
    tags: [...new Set(card.skills.flatMap((k) => k.tags))].slice(0, 20),
    version: VERSION,
    publisher: { displayName: "PlanLock" },
  };
}

async function writeCard(out, card) {
  await mkdir(path.join(out, ".well-known"), { recursive: true });
  await writeFile(path.join(out, ".well-known", "agent-card.json"), `${JSON.stringify(card, null, 2)}\n`);
}

const listings = [];

function buildNetwork(out, network) {
  execFileSync(process.execPath, [path.join(VENDOR, "scripts", "build_network.mjs"), path.join(out, `${network}.hocon`), "--manifest", path.join(out, "agent-manifest.json")], { stdio: "inherit" });
}

async function buildTicketSite(config) {
  const out = path.join(DIST, config.id);
  await rm(out, { recursive: true, force: true });
  await mkdir(path.join(out, "bridge"), { recursive: true });
  await cp(path.join(VENDOR, "runtime"), path.join(out, "runtime"), { recursive: true });
  const what = [...new Set(config.categories.map((c) => WHAT[c]))].join(" and ");
  const samples = config.samples || [
    "What can I book tomorrow evening, and what does it cost for 2?",
    "Which offers can I use as a student paying with a Kaveri Bank card?",
    "Hold 2 for the earliest one tomorrow after 6 pm.",
    "Book my held tickets under the name Asha.",
    "Can I choose exact seat numbers?",
  ];
  const vars = { NAME: config.name, COLOR: config.color, PREFIX: config.prefix, NETWORK: config.network, FRONT: config.front_man, WHAT: what, EXTRA_RULES: config.assistant_rules ? `\n${config.assistant_rules}` : "", SAMPLES: samples.map((s) => JSON.stringify(s)).join(",\n            ") };
  for (const f of TICKET_FILES) {
    const text = await readFile(path.join(ROOT, "ticket-site", f), "utf8");
    await writeFile(path.join(out, f), f.endsWith(".html") ? fill(text, vars) : text);
  }
  await writeFile(path.join(out, `${config.network}.hocon`), fill(await readFile(path.join(ROOT, "ticket-site", "network.hocon.tmpl"), "utf8"), vars));
  await writeFile(path.join(out, "agent-manifest.json"), `${JSON.stringify(manifest({
    brand: `${config.name} Assistant`,
    network: config.network,
    front: config.front_man,
    description: `Find ${what} at ${config.name}, get the best offers, and hold, book or cancel.`,
    samples,
    color: config.color,
    tools: TICKET_TOOLS,
    peerNote: "Calls no partner sites. Shares public reads (listings, offers, quotes) with every site through its action bridge.",
    tags: ["open-ticketing", ...config.categories],
  }), null, 2)}\n`);
  await writeFile(path.join(out, "links.json"), `${JSON.stringify({ version: 1, networks: { [config.network]: {} } }, null, 2)}\n`);
  const origin = originOf(config.id, config.port);
  const card = agentCard({
    name: `${config.name} Assistant`,
    description: `${config.about || `Find ${what} at ${config.name}.`} Search, best-price offers, hold, book and cancel. Fictional demo site.`,
    origin,
    network: config.network,
    tags: ["open-ticketing", "fictional-demo"],
    interfaces: [{ url: `${origin}/.well-known/ticketing.json`, protocolBinding: "open-ticketing-rest", protocolVersion: "0.1" }],
    skills: [
      ...config.categories.map((c) => ({ id: `find-${c}`, name: `Find ${WHAT[c]}`, description: `Search ${WHAT[c]} by day, time${config.venues?.length ? ", place" : ""} and words, with live availability.`, tags: [c] })),
      { id: "best-price", name: "Best price", description: "Prices a purchase with the site's bank, concession and bundle offers, cheapest first.", tags: ["offers"], examples: [samples[1]].filter(Boolean) },
      { id: "hold-and-book", name: "Hold and book", description: "Holds for 10 minutes at a binding price, then books after the visitor confirms.", tags: ["booking"] },
      { id: "booking-status", name: "Booking status", description: "Reads a booking's live status, including delays and cancellations.", tags: ["status"] },
    ],
  });
  await writeCard(out, card);
  listings.push(nandaListing(config.id, card, origin));
  console.log(`\n== ${config.id}: ${config.name}`);
  buildNetwork(out, config.network);
}

async function buildPlanLock(configs) {
  const src = path.join(ROOT, "planlock");
  const out = path.join(DIST, "planlock");
  await rm(out, { recursive: true, force: true });
  await cp(src, out, { recursive: true, filter: (p) => !p.endsWith(".tmpl") });
  await cp(path.join(VENDOR, "runtime"), path.join(out, "runtime"), { recursive: true });
  await cp(path.join(ROOT, "shared"), path.join(out, "shared"), { recursive: true });
  // Layer 1 of discovery: the partner sites PlanLock knows. Anyone can add more by URL.
  const known = configs.map((c) => ({ id: c.id, name: c.name, origin: originOf(c.id, c.port), categories: c.categories, nanda: nandaId(c.id) }));
  await writeFile(path.join(out, "known-sites.json"), `${JSON.stringify({ version: 1, sites: known }, null, 2)}\n`);
  // Each ticket site's own assistant is also a partner network, called the spec's way
  // (consent card, runs on the visitor's model) for questions PlanLock's tools cannot answer.
  const partners = configs.map((c) => ({ url: `${originOf(c.id, c.port)}/${c.network}`, name: `${c.name} assistant`, tool: c.network }));
  const samples = [
    "A movie for 2 tomorrow evening, dinner before it and a ride home after.",
    "Find concert tickets for this week and a ride there.",
    "Fly me from Bengaluru to Goa on Friday with a hotel for 2 nights.",
    "I'm a student with a Kaveri Bank card. What's the cheapest way to see The Monsoon Heist?",
    "Hold my plan and book it under the name Asha.",
    "Is anything in my booked plans delayed?",
    "Can you pick my exact seat numbers?",
  ];
  const vars = {
    SAMPLES: samples.map((s) => JSON.stringify(s)).join(",\n            "),
    LINK_LABELS: partners.map((p) => `${JSON.stringify(p.url)}: ${JSON.stringify(p.name)}`).join(",\n        "),
    PARTNER_TOOLS: partners.map((p) => JSON.stringify(p.url)).join(", "),
    PARTNER_NAMES: partners.map((p) => p.tool).join(", "),
  };
  await writeFile(path.join(out, "planlock.hocon"), fill(await readFile(path.join(src, "planlock.hocon.tmpl"), "utf8"), vars));
  await writeFile(path.join(out, "agent-manifest.json"), `${JSON.stringify(manifest({
    brand: "PlanLock",
    network: "planlock",
    front: "planlock_assistant",
    description: "Plan a night out or a trip across ticket sites, at the best price, booked all or nothing.",
    samples,
    color: "#0f766e",
    tools: ["get_plan", "find_sites", "add_site", "search_listings", "add_to_plan", "drop_from_plan", "set_discounts", "hold_plan", "release_plan", "confirm_plan", "check_bookings"],
    allowedPeers: known.map((k) => k.origin),
    peerNote: "Calls the ticket sites' own assistants, after the visitor agrees on a card. Holds and bookings go through each site's open ticketing API after the visitor allows that site.",
    tags: ["open-ticketing", "coordinator"],
  }), null, 2)}\n`);
  await writeFile(path.join(out, "links.json"), `${JSON.stringify({ version: 1, networks: { planlock: {} } }, null, 2)}\n`);
  const origin = originOf("planlock", PLANLOCK_PORT);
  const card = agentCard({
    name: "PlanLock",
    description: "Plans a night out or a trip across separate ticket sites (movies, concerts, dinner, rides, trains, flights, hotels), at the best price, booked all or nothing, then watches the bookings for delays.",
    origin,
    network: "planlock",
    tags: ["coordinator", "open-ticketing", "fictional-demo"],
    skills: [
      { id: "plan", name: "Plan across sites", description: "Searches every ticket site at once and builds one plan, with travel time between places.", tags: ["planning"], examples: [samples[0], samples[2]] },
      { id: "best-price", name: "Best price", description: "Applies each site's offers, sharing only the discounts that site uses.", tags: ["offers"], examples: [samples[3]] },
      { id: "book-all-or-nothing", name: "Book all or nothing", description: "Holds every item, then books them together; if one site refuses, the rest are released or cancelled.", tags: ["booking"], examples: [samples[4]] },
      { id: "guardian", name: "Guardian", description: "Watches booked plans and reports delays or cancellations that affect later items.", tags: ["monitoring"], examples: [samples[5]] },
    ],
  });
  await writeCard(out, card);
  listings.unshift(nandaListing("planlock", card, origin));
  console.log("\n== planlock");
  buildNetwork(out, "planlock");
}

const configs = [];
for (const f of (await readdir(path.join(ROOT, "sites"))).filter((n) => n.endsWith(".json")).sort()) {
  configs.push(JSON.parse(await readFile(path.join(ROOT, "sites", f), "utf8")));
}
await mkdir(DIST, { recursive: true });
for (const c of configs) await buildTicketSite(c);
if (process.argv.includes("--tickets-only")) process.exit(0);
await buildPlanLock(configs);
await writeFile(path.join(DIST, "nanda-listings.json"), `${JSON.stringify({ version: 1, listings }, null, 2)}\n`);
