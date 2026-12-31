// Writes deploy/origins.json and vercel.json for hosting every site on one Vercel project,
// each on its own https://<name>.vercel.app address (separate origins, as the spec needs).
//
//   node deploy/vercel-config.mjs                     # names start with planlock-demo
//   node deploy/vercel-config.mjs --prefix my-plan    # if those names are taken
//
// Then add every address it prints under the project's Settings → Domains on Vercel.
// The build (`node build.mjs --origins deploy/origins.json`) writes these origins into
// PlanLock's partner list, the manifests, the agent cards and the NANDA listings.
//
// vercel.json routes by host name: a ticket site's /.well-known/ticketing.json,
// /status.json and /api/* go to the function api/ticket.js; every other path is that
// site's folder in dist/.

import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const prefix = args.includes("--prefix") ? args[args.indexOf("--prefix") + 1] : "planlock-demo";
if (!/^[a-z0-9][a-z0-9-]*$/.test(prefix)) throw new Error("--prefix takes lower case letters, digits and -.");

// The address name after the prefix, per site id. A site JSON can set "vercel_name".
const NAMES = { cinema: "lumiere", arena: "echo-arena", restaurant: "saffron", cab: "zipride", travel: "velora" };

const configs = [];
for (const f of (await readdir(path.join(ROOT, "sites"))).filter((n) => n.endsWith(".json")).sort()) {
  configs.push(JSON.parse(await readFile(path.join(ROOT, "sites", f), "utf8")));
}
const hosts = { planlock: `${prefix}.vercel.app` };
for (const c of configs) hosts[c.id] = `${prefix}-${c.vercel_name || NAMES[c.id] || c.id}.vercel.app`;
const origins = Object.fromEntries(Object.entries(hosts).map(([id, h]) => [id, `https://${h}`]));

const host = (h) => [{ type: "host", value: h }];
const rewrites = [];
for (const c of configs) {
  const h = hosts[c.id];
  const api = `/api/ticket?site=${c.id}&path=`;
  rewrites.push(
    { source: "/.well-known/ticketing.json", has: host(h), destination: `${api}/.well-known/ticketing.json` },
    { source: "/status.json", has: host(h), destination: `${api}/status.json` },
    { source: "/api/:rest*", has: host(h), destination: `${api}/api/:rest*` },
  );
}
for (const [id, h] of Object.entries(hosts)) {
  rewrites.push({ source: "/", has: host(h), destination: `/${id}/index.html` }, { source: "/:file*", has: host(h), destination: `/${id}/:file*` });
}
// Any other address, such as a preview deployment's, shows PlanLock.
rewrites.push({ source: "/", destination: "/planlock/index.html" }, { source: "/:file*", destination: "/planlock/:file*" });

const vercel = {
  $schema: "https://openapi.vercel.sh/vercel.json",
  buildCommand: "node build.mjs --origins deploy/origins.json",
  outputDirectory: "dist",
  framework: null,
  functions: { "api/ticket.js": { includeFiles: "{sites/*.json,deploy/origins.json}", maxDuration: 10 } },
  rewrites,
  headers: [
    // Other sites read the manifests, network files and agent cards (CORS), and every
    // page and file is fresh, as on the local server.
    { source: "/(.*)", headers: [{ key: "Access-Control-Allow-Origin", value: "*" }, { key: "Cache-Control", value: "no-store" }] },
    // The runtime's sandbox worker runs model-written code: it may load nothing.
    { source: "/(.*)sandbox-worker.js", headers: [{ key: "Content-Security-Policy", value: "default-src 'none'; script-src blob:; connect-src 'none'; worker-src 'none'" }] },
  ],
};

await writeFile(path.join(ROOT, "deploy", "origins.json"), `${JSON.stringify(origins, null, 2)}\n`);
await writeFile(path.join(ROOT, "vercel.json"), `${JSON.stringify(vercel, null, 2)}\n`);
console.log("Wrote deploy/origins.json and vercel.json. Add these domains to the Vercel project (Settings → Domains):");
for (const [id, h] of Object.entries(hosts)) console.log(`  ${h.padEnd(34)} ${id}`);
