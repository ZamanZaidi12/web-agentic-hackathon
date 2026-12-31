// The five ticket sites' open-ticketing API on Vercel: one function for every site.
//
// vercel.json (made by deploy/vercel-config.mjs) sends each ticket site's
// /.well-known/ticketing.json, /status.json and /api/* here as
// /api/ticket?site=<id>&path=<original path>, with the request's own query kept. The
// function loads that site's state from Redis (server/redis-state.mjs), answers with the
// same handler as the local server (server/ticket-api.mjs), and saves only when nothing
// else saved in between, retrying otherwise.

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { TicketStore } from "../server/ticket-store.mjs";
import { handleTicketApi } from "../server/ticket-api.mjs";
import { MemoryState, RedisState } from "../server/redis-state.mjs";

// vercel.json's includeFiles puts sites/ and deploy/origins.json next to the function.
const ROOT = process.cwd();
const CONFIGS = Object.fromEntries(readdirSync(path.join(ROOT, "sites")).filter((f) => f.endsWith(".json"))
  .map((f) => JSON.parse(readFileSync(path.join(ROOT, "sites", f), "utf8"))).map((c) => [c.id, c]));
const ORIGINS = JSON.parse(readFileSync(path.join(ROOT, "deploy", "origins.json"), "utf8"));
const STATE = RedisState.fromEnv() || new MemoryState();
if (STATE instanceof MemoryState) console.warn("No Redis configured (KV_REST_API_URL and KV_REST_API_TOKEN): holds and bookings last only as long as this instance.");

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "600",
  "Cache-Control": "no-store",
};

const json = (status, body) => new Response(JSON.stringify(body, null, 2), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });

/**
 * Work out the site and original path: from the rewrite's site and path parameters, or
 * else from the host name and the URL's own path.
 */
function target(request) {
  const url = new URL(request.url);
  const host = (request.headers.get("x-forwarded-host") || request.headers.get("host") || url.host).split(",")[0].trim();
  const site = url.searchParams.get("site") || Object.keys(ORIGINS).find((id) => new URL(ORIGINS[id]).host === host);
  const pathname = url.searchParams.get("path") || url.pathname;
  const query = Object.fromEntries(url.searchParams);
  delete query.site;
  delete query.path;
  return { site, pathname: pathname.startsWith("/") ? pathname : `/${pathname}`, query, host };
}

async function handle(request) {
  const { site, pathname, query, host } = target(request);
  const config = CONFIGS[site];
  if (!config) return json(404, { ok: false, reason: "No such ticket site." });
  const origin = (ORIGINS[site] || `https://${host}`).replace(/\/$/, "");
  let body;
  if (request.method === "POST") {
    const text = await request.text();
    if (text.length > 20000) return json(413, { ok: false, reason: "Request too large." });
    try { body = text ? JSON.parse(text) : {}; } catch { body = undefined; }
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { state, version } = await STATE.load(site);
    const store = new TicketStore(config);
    store.fromState(state);
    const out = handleTicketApi({ method: request.method, pathname, query, body, store, origin });
    if (!out) return json(404, { ok: false, reason: "Not found." });
    if (!out.write || await STATE.save(site, version, store.toState())) return json(out.status, out.body);
    // Another request saved first: read its state and try again.
  }
  return json(503, { ok: false, reason: "The site is busy. Try again." });
}

async function safely(request) {
  try {
    return await handle(request);
  } catch (error) {
    console.error(error);
    return json(500, { ok: false, reason: "Server error." });
  }
}

export const GET = safely;
export const POST = safely;
export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}
