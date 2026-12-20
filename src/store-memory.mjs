// In-memory store for local runs and tests. Each mutating method does its checks and
// writes in one synchronous block after an await, which mirrors a DynamoDB
// TransactWriteItems call: all conditions pass and every write lands, or nothing changes.
import { ConflictError, seedData, newNeed, ACTIVE } from './logic.mjs';

const jitter = () => new Promise((r) => setTimeout(r, 20 + Math.random() * 60)); // simulate network

export function createMemoryStore() {
  let db;
  const log = (text) => { db.log.unshift({ at: new Date().toISOString(), text }); db.log.length = Math.min(db.log.length, 50); };

  function load(seed) {
    db = { points: new Map(), shelters: new Map(), claims: new Map(), log: [] };
    for (const p of seed.points) db.points.set(p.id, structuredClone(p));
    for (const s of seed.shelters) {
      const needs = {};
      for (const [cat, n] of Object.entries(s.needs)) needs[cat] = newNeed(n);
      db.shelters.set(s.id, { ...structuredClone(s), needs });
    }
    log('Board reset with demo data.');
  }
  load(seedData());

  const getClaim = (id) => {
    const c = db.claims.get(id);
    if (!c) throw new ConflictError('NO_CLAIM', 'That claim no longer exists.');
    return c;
  };
  const touch = (c, patch) => Object.assign(c, patch, { updatedAt: new Date().toISOString() });

  return {
    kind: 'memory',
    async reset() { await jitter(); load(seedData()); },

    async getState() {
      await jitter();
      return structuredClone({
        points: [...db.points.values()],
        shelters: [...db.shelters.values()],
        claims: [...db.claims.values()],
        log: db.log.slice(0, 30),
      });
    },

    async claim({ claimId, pointId, shelterId, category, qty, volunteer }) {
      await jitter();
      const dup = db.claims.get(claimId);
      if (dup) return { claim: structuredClone(dup), duplicate: true };
      const point = db.points.get(pointId), shelter = db.shelters.get(shelterId);
      const have = point?.stock[category] ?? 0;
      const need = shelter?.needs[category];
      if (have < qty) throw new ConflictError('STOCK_GONE', `Someone got there first: only ${have} ${category} left at ${point?.name ?? 'that point'}.`);
      if (!need || need.open < qty) throw new ConflictError('NEED_COVERED', `${shelter?.name ?? 'That shelter'} only needs ${Math.max(need?.open ?? 0, 0)} more ${category}.`);
      point.stock[category] = have - qty;
      need.open -= qty; need.pledged += qty; need.version++;
      const now = new Date().toISOString();
      const claim = { id: claimId, pointId, shelterId, category, qty, volunteer, status: 'claimed', createdAt: now, updatedAt: now };
      db.claims.set(claimId, claim);
      log(`${volunteer} claimed ${qty} ${category}: ${point.name} → ${shelter.name}.`);
      return { claim: structuredClone(claim) };
    },

    async pickup(claimId, volunteer) {
      await jitter();
      const c = getClaim(claimId);
      if (c.status !== 'claimed') throw new ConflictError('STALE_CLAIM', `This run is already ${c.status.replace('_', ' ')}.`);
      if (c.volunteer !== volunteer) throw new ConflictError('NOT_YOURS', `This run belongs to ${c.volunteer}.`);
      touch(c, { status: 'picked_up' });
      log(`${volunteer} picked up ${c.qty} ${c.category} from ${db.points.get(c.pointId).name}.`);
      return { claim: structuredClone(c) };
    },

    async deliver(claimId, volunteer) {
      await jitter();
      const c = getClaim(claimId);
      if (!ACTIVE.includes(c.status)) throw new ConflictError('STALE_CLAIM', `This run is already ${c.status}.`);
      if (c.volunteer !== volunteer) throw new ConflictError('NOT_YOURS', `This run belongs to ${c.volunteer}.`);
      const need = db.shelters.get(c.shelterId).needs[c.category];
      if (!need || need.pledged < c.qty) throw new ConflictError('STALE_CLAIM', 'This run changed while you were acting on it. Refresh and try again.');
      need.pledged -= c.qty; need.delivered += c.qty; need.version++;
      touch(c, { status: 'delivered' });
      log(`${volunteer} delivered ${c.qty} ${c.category} to ${db.shelters.get(c.shelterId).name}.`);
      return { claim: structuredClone(c) };
    },

    async release(claimId, volunteer) {
      await jitter();
      const c = getClaim(claimId);
      if (!ACTIVE.includes(c.status)) throw new ConflictError('STALE_CLAIM', `This run is already ${c.status}.`);
      if (c.volunteer !== volunteer) throw new ConflictError('NOT_YOURS', `This run belongs to ${c.volunteer}.`);
      const need = db.shelters.get(c.shelterId).needs[c.category];
      if (!need || need.pledged < c.qty) throw new ConflictError('STALE_CLAIM', 'This run changed while you were acting on it. Refresh and try again.');
      need.open += c.qty; need.pledged -= c.qty; need.version++;
      db.points.get(c.pointId).stock[c.category] += c.qty;
      touch(c, { status: 'released' });
      log(`${volunteer} released ${c.qty} ${c.category} back to ${db.points.get(c.pointId).name}.`);
      return { claim: structuredClone(c) };
    },

    async redirect(claimId, volunteer, toShelterId) {
      await jitter();
      const c = getClaim(claimId);
      if (!ACTIVE.includes(c.status)) throw new ConflictError('STALE_CLAIM', `This run is already ${c.status}.`);
      if (c.volunteer !== volunteer) throw new ConflictError('NOT_YOURS', `This run belongs to ${c.volunteer}.`);
      if (toShelterId === c.shelterId) throw new ConflictError('SAME_SHELTER', 'The run is already going there.');
      const to = db.shelters.get(toShelterId);
      if (!to) throw new ConflictError('NO_SHELTER', 'Unknown shelter.');
      const toNeed = to.needs[c.category];
      if (!toNeed || toNeed.open < c.qty) throw new ConflictError('NEED_COVERED', `${to.name} only needs ${Math.max(toNeed?.open ?? 0, 0)} more ${c.category}.`);
      const fromNeed = db.shelters.get(c.shelterId).needs[c.category];
      if (!fromNeed || fromNeed.pledged < c.qty) throw new ConflictError('STALE_CLAIM', 'This run changed while you were acting on it. Refresh and try again.');
      fromNeed.open += c.qty; fromNeed.pledged -= c.qty; fromNeed.version++;
      toNeed.open -= c.qty; toNeed.pledged += c.qty; toNeed.version++;
      const from = db.shelters.get(c.shelterId).name;
      touch(c, { shelterId: toShelterId });
      log(`${volunteer} redirected ${c.qty} ${c.category} from ${from} to ${to.name}.`);
      return { claim: structuredClone(c) };
    },

    async split(claimId, newClaimId, volunteer, toShelterId, moveQty) {
      await jitter();
      if (claimId === newClaimId) throw new ConflictError('INVALID_SPLIT', 'Split claim id must differ from original.');
      const dup = db.claims.get(newClaimId);
      if (dup) {
        const parent = db.claims.get(claimId);
        return { claim: parent ? structuredClone(parent) : null, splitClaim: structuredClone(dup), duplicate: true };
      }
      const c = getClaim(claimId);
      if (!ACTIVE.includes(c.status)) throw new ConflictError('STALE_CLAIM', `This run is already ${c.status}.`);
      if (c.volunteer !== volunteer) throw new ConflictError('NOT_YOURS', `This run belongs to ${c.volunteer}.`);
      if (toShelterId === c.shelterId) throw new ConflictError('SAME_SHELTER', 'Choose a different shelter for the split portion.');
      if (!Number.isInteger(moveQty) || moveQty < 1 || moveQty >= c.qty) {
        throw new ConflictError('INVALID_SPLIT', `Split quantity must be between 1 and ${c.qty - 1}.`);
      }
      const to = db.shelters.get(toShelterId);
      if (!to) throw new ConflictError('NO_SHELTER', 'Unknown shelter.');
      const toNeed = to.needs[c.category];
      if (!toNeed || toNeed.open < moveQty) throw new ConflictError('NEED_COVERED', `${to.name} only needs ${Math.max(toNeed?.open ?? 0, 0)} more ${c.category}.`);
      const fromNeed = db.shelters.get(c.shelterId).needs[c.category];
      if (!fromNeed || fromNeed.pledged < moveQty) throw new ConflictError('STALE_CLAIM', 'This run changed while you were acting on it. Refresh and try again.');

      const origQty = c.qty;
      const keepQty = origQty - moveQty;
      const from = db.shelters.get(c.shelterId).name;
      const now = new Date().toISOString();
      c.qty = keepQty;
      c.updatedAt = now;
      const splitClaim = {
        id: newClaimId,
        pointId: c.pointId,
        shelterId: toShelterId,
        category: c.category,
        qty: moveQty,
        volunteer: c.volunteer,
        status: c.status,
        splitFrom: c.id,
        createdAt: now,
        updatedAt: now,
      };
      db.claims.set(newClaimId, splitClaim);
      fromNeed.open += moveQty; fromNeed.pledged -= moveQty; fromNeed.version++;
      toNeed.open -= moveQty; toNeed.pledged += moveQty; toNeed.version++;
      log(`${volunteer} split ${origQty} ${c.category}: keeping ${keepQty} for ${from}, sending ${moveQty} to ${to.name}.`);
      return { claim: structuredClone(c), splitClaim: structuredClone(splitClaim) };
    },

    // Mirrors the EventBridge SweepFunction: strictly releases unpicked 'claimed' runs older than cutoffIso.
    async releaseStale(cutoffIso) {
      await jitter();
      const stale = [...db.claims.values()].filter((c) => c.status === 'claimed' && c.createdAt < cutoffIso);
      const releasedIds = [];
      for (const c of stale) {
        if (c.status !== 'claimed') continue; // guard against concurrent pickup
        const need = db.shelters.get(c.shelterId)?.needs[c.category];
        const point = db.points.get(c.pointId);
        if (!need || !point || need.pledged < c.qty) continue;
        need.open += c.qty; need.pledged -= c.qty; need.version++;
        point.stock[c.category] = (point.stock[c.category] ?? 0) + c.qty;
        touch(c, { status: 'released', autoReleased: true });
        releasedIds.push(c.id);
        log(`Auto-released ${c.qty} ${c.category} held by ${c.volunteer} (unpicked past cutoff) back to ${point.name}.`);
      }
      return { releasedCount: releasedIds.length, releasedIds };
    },

    async setNeed(shelterId, category, needed) {
      await jitter();
      const s = db.shelters.get(shelterId);
      if (!s) throw new ConflictError('NO_SHELTER', 'Unknown shelter.');
      const n = s.needs[category] ?? (s.needs[category] = newNeed(0));
      n.needed = needed; n.open = needed - n.pledged - n.delivered; n.version++;
      log(`${s.name} updated its ${category} need to ${needed}.`);
      return { need: structuredClone(n) };
    },

    async addStock(pointId, category, qty) {
      await jitter();
      const p = db.points.get(pointId);
      if (!p) throw new ConflictError('NO_POINT', 'Unknown collection point.');
      p.stock[category] = (p.stock[category] ?? 0) + qty;
      log(`${qty} ${category} donated at ${p.name}.`);
      return { qty: p.stock[category] };
    },
  };
}
