// node --test   (runs against the in-memory store, which mirrors the DynamoDB conditions, plus handler integration tests)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../src/store-memory.mjs';
import { decorate } from '../src/logic.mjs';
import { handler } from '../src/handler.mjs';

const claim = (store, over = {}) => store.claim({
  claimId: Math.random().toString(36).slice(2), pointId: 'karolbagh', shelterId: 'kashmeregate',
  category: 'jackets', qty: 6, volunteer: 'Asha', ...over,
});

function assertConserved(state, initialTotals, label) {
  const byCat = {};
  for (const p of state.points) {
    for (const [cat, q] of Object.entries(p.stock)) {
      assert.ok(q >= 0, `[${label}] negative stock ${p.id}/${cat}`);
      byCat[cat] = (byCat[cat] ?? 0) + q;
    }
  }
  for (const s of state.shelters) {
    for (const [cat, n] of Object.entries(s.needs)) {
      assert.equal(n.open, n.needed - n.pledged - n.delivered, `[${label}] open invariant failed for ${s.id}/${cat}`);
      assert.ok(n.pledged >= 0 && n.delivered >= 0, `[${label}] negative pledged/delivered for ${s.id}/${cat}`);
      byCat[cat] = (byCat[cat] ?? 0) + n.pledged + n.delivered;
    }
  }
  assert.deepEqual(byCat, initialTotals, `[${label}] total items not conserved`);
}

function totalsOf(state) {
  const byCat = {};
  for (const p of state.points) for (const [cat, q] of Object.entries(p.stock)) byCat[cat] = (byCat[cat] ?? 0) + q;
  for (const s of state.shelters) for (const [cat, n] of Object.entries(s.needs)) byCat[cat] = (byCat[cat] ?? 0) + n.pledged + n.delivered;
  return byCat;
}

test('two volunteers claiming the last bundle at once: exactly one wins', async () => {
  const store = createMemoryStore(); // Karol Bagh has exactly 6 jackets
  const r = await Promise.allSettled([claim(store, { volunteer: 'Asha' }), claim(store, { volunteer: 'Rohan' })]);
  assert.equal(r.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(r.find((x) => x.status === 'rejected').reason.code, 'STOCK_GONE');
  const s = await store.getState();
  assert.equal(s.points.find((p) => p.id === 'karolbagh').stock.jackets, 0);
  assert.equal(s.shelters.find((x) => x.id === 'kashmeregate').needs.jackets.pledged, 6);
});

test('ten volunteers claiming the same bundle simultaneously: exactly one wins', async () => {
  const store = createMemoryStore();
  const base = totalsOf(await store.getState());
  const r = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => claim(store, { volunteer: `V${i + 1}` })));
  assert.equal(r.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(r.filter((x) => x.status === 'rejected' && x.reason.code === 'STOCK_GONE').length, 9);
  assertConserved(await store.getState(), base, '10-way race');
});

test('a retried request (same claimId) does not take stock twice', async () => {
  const store = createMemoryStore();
  const a = await claim(store, { claimId: 'same', qty: 3 });
  const b = await claim(store, { claimId: 'same', qty: 3 });
  assert.equal(b.duplicate, true);
  assert.equal(a.claim.id, b.claim.id);
  assert.equal((await store.getState()).points.find((p) => p.id === 'karolbagh').stock.jackets, 3);
});

test('cannot pledge more than a shelter asked for', async () => {
  const store = createMemoryStore(); // Nizamuddin needs 10 jackets
  await assert.rejects(claim(store, { pointId: 'hauzkhas', shelterId: 'nizamuddin', qty: 11 }), { code: 'NEED_COVERED' });
});

