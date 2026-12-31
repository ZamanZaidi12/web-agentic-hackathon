// Lists PlanLock and the five ticket sites in the NANDA Index (https://nandaindex.org),
// the agent registry where other agents find and verify them. Each listing points at the
// site's A2A Agent Card, /.well-known/agent-card.json, which `npm run build` writes.
//
//   node nanda/register.mjs              # dry run: check the cards, show what would be sent,
//                                        # and whether each site is listed already
//   node nanda/register.mjs --send       # create or update the listings
//   node nanda/register.mjs --send --domain auto
//                                        # list each site under its own host name, which
//                                        # you prove with a DNS TXT record (or give one domain)
//   node nanda/register.mjs --verify-domain   # after adding the TXT records
//
// The index needs public https card URLs, so build with --origins first (see build.mjs).
// --send needs a NANDA Index account with a verified email. Give it in your own terminal,
// never in a file:
//   NANDA_TOKEN=<bearer token>                       or
//   NANDA_EMAIL=<email> NANDA_PASSWORD=<password>    (the script logs in)
//   NANDA_CONTACT_EMAIL=<email>   contact for the listings (default NANDA_EMAIL)
// Without --domain, each listing is "personal": it goes live when you click the link the
// index emails to the contact address.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Errors print as one line, without a stack.
process.on("uncaughtException", (error) => { console.error(`\n${error.message}`); process.exit(1); });

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const API = process.env.NANDA_API || "https://api.nandaindex.org";
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => (flag(name) ? args[args.indexOf(name) + 1] : undefined);

/**
 * Check a card the way the index's own card check does (nanda-index-v2 README): name,
 * description and version; interfaces with url, protocolBinding and protocolVersion;
 * capabilities; input and output modes; skills with id, name, description and tags.
 *
 * :return: The problems found, empty when the card passes.
 */
function cardProblems(card) {
  const problems = [];
  const text = (v) => typeof v === "string" && v.trim() !== "";
  for (const k of ["name", "description", "version"]) if (!text(card[k])) problems.push(`${k} is missing`);
  if (!Array.isArray(card.supportedInterfaces) || !card.supportedInterfaces.length) problems.push("supportedInterfaces is empty");
  for (const i of card.supportedInterfaces || []) {
    for (const k of ["url", "protocolBinding", "protocolVersion"]) if (!text(i[k])) problems.push(`an interface has no ${k}`);
  }
  if (typeof card.capabilities !== "object" || card.capabilities === null) problems.push("capabilities is missing");
  for (const k of ["defaultInputModes", "defaultOutputModes"]) {
    if (!Array.isArray(card[k]) || !card[k].length || !card[k].every(text)) problems.push(`${k} must list modes`);
  }
  if (!Array.isArray(card.skills)) problems.push("skills is missing");
  for (const s of card.skills || []) {
    if (!text(s.id) || !text(s.name) || !text(s.description) || !Array.isArray(s.tags)) problems.push(`skill ${s.id || "?"} needs id, name, description and tags`);
  }
  return problems;
}

