// Fire 10 simultaneous claims for the exact same bundle against local or live AWS.
// Usage: node scripts/race.mjs https://<AppUrl>/
import assert from 'node:assert/strict';

const raw = process.argv[2] ?? 'http://localhost:3210';
const base = raw.replace(/\/$/, '');

const health = await (await fetch(`${base}/api/health`)).json();
console.log(`Target: ${base} (store: ${health.store})`);

await fetch(`${base}/api/reset`, { method: 'POST' });
const before = await (await fetch(`${base}/api/state`)).json();
const g = before.suggestions[0];
if (!g) throw new Error('No suggested runs available to race.');

console.log(`\nFiring 10 simultaneous claims for "${g.qty} ${g.category}" (${g.pointId} -> ${g.shelterId})...`);
const t0 = performance.now();
const tries = Array.from({ length: 10 }, (_, i) =>
  fetch(`${base}/api/claims`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      claimId: crypto.randomUUID(),
      pointId: g.pointId,
      shelterId: g.shelterId,
      category: g.category,
      qty: g.qty,
      volunteer: `Volunteer ${i + 1}`,
    }),
  }).then(async (r) => ({ i: i + 1, status: r.status, body: await r.json() }))
);

const results = await Promise.all(tries);
const ms = Math.round(performance.now() - t0);

for (const r of results) {
  if (r.status === 201) console.log(`  Volunteer ${String(r.i).padStart(2)}: [201 GOT IT]`);
  else console.log(`  Volunteer ${String(r.i).padStart(2)}: [${r.status} ${r.body.code ?? 'ERR'}] ${r.body.error}`);
}

const winners = results.filter((r) => r.status === 201);
const conflicts = results.filter((r) => r.status === 409);
const serverErrors = results.filter((r) => r.status >= 500);

console.log(`\nFinished in ${ms} ms -> winners: ${winners.length}, clean 409 refusals: ${conflicts.length}, 500 errors: ${serverErrors.length}`);

assert.equal(winners.length, 1, `Expected exactly 1 winner, got ${winners.length}`);
assert.equal(serverErrors.length, 0, `Expected 0 server errors, got ${serverErrors.length}`);
assert.equal(conflicts.length, 9, `Expected 9 clean 409 conflicts, got ${conflicts.length}`);

const after = await (await fetch(`${base}/api/state`)).json();
const beforePoint = before.points.find((p) => p.id === g.pointId).stock[g.category];
const afterPoint = after.points.find((p) => p.id === g.pointId).stock[g.category];
const afterNeed = after.shelters.find((s) => s.id === g.shelterId).needs[g.category];

assert.equal(afterPoint, beforePoint - g.qty, 'Stock must drop exactly once');
assert.equal(afterNeed.open, afterNeed.needed - afterNeed.pledged - afterNeed.delivered, 'Need invariant broken');
console.log(`Invariant check PASSED: stock ${beforePoint} -> ${afterPoint}, shelter pledged=${afterNeed.pledged}, open=${afterNeed.open}`);