test('need drops mid-route: claim is flagged and can be redirected', async () => {
  const store = createMemoryStore();
  const { claim: c } = await claim(store, { pointId: 'hauzkhas', shelterId: 'nizamuddin', qty: 10 });
  await store.pickup(c.id, 'Asha');
  await store.setNeed('nizamuddin', 'jackets', 4); // another group dropped some off
  let view = decorate(await store.getState());
  const flagged = view.claims.find((x) => x.id === c.id);
  assert.ok(flagged.risk, 'claim should be at risk');
  const alt = flagged.risk.alternatives[0];
  assert.ok(alt.open >= 10);
  await store.redirect(c.id, 'Asha', alt.shelterId);
  view = decorate(await store.getState());
  assert.equal(view.claims.find((x) => x.id === c.id).risk, null);
  assert.equal(view.shelters.find((s) => s.id === 'nizamuddin').needs.jackets.open, 4);
});

test('need drops mid-route: atomic split keeps needed portion and sends surplus on', async () => {
  const store = createMemoryStore();
  const base = totalsOf(await store.getState());
  const { claim: c } = await claim(store, { pointId: 'hauzkhas', shelterId: 'nizamuddin', qty: 10 });
  await store.pickup(c.id, 'Asha');
  await store.setNeed('nizamuddin', 'jackets', 4);

  const view1 = decorate(await store.getState());
  const flagged = view1.claims.find((x) => x.id === c.id);
  assert.equal(flagged.risk.excess, 6);
  const opt = flagged.risk.splitOptions[0];
  assert.equal(opt.keepQty, 4);
  assert.equal(opt.moveQty, 6);

  const sp = await store.split(c.id, 'split_1', 'Asha', opt.shelterId, opt.moveQty);
  assert.equal(sp.claim.qty, 4);
  assert.equal(sp.splitClaim.qty, 6);
  assert.equal(sp.splitClaim.status, 'picked_up'); // preserves picked_up state
  assert.equal(sp.splitClaim.splitFrom, c.id);

  // Idempotent retry on same splitId does not split twice
  const spDup = await store.split(c.id, 'split_1', 'Asha', opt.shelterId, opt.moveQty);
  assert.equal(spDup.duplicate, true);
  assert.equal(spDup.claim.qty, 4);

  const view2 = decorate(await store.getState());
  assert.equal(view2.claims.find((x) => x.id === c.id).risk, null);
  assert.equal(view2.shelters.find((s) => s.id === 'nizamuddin').needs.jackets.open, 0);
  assert.equal(view2.shelters.find((s) => s.id === 'nizamuddin').needs.jackets.pledged, 4);
  assertConserved(view2, base, 'after atomic split');
});

test('split rejects invalid qty, same shelter, unknown shelter, wrong owner, and over-pledge', async () => {
  const store = createMemoryStore();
  const { claim: c } = await claim(store, { pointId: 'hauzkhas', shelterId: 'nizamuddin', qty: 6 });
  await assert.rejects(store.split(c.id, 's1', 'Rohan', 'kashmeregate', 2), { code: 'NOT_YOURS' });
  await assert.rejects(store.split(c.id, 's2', 'Asha', 'nizamuddin', 2), { code: 'SAME_SHELTER' });
  await assert.rejects(store.split(c.id, 's3', 'Asha', 'ghost', 2), { code: 'NO_SHELTER' });
  await assert.rejects(store.split(c.id, 's4', 'Asha', 'kashmeregate', 6), { code: 'INVALID_SPLIT' });
  await assert.rejects(store.split(c.id, 's5', 'Asha', 'kashmeregate', 0), { code: 'INVALID_SPLIT' });
  await assert.rejects(store.split(c.id, c.id, 'Asha', 'kashmeregate', 2), { code: 'INVALID_SPLIT' });
  await store.setNeed('kashmeregate', 'jackets', 1);
  await assert.rejects(store.split(c.id, 's6', 'Asha', 'kashmeregate', 2), { code: 'NEED_COVERED' });
});

test('concurrent split and deliver: exactly one mutates cleanly and conserves stock', async () => {
  const store = createMemoryStore();
  const base = totalsOf(await store.getState());
  const { claim: c } = await claim(store, { pointId: 'hauzkhas', shelterId: 'nizamuddin', qty: 10 });
  const r = await Promise.allSettled([
    store.deliver(c.id, 'Asha'),
    store.split(c.id, 'sp_race', 'Asha', 'yamunapushta', 4),
  ]);
  const s = await store.getState();
  assertConserved(s, base, 'split vs deliver race');
  if (r[0].status === 'fulfilled' && r[1].status === 'rejected') {
    assert.equal(r[1].reason.code, 'STALE_CLAIM');
  } else {
    assert.equal(r[0].status, 'fulfilled');
    assert.equal(r[1].status, 'fulfilled');
  }
});

