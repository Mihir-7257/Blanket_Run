// Full end-to-end smoke + concurrency verification against local or live AWS.
// Usage: node scripts/verify-live.mjs https://<AppUrl>/
import assert from 'node:assert/strict';

const base = (process.argv[2] ?? 'http://localhost:3210').replace(/\/$/, '');
const expectStore = process.argv[3] ?? null; // optional: 'dynamodb' or 'memory'

async function req(method, path, body) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data };
}

function assertInvariants(state, label) {
  for (const s of state.shelters) {
    for (const [cat, n] of Object.entries(s.needs)) {
      assert.equal(n.open, n.needed - n.pledged - n.delivered, `[${label}] open invariant failed for ${s.id}/${cat}`);
      assert.ok(n.pledged >= 0, `[${label}] negative pledged for ${s.id}/${cat}`);
      assert.ok(n.delivered >= 0, `[${label}] negative delivered for ${s.id}/${cat}`);
    }
  }
  for (const p of state.points) {
    for (const [cat, q] of Object.entries(p.stock)) {
      assert.ok(q >= 0, `[${label}] negative stock for ${p.id}/${cat}`);
    }
  }
}

console.log(`Verifying ${base} ...`);

// 1. Static + favicon + health
const fav = await fetch(`${base}/favicon.ico`);
assert.equal(fav.status, 200, 'favicon should return 200');
const html = await fetch(`${base}/`);
assert.equal(html.status, 200, 'root HTML should return 200');
const h = await req('GET', '/api/health');
assert.equal(h.status, 200);
assert.equal(h.data.ok, true);
if (expectStore) assert.equal(h.data.store, expectStore, `Expected store=${expectStore}, got ${h.data.store}`);
console.log(`1. Health OK (store=${h.data.store}, staleMinutes=${h.data.staleMinutes})`);

// 2. Reset & initial state
assert.equal((await req('POST', '/api/reset')).status, 200);
let s = (await req('GET', '/api/state')).data;
assertInvariants(s, 'initial');
console.log(`2. Reset + initial invariants OK (${s.points.length} points, ${s.shelters.length} shelters)`);

// 3. Idempotent claim retry
const cid = crypto.randomUUID();
const c1 = await req('POST', '/api/claims', { claimId: cid, pointId: 'hauzkhas', shelterId: 'nizamuddin', category: 'jackets', qty: 10, volunteer: 'Asha' });
assert.equal(c1.status, 201);
const c2 = await req('POST', '/api/claims', { claimId: cid, pointId: 'hauzkhas', shelterId: 'nizamuddin', category: 'jackets', qty: 10, volunteer: 'Asha' });
assert.equal(c2.status, 200);
assert.equal(c2.data.duplicate, true);
s = (await req('GET', '/api/state')).data;
assert.equal(s.points.find((p) => p.id === 'hauzkhas').stock.jackets, 12);
assertInvariants(s, 'idempotent claim');
console.log('3. Idempotent claim retry OK');

// 4. Ownership guard + pickup
const badPickup = await req('POST', `/api/claims/${cid}/pickup`, { volunteer: 'Rohan' });
assert.equal(badPickup.status, 409);
assert.equal(badPickup.data.code, 'NOT_YOURS');
assert.equal((await req('POST', `/api/claims/${cid}/pickup`, { volunteer: 'Asha' })).status, 200);
console.log('4. Ownership + pickup OK');

// 5. Need drop mid-route -> at-risk + split option -> atomic split -> idempotent split retry
assert.equal((await req('PUT', '/api/shelters/nizamuddin/needs/jackets', { needed: 4 })).status, 200);
s = (await req('GET', '/api/state')).data;
const flagged = s.claims.find((c) => c.id === cid);
assert.ok(flagged.risk, 'claim should be flagged at risk');
assert.equal(flagged.risk.excess, 6);
assert.ok(flagged.risk.splitOptions.length > 0, 'should offer split option');
const splitTarget = flagged.risk.splitOptions[0];
const splitId = crypto.randomUUID();
const sp1 = await req('POST', `/api/claims/${cid}/split`, { splitId, volunteer: 'Asha', shelterId: splitTarget.shelterId, qty: splitTarget.moveQty });
assert.equal(sp1.status, 201);
const sp2 = await req('POST', `/api/claims/${cid}/split`, { splitId, volunteer: 'Asha', shelterId: splitTarget.shelterId, qty: splitTarget.moveQty });
assert.equal(sp2.status, 200);
assert.equal(sp2.data.duplicate, true);
s = (await req('GET', '/api/state')).data;
assert.equal(s.claims.find((c) => c.id === cid).qty, 4);
assert.equal(s.claims.find((c) => c.id === cid).risk, null);
assert.equal(s.claims.find((c) => c.id === splitId).qty, 6);
assertInvariants(s, 'after split');
console.log(`5. Atomic split + idempotent retry OK (kept 4, moved 6 -> ${splitTarget.shelterId})`);

// 6. Deliver parent (4), double-deliver refused, redirect split (6), release split (6), addStock
assert.equal((await req('POST', `/api/claims/${cid}/deliver`, { volunteer: 'Asha' })).status, 200);
assert.equal((await req('POST', `/api/claims/${cid}/deliver`, { volunteer: 'Asha' })).status, 409);
const altOther = s.shelters.find((x) => x.id !== 'nizamuddin' && x.id !== splitTarget.shelterId && (x.needs.jackets?.open ?? 0) >= 6);
assert.ok(altOther, 'expected another shelter with >= 6 open jackets');
assert.equal((await req('POST', `/api/claims/${splitId}/redirect`, { volunteer: 'Asha', shelterId: altOther.id })).status, 200);
assert.equal((await req('POST', `/api/claims/${splitId}/release`, { volunteer: 'Asha' })).status, 200);
assert.equal((await req('POST', '/api/points/karolbagh/stock', { category: 'caps', qty: 7 })).status, 200);
s = (await req('GET', '/api/state')).data;
assert.equal(s.points.find((p) => p.id === 'hauzkhas').stock.jackets, 18); // 22 - 10 + 6 released
assert.equal(s.points.find((p) => p.id === 'karolbagh').stock.caps, 7);
assertInvariants(s, 'after deliver/redirect/release/addStock');
console.log('6. Deliver, double-deliver guard, redirect, release, addStock OK');

// 7. 10-way concurrent claim race
assert.equal((await req('POST', '/api/reset')).status, 200);
const before = (await req('GET', '/api/state')).data;
const g = before.suggestions[0];
const race = await Promise.all(
  Array.from({ length: 10 }, (_, i) =>
    req('POST', '/api/claims', {
      claimId: crypto.randomUUID(),
      pointId: g.pointId,
      shelterId: g.shelterId,
      category: g.category,
      qty: g.qty,
      volunteer: `Racer ${i + 1}`,
    })
  )
);
const wins = race.filter((r) => r.status === 201).length;
const refs = race.filter((r) => r.status === 409).length;
const errs = race.filter((r) => r.status >= 500).length;
assert.equal(wins, 1, `Expected 1 winner, got ${wins}`);
assert.equal(refs, 9, `Expected 9 409s, got ${refs}`);
assert.equal(errs, 0, `Expected 0 500s, got ${errs}`);
assertInvariants((await req('GET', '/api/state')).data, 'after 10-way race');
console.log('7. 10-way concurrent claim race OK (1 win, 9 clean 409s, 0 errors)');

// 8. Leave board freshly reset for demo
assert.equal((await req('POST', '/api/reset')).status, 200);
console.log('\nALL LIVE VERIFICATION CHECKS PASSED!');
