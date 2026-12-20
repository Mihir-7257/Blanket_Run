// Amazon EventBridge scheduled Lambda: releases unpicked 'claimed' runs older than STALE_MINUTES
// back to collection-point stock and shelter needs using conditional DynamoDB transactions.
import { createDynamoStore } from './store-dynamo.mjs';
import { STALE_MINUTES } from './logic.mjs';

const tableName = process.env.TABLE_NAME;
const store = tableName ? createDynamoStore(tableName) : null;

export async function handler() {
  if (!store) throw new Error('TABLE_NAME is required for sweep handler.');
  const configured = Number(process.env.STALE_MINUTES ?? STALE_MINUTES);
  const minutes = Number.isInteger(configured) && configured > 0 ? configured : STALE_MINUTES;
  const cutoffIso = new Date(Date.now() - minutes * 60_000).toISOString();
  const result = await store.releaseStale(cutoffIso);
  console.log(JSON.stringify({ event: 'stale_claim_sweep', staleMinutes: minutes, cutoffIso, ...result }));
  return { ok: true, staleMinutes: minutes, cutoffIso, ...result };
}
