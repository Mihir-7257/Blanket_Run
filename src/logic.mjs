// Shared domain logic: seed data, validation, suggestions, at-risk detection.
// Pure functions only — no storage here, so local and AWS behave identically.

export const CATEGORIES = ['blankets', 'jackets', 'sweaters', 'caps'];
export const ACTIVE = ['claimed', 'picked_up'];
export const STALE_MINUTES = 120;

export class ConflictError extends Error {
  constructor(code, message) { super(message); this.code = code; this.status = 409; }
}
export class BadRequest extends Error {
  constructor(message) { super(message); this.code = 'BAD_REQUEST'; this.status = 400; }
}

// Demo data: Delhi collection points and night-shelter areas (approximate coordinates).
export function seedData() {
  return {
    points: [
      { id: 'lajpat', name: 'Lajpat Nagar Gurudwara hall', area: 'Lajpat Nagar', lat: 28.5677, lng: 77.2433,
        stock: { blankets: 40, jackets: 12, sweaters: 25, caps: 30 } },
      { id: 'hauzkhas', name: 'Hauz Khas community centre', area: 'Hauz Khas', lat: 28.5494, lng: 77.2001,
        stock: { blankets: 18, jackets: 22, sweaters: 8, caps: 15 } },
      { id: 'karolbagh', name: 'Karol Bagh RWA office', area: 'Karol Bagh', lat: 28.6519, lng: 77.1909,
        stock: { blankets: 25, jackets: 6, sweaters: 14, caps: 0 } },
      { id: 'mayurvihar', name: 'Mayur Vihar Ph-1 school', area: 'Mayur Vihar', lat: 28.6046, lng: 77.2949,
        stock: { blankets: 10, jackets: 9, sweaters: 20, caps: 12 } },
    ],
    shelters: [
      { id: 'kashmeregate', name: 'Kashmere Gate night shelter', area: 'Kashmere Gate', lat: 28.6675, lng: 77.2280,
        needs: { blankets: 60, jackets: 15, caps: 20 } },
      { id: 'saraikalekhan', name: 'Sarai Kale Khan shelter', area: 'Sarai Kale Khan', lat: 28.5893, lng: 77.2565,
        needs: { blankets: 30, sweaters: 25 } },
      { id: 'nizamuddin', name: 'Nizamuddin shelter', area: 'Nizamuddin', lat: 28.5916, lng: 77.2441,
        needs: { blankets: 20, jackets: 10, sweaters: 10, caps: 15 } },
      { id: 'yamunapushta', name: 'Yamuna Pushta shelter', area: 'Yamuna Pushta', lat: 28.6535, lng: 77.2425,
        needs: { blankets: 45, jackets: 20, sweaters: 15 } },
    ],
  };
}

export function km(a, b) {
  const R = 6371, rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)) * 10) / 10;
}

// ---- validation ----
export function vVolunteer(v) {
  const s = String(v ?? '').trim();
  if (!s || s.length > 40) throw new BadRequest('Enter your name (up to 40 characters) before claiming.');
  return s;
}
export function vQty(q) {
  const n = Number(q);
  if (!Number.isInteger(n) || n < 1 || n > 500) throw new BadRequest('Quantity must be a whole number from 1 to 500.');
  return n;
}
export function vNeeded(q) {
  const n = Number(q);
  if (!Number.isInteger(n) || n < 0 || n > 5000) throw new BadRequest('Need must be a whole number from 0 to 5000.');
  return n;
}
export function vCategory(c) {
  if (!CATEGORIES.includes(c)) throw new BadRequest(`Category must be one of: ${CATEGORIES.join(', ')}.`);
  return c;
}
export function vId(id, label = 'id') {
  const s = String(id ?? '');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(s)) throw new BadRequest(`Invalid ${label}.`);
  return s;
}

// ---- derived view ----
// Adds: suggested runs (greedy nearest-point matching) and at-risk claims
// (claims headed to a shelter whose need dropped below what is already pledged),
// including both full-redirect alternatives and partial split options ("drop X, take Y on").
export function decorate(state) {
  const points = new Map(state.points.map((p) => [p.id, p]));
  const shelters = new Map(state.shelters.map((s) => [s.id, s]));

  // Suggestions on working copies so two suggestions never promise the same stock.
  const stockLeft = new Map(state.points.map((p) => [p.id, { ...p.stock }]));
  // Greedy over every (point, shelter, item) pair, shortest trip first: nearby stock
  // goes to nearby shelters before anything is sent across the city.
  const openLeft = new Map();
  const pairs = [];
  for (const s of state.shelters) {
    for (const [cat, n] of Object.entries(s.needs)) {
      if (n.open <= 0) continue;
      openLeft.set(`${s.id}|${cat}`, n.open);
      for (const p of state.points) if ((p.stock[cat] ?? 0) > 0) pairs.push({ p, s, cat, d: km(p, s) });
    }
  }
  pairs.sort((a, b) => a.d - b.d);
  const suggestions = [];
  for (const { p, s, cat, d } of pairs) {
    const have = stockLeft.get(p.id)[cat], want = openLeft.get(`${s.id}|${cat}`);
    const qty = Math.min(have, want);
    if (qty <= 0) continue;
    stockLeft.get(p.id)[cat] = have - qty;
    openLeft.set(`${s.id}|${cat}`, want - qty);
    suggestions.push({ pointId: p.id, shelterId: s.id, category: cat, qty, km: d });
  }

  // At-risk: per (shelter, category) with open < 0, flag newest active claims until surplus covered.
  const atRisk = {};
  for (const s of state.shelters) {
    for (const [cat, n] of Object.entries(s.needs)) {
      if (n.open >= 0) continue;
      let surplus = -n.open;
      const active = state.claims
        .filter((c) => c.shelterId === s.id && c.category === cat && ACTIVE.includes(c.status))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      for (const c of active) {
        if (surplus <= 0) break;
        const excess = Math.min(surplus, c.qty);
        surplus -= c.qty;
        const alternatives = state.shelters
          .filter((o) => o.id !== s.id && (o.needs[cat]?.open ?? 0) >= c.qty)
          .map((o) => ({ shelterId: o.id, name: o.name, open: o.needs[cat].open, km: km(s, o) }))
          .sort((a, b) => a.km - b.km);
        const splitOptions = excess > 0 && excess < c.qty
          ? state.shelters
              .filter((o) => o.id !== s.id && (o.needs[cat]?.open ?? 0) >= excess)
              .map((o) => ({
                shelterId: o.id,
                name: o.name,
                open: o.needs[cat].open,
                km: km(s, o),
                keepQty: c.qty - excess,
                moveQty: excess,
              }))
              .sort((a, b) => a.km - b.km)
          : [];
        atRisk[c.id] = {
          reason: `${s.name} now needs fewer ${cat} than are on the way.`,
          excess,
          alternatives,
          splitOptions,
        };
      }
    }
  }

  const claims = state.claims
    .map((c) => ({
      ...c,
      km: points.get(c.pointId) && shelters.get(c.shelterId) ? km(points.get(c.pointId), shelters.get(c.shelterId)) : null,
      risk: atRisk[c.id] ?? null,
    }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return { ...state, claims, suggestions: suggestions.slice(0, 20), categories: CATEGORIES };
}

export function newNeed(needed) {
  return { needed, pledged: 0, delivered: 0, open: needed, version: 1 };
}
