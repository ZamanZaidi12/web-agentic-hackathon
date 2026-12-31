// Runs every demo site on its own origin, so they are separate sites, as on the web:
//
//   http://localhost:8100  PlanLock (the coordinator)
//   http://localhost:8101  Lumiere Cinemas
//   http://localhost:8102  Echo Arena
//   http://localhost:8103  Saffron Table
//   http://localhost:8104  ZipRide
//   http://localhost:8105  Velora Travel (flights, trains and hotels)
//
// Each ticket site serves its built static folder (dist/<id>) plus a small JSON API for
// listings, offers, quotes, holds, bookings and status (server/ticket-api.mjs, shared
// with the Vercel function api/ticket.js). Run `npm run build` first.
//
// Usage: node server/ticketd.mjs [--host 127.0.0.1]

import http from "node:http";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TicketStore } from "./ticket-store.mjs";
import { handleTicketApi } from "./ticket-api.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOST = process.argv.includes("--host") ? process.argv[process.argv.indexOf("--host") + 1] : "127.0.0.1";
const PLANLOCK_PORT = 8100;

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
};
const WORKER_CSP = "default-src 'none'; script-src blob:; connect-src 'none'; worker-src 'none'";

function send(res, status, body, headers = {}) {
  const data = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    ...(typeof body === "object" && !Buffer.isBuffer(body) ? { "Content-Type": "application/json; charset=utf-8" } : {}),
    ...headers,
  });
  res.end(data);
}

async function readBody(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 20000) throw new Error("Request too large");
  }
  return raw ? JSON.parse(raw) : {};
}

/**
 * Serve a file from a site folder, refusing paths outside it.
 */
async function serveStatic(res, folder, urlPath) {
  let rel = decodeURIComponent(urlPath);
  if (rel.endsWith("/")) rel += "index.html";
  const file = path.join(folder, rel);
  try {
    const real = await realpath(file);
    const realRoot = await realpath(folder);
    if (!real.startsWith(realRoot + path.sep) && real !== realRoot) return send(res, 403, "Forbidden");
    if (!(await stat(real)).isFile()) return send(res, 404, "Not found");
    const headers = { "Content-Type": TYPES[path.extname(real)] || "application/octet-stream" };
    if (rel.endsWith("runtime/sandbox-worker.js")) headers["Content-Security-Policy"] = WORKER_CSP;
    return send(res, 200, await readFile(real), headers);
  } catch {
    return send(res, 404, "Not found");
  }
}

/**
 * Answer one ticket site's API request through the shared handler, saving the store
 * after a change. Returns null when the path is not part of the API.
 */
async function handleApi(req, res, store, url, origin) {
  let body;
  if (req.method === "POST") {
    try { body = await readBody(req); } catch { body = undefined; }
  }
  const out = handleTicketApi({ method: req.method, pathname: url.pathname, query: Object.fromEntries(url.searchParams), body, store, origin });
  if (!out) return null;
  if (out.write) store.save();
  return send(res, out.status, out.body);
}

async function main() {
  const configs = [];
  for (const f of (await readdir(path.join(ROOT, "sites"))).filter((n) => n.endsWith(".json")).sort()) {
    configs.push(JSON.parse(await readFile(path.join(ROOT, "sites", f), "utf8")));
  }
  // Each site keeps its bookings in data/<id>.json, so restarts keep them.
  // `npm run reset` deletes that folder for a fresh demo.
  const dataDir = path.join(ROOT, "data");
  const servers = [{ id: "planlock", port: PLANLOCK_PORT, store: null }, ...configs.map((c) => ({ id: c.id, port: c.port, store: new TicketStore(c, { file: path.join(dataDir, `${c.id}.json`) }) }))];
  for (const s of servers) {
    const folder = path.join(ROOT, "dist", s.id);
    const origin = `http://localhost:${s.port}`;
    const server = http.createServer(async (req, res) => {
      try {
        if (req.method === "OPTIONS") {
          return send(res, 204, "", {
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
            "Access-Control-Max-Age": "600",
          });
        }
        const url = new URL(req.url, origin);
        if (s.store) {
          const handled = await handleApi(req, res, s.store, url, origin);
          if (handled !== null && handled !== undefined) return;
          if (res.writableEnded) return;
        }
        if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { ok: false, reason: "Method not allowed." });
        return serveStatic(res, folder, url.pathname);
      } catch (error) {
        console.error(error);
        if (!res.headersSent) send(res, 500, { ok: false, reason: "Server error." });
      }
    });
    await new Promise((resolve) => server.listen(s.port, HOST, resolve));
    console.log(`${s.id.padEnd(11)} ${origin}/`);
  }
}

main();
