// A simple city grid for the demo: places are x/y kilometres from the city centre
// (x east, y north). Used by the ticket servers (distance sorting) and PlanLock's page
// (the map and "how far between plan items"). No map service, no real addresses.

/** Neighbourhoods the visitor can pick as "where I am". */
export const AREAS = [
  { key: "mg-road", name: "MG Road", x: 0, y: 0 },
  { key: "lavelle", name: "Lavelle Road", x: -0.8, y: -0.7 },
  { key: "majestic", name: "Majestic", x: -3.2, y: 0.8 },
  { key: "malleshwaram", name: "Malleshwaram", x: -4, y: 3.6 },
  { key: "hebbal", name: "Hebbal", x: 0.6, y: 7.8 },
  { key: "indiranagar", name: "Indiranagar", x: 4.2, y: 0.6 },
  { key: "koramangala", name: "Koramangala", x: 1.8, y: -4.8 },
  { key: "hsr", name: "HSR Layout", x: 4.2, y: -7.6 },
  { key: "jayanagar", name: "Jayanagar", x: -2.6, y: -6.4 },
  { key: "marathahalli", name: "Marathahalli", x: 8.8, y: -1.6 },
  { key: "whitefield", name: "Whitefield", x: 13, y: 1.2 },
];

/** The part of the city the map draws, in km. Places outside are pinned to the edge. */
export const MAP_BOUNDS = { minX: -8, maxX: 15, minY: -10, maxY: 10 };

/**
 * Find an area by key or name, case and spaces ignored.
 *
 * :return: The area, or null.
 */
export function findArea(text) {
  const t = String(text || "").toLowerCase().replace(/[^a-z]/g, "");
  if (!t) return null;
  return AREAS.find((a) => a.key.replace(/-/g, "") === t || a.name.toLowerCase().replace(/[^a-z]/g, "") === t)
    || AREAS.find((a) => a.name.toLowerCase().replace(/[^a-z]/g, "").startsWith(t)) || null;
}

/**
 * Parse "x,y" into a point.
 *
 * :return: { x, y }, or null.
 */
export function parsePoint(text) {
  const m = String(text || "").split(",").map(Number);
  return m.length === 2 && m.every(Number.isFinite) ? { x: m[0], y: m[1] } : null;
}

/** Road distance in km: straight line times 1.3, one decimal. */
export function distanceKm(a, b) {
  if (!a || !b || a.x === undefined || b.x === undefined) return null;
  return Math.round(Math.hypot(a.x - b.x, a.y - b.y) * 1.3 * 10) / 10;
}

/**
 * How to get between two places: walk under 1.5 km, else by road at city speed.
 *
 * :return: { km, minutes, mode: "walk" | "ride", text }, or null.
 */
export function travel(a, b) {
  const km = distanceKm(a, b);
  if (km === null) return null;
  if (km < 0.3) return { km, minutes: 0, mode: "walk", text: "same place" };
  if (km < 1.5) {
    const minutes = Math.max(2, Math.round((km / 4.5) * 60));
    return { km, minutes, mode: "walk", text: `${minutes} min walk` };
  }
  const minutes = Math.round((km / 20) * 60) + 5;
  return { km, minutes, mode: "ride", text: `${km} km, about ${minutes} min by road` };
}