async function call(method, url, { token, body } = {}) {
  const response = await fetch(`${API}${url}`, {
    method,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  let data = null;
  try { data = await response.json(); } catch { /* an empty body */ }
  return { status: response.status, data };
}

const reason = (r) => `${r.status} ${r.data?.error || ""}${r.data?.detail ? `: ${r.data.detail}` : ""}`;

async function login() {
  if (process.env.NANDA_TOKEN) return process.env.NANDA_TOKEN;
  const { NANDA_EMAIL: email, NANDA_PASSWORD: password } = process.env;
  if (!email || !password) throw new Error("Set NANDA_TOKEN, or NANDA_EMAIL and NANDA_PASSWORD, in your terminal.");
  const r = await call("POST", "/auth/login", { body: { email, password } });
  if (r.status !== 200) throw new Error(`Login refused: ${reason(r)}`);
  return r.data.token;
}

const { listings } = JSON.parse(await readFile(path.join(ROOT, "dist", "nanda-listings.json"), "utf8"));
const domainOpt = option("--domain");
const domainOf = (l) => (domainOpt === "auto" ? new URL(l.registry_url).hostname : domainOpt);
const domain = domainOpt;
let bad = 0;

console.log(`NANDA Index: ${API}\n`);
for (const l of listings) {
  const card = JSON.parse(await readFile(path.join(ROOT, "dist", l.site, ".well-known", "agent-card.json"), "utf8"));
  const problems = cardProblems(card);
  const https = l.registry_url.startsWith("https://");
  const live = await call("GET", `/api/v1/index/${encodeURIComponent(l.org_id)}`).catch(() => ({ status: 0 }));
  const listed = live.status === 200 ? (live.data?.url === l.registry_url ? "listed ✓" : `listed, but points at ${live.data?.url}`) : "not listed";
  console.log(`${l.org_id.padEnd(24)} ${listed}`);
  console.log(`  card ${l.registry_url}  ${problems.length ? `PROBLEMS: ${problems.join("; ")}` : "card OK"}${https ? "" : "  (not https: the index refuses it)"}`);
  if (problems.length || !https) bad += 1;
}

if (!flag("--send") && !flag("--verify-domain")) {
  console.log(`\nDry run. With --send, each site gets a body like this:\n${JSON.stringify({ ...listings[0], site: undefined, contact_email: "<NANDA_CONTACT_EMAIL>", hosting_path: domain ? "registry" : "personal", ...(domain ? { domain: domainOf(listings[0]) } : {}) }, null, 2)}`);
  if (bad) console.log("\nBuild with public https origins first: node build.mjs --origins origins.json");
  process.exit(0);
}
if (bad) {
  console.error("\nNot sending: fix the cards above first (the index needs public https card URLs).");
  process.exit(1);
}

const token = await login();
if (flag("--verify-domain")) {
  for (const l of listings) {
    const r = await call("POST", `/api/v1/orgs/${l.org_id}/verify-domain`, { token });
    console.log(`${l.org_id}: ${r.status === 200 ? "domain verified, listing live" : reason(r)}`);
  }
  process.exit(0);
}

const contact = process.env.NANDA_CONTACT_EMAIL || process.env.NANDA_EMAIL;
if (!contact) throw new Error("Set NANDA_CONTACT_EMAIL in your terminal.");
for (const l of listings) {
  const { site, org_id, ...fields } = l;
  let r = await call("POST", "/api/v1/orgs", { token, body: { org_id, ...fields, contact_email: contact, hosting_path: domain ? "registry" : "personal", ...(domain ? { domain: domainOf(l) } : {}) } });
  let did = "created";
  if (r.status === 409) {
    // Ours already: update the fields the index lets an owner change.
    const { display_name, registry_url, description, tags, version } = fields;
    r = await call("PUT", `/api/v1/orgs/${org_id}`, { token, body: { display_name, registry_url, description, tags, version, ...(domain ? { domain: domainOf(l) } : {}) } });
    did = "updated";
  }
  if (r.status >= 300) {
    console.log(`${org_id}: refused, ${reason(r)}`);
    continue;
  }
  console.log(`${org_id}: ${did} (status ${r.data?.status || "?"})`);
  if (domain) {
    const c = await call("POST", `/api/v1/orgs/${org_id}/domain-challenge`, { token });
    if (c.status === 200) console.log(`  add DNS ${c.data.record_type} ${c.data.record_name} = "${c.data.record_value}" (until ${c.data.expires_at})`);
    else console.log(`  domain challenge: ${reason(c)}`);
  }
}
console.log(domain
  ? "\nAdd the TXT records, then run: node nanda/register.mjs --verify-domain"
  : "\nEach listing goes live when you click the link the index emails to the contact address.");