test('release returns stock and reopens the need; delivered counts once', async () => {
  const store = createMemoryStore();
  const { claim: a } = await claim(store, { qty: 4 });
  await store.release(a.id, 'Asha');
  let s = await store.getState();
  assert.equal(s.points.find((p) => p.id === 'karolbagh').stock.jackets, 6);
  assert.equal(s.shelters.find((x) => x.id === 'kashmeregate').needs.jackets.open, 15);
  const { claim: b } = await claim(store, { qty: 6 });
  await store.deliver(b.id, 'Asha');
  await assert.rejects(store.deliver(b.id, 'Asha'), { code: 'STALE_CLAIM' });
  await assert.rejects(store.release(b.id, 'Asha'), { code: 'STALE_CLAIM' });
  await assert.rejects(store.pickup(b.id, 'Asha'), { code: 'STALE_CLAIM' });
  s = await store.getState();
  const n = s.shelters.find((x) => x.id === 'kashmeregate').needs.jackets;
  assert.deepEqual([n.delivered, n.pledged, n.open], [6, 0, 9]);
});

test('only the claimer can act on a run', async () => {
  const store = createMemoryStore();
  const { claim: c } = await claim(store);
  await assert.rejects(store.pickup(c.id, 'Rohan'), { code: 'NOT_YOURS' });
  await assert.rejects(store.deliver(c.id, 'Rohan'), { code: 'NOT_YOURS' });
  await assert.rejects(store.release(c.id, 'Rohan'), { code: 'NOT_YOURS' });
  await assert.rejects(store.redirect(c.id, 'Rohan', 'nizamuddin'), { code: 'NOT_YOURS' });
});

test('redirect rejects same shelter, unknown shelter, and insufficient open need', async () => {
  const store = createMemoryStore();
  const { claim: c } = await claim(store, { pointId: 'hauzkhas', shelterId: 'nizamuddin', qty: 10 });
  await assert.rejects(store.redirect(c.id, 'Asha', 'nizamuddin'), { code: 'SAME_SHELTER' });
  await assert.rejects(store.redirect(c.id, 'Asha', 'nowhere'), { code: 'NO_SHELTER' });
  await store.setNeed('kashmeregate', 'jackets', 5);
  await assert.rejects(store.redirect(c.id, 'Asha', 'kashmeregate'), { code: 'NEED_COVERED' });
});

test('EventBridge stale-claim sweep releases old unpicked claims and leaves picked_up and fresh claims intact', async () => {
  const store = createMemoryStore();
  const base = totalsOf(await store.getState());
  const { claim: oldClaim } = await claim(store, { qty: 3, volunteer: 'Asha' });
  const { claim: pickedClaim } = await claim(store, { qty: 2, volunteer: 'Rohan' });
  await store.pickup(pickedClaim.id, 'Rohan');

  // Cutoff in the past releases nothing
  const none = await store.releaseStale('2020-01-01T00:00:00.000Z');
  assert.equal(none.releasedCount, 0);

  // Cutoff in the future releases only unpicked 'claimed' runs
  const done = await store.releaseStale('2099-01-01T00:00:00.000Z');
  assert.deepEqual(done.releasedIds, [oldClaim.id]);
  const s = await store.getState();
  assert.equal(s.claims.find((x) => x.id === oldClaim.id).status, 'released');
  assert.equal(s.claims.find((x) => x.id === oldClaim.id).autoReleased, true);
  assert.equal(s.claims.find((x) => x.id === pickedClaim.id).status, 'picked_up');
  assert.equal(s.points.find((p) => p.id === 'karolbagh').stock.jackets, 4); // 6 - 3 - 2 + 3
  assertConserved(s, base, 'after stale sweep');
});

test('stale-claim sweep racing with pickup never releases a picked-up bundle', async () => {
  const store = createMemoryStore();
  const base = totalsOf(await store.getState());
  const { claim: c } = await claim(store, { qty: 4, volunteer: 'Asha' });
  const [pickRes, sweepRes] = await Promise.allSettled([
    store.pickup(c.id, 'Asha'),
    store.releaseStale('2099-01-01T00:00:00.000Z'),
  ]);
  const s = await store.getState();
  const final = s.claims.find((x) => x.id === c.id);
  if (pickRes.status === 'fulfilled') {
    assert.equal(final.status, 'picked_up');
    assert.equal(sweepRes.value.releasedCount, 0);
  } else {
    assert.equal(final.status, 'released');
    assert.equal(sweepRes.value.releasedCount, 1);
  }
  assertConserved(s, base, 'pickup vs sweep race');
});

test('suggestions never promise the same stock or need twice', async () => {
  const store = createMemoryStore();
  const view = decorate(await store.getState());
  const usedStock = {};
  const usedNeed = {};
  for (const g of view.suggestions) {
    usedStock[`${g.pointId}|${g.category}`] = (usedStock[`${g.pointId}|${g.category}`] ?? 0) + g.qty;
    usedNeed[`${g.shelterId}|${g.category}`] = (usedNeed[`${g.shelterId}|${g.category}`] ?? 0) + g.qty;
  }
  for (const [k, q] of Object.entries(usedStock)) {
    const [pid, cat] = k.split('|');
    assert.ok(q <= view.points.find((p) => p.id === pid).stock[cat], `over-promised stock ${k}`);
  }
  for (const [k, q] of Object.entries(usedNeed)) {
    const [sid, cat] = k.split('|');
    assert.ok(q <= view.shelters.find((s) => s.id === sid).needs[cat].open, `over-promised need ${k}`);
  }
});

test('HTTP handler serves favicon, health, base64 JSON, split route, validation, and respects ALLOW_RESET=false', async () => {
  const call = (method, rawPath, body, extra = {}) => handler({
    rawPath, requestContext: { http: { method } },
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    ...extra,
  });
  assert.equal((await call('GET', '/favicon.ico')).statusCode, 200);
  const h = JSON.parse((await call('GET', '/api/health')).body);
  assert.equal(h.ok, true);
  assert.equal(h.store, 'memory');

  // Invalid JSON and non-object JSON return 400
  assert.equal((await call('POST', '/api/claims', '{bad')).statusCode, 400);
  assert.equal((await call('POST', '/api/claims', '[1,2]')).statusCode, 400);

  // Base64-encoded claim body works (API Gateway HTTP API v2)
  const b64 = Buffer.from(JSON.stringify({
    claimId: 'b64_claim', pointId: 'hauzkhas', shelterId: 'nizamuddin', category: 'jackets', qty: 8, volunteer: 'Mira',
  })).toString('base64');
  assert.equal((await call('POST', '/api/claims', b64, { isBase64Encoded: true })).statusCode, 201);

  // Split with same id rejected 400; valid split returns 201
  assert.equal((await call('POST', '/api/claims/b64_claim/split', { splitId: 'b64_claim', volunteer: 'Mira', shelterId: 'yamunapushta', qty: 3 })).statusCode, 400);
  assert.equal((await call('POST', '/api/claims/b64_claim/split', { splitId: 'b64_split', volunteer: 'Mira', shelterId: 'yamunapushta', qty: 3 })).statusCode, 201);

  // ALLOW_RESET=false blocks /api/reset
  const prev = process.env.ALLOW_RESET;
  process.env.ALLOW_RESET = 'false';
  try {
    assert.equal((await call('POST', '/api/reset')).statusCode, 403);
  } finally {
    if (prev === undefined) delete process.env.ALLOW_RESET;
    else process.env.ALLOW_RESET = prev;
  }
  assert.equal((await call('POST', '/api/reset')).statusCode, 200);
});
