// DynamoDB store (single table, pk/sk). Every multi-item change is one
// TransactWriteItems call with condition expressions, so two volunteers can never
// both take the same bundle and a shelter never gets pledged more than it asked for.
//
// Items:
//   META       / SEEDED        at (sentinel so concurrent cold-starts never overwrite live stock)
//   POINT#id   / META          name, area, lat, lng
//   POINT#id   / STOCK#cat     qty
//   SHELTER#id / META          name, area, lat, lng
//   SHELTER#id / NEED#cat      needed, pledged, delivered, open (= needed - pledged - delivered), version
//   CLAIM#id   / META          pointId, shelterId, category, qty, volunteer, status, [splitFrom], [autoReleased], createdAt, updatedAt
//   LOG        / <iso>#<rand>  text, at, expiresAt (TTL)
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient, ScanCommand, GetCommand, UpdateCommand, PutCommand,
  TransactWriteCommand, BatchWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { ConflictError, seedData, newNeed } from './logic.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (i) => {
  if (!i) return null;
  const { pk, sk, type, ...rest } = i;
  return { id: rest.id ?? pk.split('#')[1], ...rest };
};

export function createDynamoStore(T) {
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  const K = (pk, sk) => ({ pk, sk });
  const now = () => new Date().toISOString();

  async function scanAll() {
    const items = [];
    let ExclusiveStartKey;
    do {
      const r = await doc.send(new ScanCommand({ TableName: T, ExclusiveStartKey }));
      items.push(...(r.Items ?? []));
      ExclusiveStartKey = r.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
  }
  const get = async (pk, sk) => (await doc.send(new GetCommand({ TableName: T, Key: K(pk, sk) }))).Item;
  const nameOf = async (pk) => (await get(pk, 'META'))?.name ?? pk.split('#')[1];
  const log = (text) => doc.send(new PutCommand({
    TableName: T,
    Item: { pk: 'LOG', sk: `${now()}#${Math.random().toString(36).slice(2, 8)}`, type: 'log', at: now(), text,
      expiresAt: Math.floor(Date.now() / 1000) + 7 * 86400 },
  })).catch(() => {});

  // Under simultaneous load on the same item, DynamoDB returns TransactionConflict (not ConditionalCheckFailed).
  // Retry those briefly with jitter so concurrent legitimate requests succeed and real conflicts return 409 (never 500).
  const hasTxConflict = (e) => e.name === 'TransactionCanceledException'
    && (e.CancellationReasons ?? []).some((r) => r?.Code === 'TransactionConflict');
  const busyError = () => new ConflictError('BUSY', 'High traffic on this bundle right now. Please try again.');

  async function runTx(buildParams) {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        return await doc.send(new TransactWriteCommand(buildParams()));
      } catch (e) {
        if (hasTxConflict(e) && attempt < 3) {
          await sleep(20 + Math.random() * 60 * (attempt + 1));
          continue;
        }
        throw e;
      }
    }
  }

  // Map a cancelled transaction to booleans marking ConditionalCheckFailed per item index.
  function reasons(e) {
    if (e.name !== 'TransactionCanceledException') throw e;
    const flags = (e.CancellationReasons ?? []).map((r) => r?.Code === 'ConditionalCheckFailed');
    if (!flags.some(Boolean) && hasTxConflict(e)) throw busyError();
    return flags;
  }

  async function mustClaim(id, volunteer) {
    const c = await get(`CLAIM#${id}`, 'META');
    if (!c) throw new ConflictError('NO_CLAIM', 'That claim no longer exists.');
    if (!['claimed', 'picked_up'].includes(c.status)) throw new ConflictError('STALE_CLAIM', `This run is already ${c.status}.`);
    if (c.volunteer !== volunteer) throw new ConflictError('NOT_YOURS', `This run belongs to ${c.volunteer}.`);
    return c;
  }
  // Conditions guarding a claim that we read a moment ago: still active, same shelter, same owner.
  const claimGuard = (c) => ({
    ConditionExpression: '#st IN (:claimed, :picked) AND shelterId = :sid AND volunteer = :vol',
    values: { ':claimed': 'claimed', ':picked': 'picked_up', ':sid': c.shelterId, ':vol': c.volunteer },
  });
  const staleMsg = new ConflictError('STALE_CLAIM', 'This run changed while you were acting on it. Refresh and try again.');

  async function writeSeedItems() {
    const items = [];
    const { points, shelters } = seedData();
    for (const p of points) {
      const { stock, ...meta } = p;
      items.push({ ...K(`POINT#${p.id}`, 'META'), type: 'point', ...meta });
      for (const [cat, qty] of Object.entries(stock)) items.push({ ...K(`POINT#${p.id}`, `STOCK#${cat}`), type: 'stock', qty });
    }
    for (const s of shelters) {
      const { needs, ...meta } = s;
      items.push({ ...K(`SHELTER#${s.id}`, 'META'), type: 'shelter', ...meta });
      for (const [cat, n] of Object.entries(needs)) items.push({ ...K(`SHELTER#${s.id}`, `NEED#${cat}`), type: 'need', ...newNeed(n) });
    }
    await batch(items.map((Item) => ({ PutRequest: { Item } })));
    await log('Board reset with demo data.');
  }
  async function ensureSeeded() {
    try {
      await doc.send(new PutCommand({
        TableName: T,
        Item: { ...K('META', 'SEEDED'), type: 'meta', at: now() },
        ConditionExpression: 'attribute_not_exists(pk)',
      }));
    } catch (e) {
      if (e.name === 'ConditionalCheckFailedException') return false; // another cold-start beat us
      throw e;
    }
    await writeSeedItems();
    return true;
  }
  async function batch(reqs) {
    for (let i = 0; i < reqs.length; i += 25) {
      let RequestItems = { [T]: reqs.slice(i, i + 25) };
      while (RequestItems?.[T]?.length) {
        const r = await doc.send(new BatchWriteCommand({ RequestItems }));
        RequestItems = r.UnprocessedItems;
      }
    }
  }

  return {
    kind: 'dynamodb',

    async reset() {
      const all = await scanAll();
      await batch(all.map((i) => ({ DeleteRequest: { Key: K(i.pk, i.sk) } })));
      await doc.send(new PutCommand({ TableName: T, Item: { ...K('META', 'SEEDED'), type: 'meta', at: now() } }));
      await writeSeedItems();
    },

    async getState() {
      let items = await scanAll();
      if (!items.some((i) => i.type === 'point')) {
        await ensureSeeded();
        items = await scanAll();
      }
      const points = new Map(), shelters = new Map(), claims = [], logEntries = [];
      for (const i of items) {
        const id = i.pk.split('#')[1];
        if (i.type === 'meta') continue;
        if (i.type === 'point') points.set(id, { ...strip(i), stock: points.get(id)?.stock ?? {} });
        else if (i.type === 'shelter') shelters.set(id, { ...strip(i), needs: shelters.get(id)?.needs ?? {} });
        else if (i.type === 'stock') { const p = points.get(id) ?? points.set(id, { id, stock: {} }).get(id); p.stock[i.sk.slice(6)] = i.qty; }
        else if (i.type === 'need') {
          const s = shelters.get(id) ?? shelters.set(id, { id, needs: {} }).get(id);
          const { needed, pledged, delivered, open, version } = i;
          s.needs[i.sk.slice(5)] = { needed, pledged, delivered, open, version };
        } else if (i.type === 'claim') claims.push(strip(i));
        else if (i.type === 'log') logEntries.push({ at: i.at, text: i.text });
      }
      logEntries.sort((a, b) => b.at.localeCompare(a.at));
      return { points: [...points.values()], shelters: [...shelters.values()], claims, log: logEntries.slice(0, 30) };
    },

    async claim({ claimId, pointId, shelterId, category, qty, volunteer }) {
      const t = now();
      const claim = { id: claimId, pointId, shelterId, category, qty, volunteer, status: 'claimed', createdAt: t, updatedAt: t };
      try {
        await runTx(() => ({ TransactItems: [
          { Update: { TableName: T, Key: K(`POINT#${pointId}`, `STOCK#${category}`),
            UpdateExpression: 'SET qty = qty - :q', ConditionExpression: 'qty >= :q',
            ExpressionAttributeValues: { ':q': qty } } },
          { Update: { TableName: T, Key: K(`SHELTER#${shelterId}`, `NEED#${category}`),
            UpdateExpression: 'SET #o = #o - :q, pledged = pledged + :q, #v = #v + :one', ConditionExpression: '#o >= :q',
            ExpressionAttributeNames: { '#o': 'open', '#v': 'version' }, ExpressionAttributeValues: { ':q': qty, ':one': 1 } } },
          { Put: { TableName: T, Item: { ...K(`CLAIM#${claimId}`, 'META'), type: 'claim', ...claim },
            ConditionExpression: 'attribute_not_exists(pk)' } },
        ] }));
      } catch (e) {
        const [stock, need, dup] = reasons(e);
        if (dup) return { claim: strip(await get(`CLAIM#${claimId}`, 'META')), duplicate: true };
        if (stock) {
          const have = (await get(`POINT#${pointId}`, `STOCK#${category}`))?.qty ?? 0;
          throw new ConflictError('STOCK_GONE', `Someone got there first: only ${have} ${category} left at ${await nameOf(`POINT#${pointId}`)}.`);
        }
        if (need) {
          const open = (await get(`SHELTER#${shelterId}`, `NEED#${category}`))?.open ?? 0;
          throw new ConflictError('NEED_COVERED', `${await nameOf(`SHELTER#${shelterId}`)} only needs ${Math.max(open, 0)} more ${category}.`);
        }
        throw busyError();
      }
      await log(`${volunteer} claimed ${qty} ${category}: ${await nameOf(`POINT#${pointId}`)} → ${await nameOf(`SHELTER#${shelterId}`)}.`);
      return { claim };
    },

    async pickup(claimId, volunteer) {
      const c = await get(`CLAIM#${claimId}`, 'META');
      if (!c) throw new ConflictError('NO_CLAIM', 'That claim no longer exists.');
      const t = now();
      try {
        await doc.send(new UpdateCommand({ TableName: T, Key: K(`CLAIM#${claimId}`, 'META'),
          UpdateExpression: 'SET #st = :picked, updatedAt = :t',
          ConditionExpression: '#st = :claimed AND volunteer = :vol',
          ExpressionAttributeNames: { '#st': 'status' },
          ExpressionAttributeValues: { ':picked': 'picked_up', ':claimed': 'claimed', ':vol': volunteer, ':t': t } }));
      } catch (e) {
        if (e.name !== 'ConditionalCheckFailedException') throw e;
        if (c.volunteer !== volunteer) throw new ConflictError('NOT_YOURS', `This run belongs to ${c.volunteer}.`);
        throw new ConflictError('STALE_CLAIM', `This run is already ${c.status.replace('_', ' ')}.`);
      }
      await log(`${volunteer} picked up ${c.qty} ${c.category} from ${await nameOf(`POINT#${c.pointId}`)}.`);
      return { claim: strip({ ...c, status: 'picked_up', updatedAt: t }) };
    },

    async deliver(claimId, volunteer) {
      const c = await mustClaim(claimId, volunteer);
      const g = claimGuard(c);
      const t = now();
      try {
        await runTx(() => ({ TransactItems: [
          { Update: { TableName: T, Key: K(`CLAIM#${claimId}`, 'META'), UpdateExpression: 'SET #st = :del, updatedAt = :t',
            ConditionExpression: g.ConditionExpression, ExpressionAttributeNames: { '#st': 'status' },
            ExpressionAttributeValues: { ...g.values, ':del': 'delivered', ':t': t } } },
          { Update: { TableName: T, Key: K(`SHELTER#${c.shelterId}`, `NEED#${c.category}`),
            UpdateExpression: 'SET pledged = pledged - :q, delivered = delivered + :q, #v = #v + :one',
            ConditionExpression: 'pledged >= :q',
            ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':q': c.qty, ':one': 1 } } },
        ] }));
      } catch (e) { reasons(e); throw staleMsg; }
      await log(`${volunteer} delivered ${c.qty} ${c.category} to ${await nameOf(`SHELTER#${c.shelterId}`)}.`);
      return { claim: strip({ ...c, status: 'delivered', updatedAt: t }) };
    },

    async release(claimId, volunteer) {
      const c = await mustClaim(claimId, volunteer);
      const g = claimGuard(c);
      const t = now();
      try {
        await runTx(() => ({ TransactItems: [
          { Update: { TableName: T, Key: K(`CLAIM#${claimId}`, 'META'), UpdateExpression: 'SET #st = :rel, updatedAt = :t',
            ConditionExpression: g.ConditionExpression, ExpressionAttributeNames: { '#st': 'status' },
            ExpressionAttributeValues: { ...g.values, ':rel': 'released', ':t': t } } },
          { Update: { TableName: T, Key: K(`SHELTER#${c.shelterId}`, `NEED#${c.category}`),
            UpdateExpression: 'SET #o = #o + :q, pledged = pledged - :q, #v = #v + :one',
            ConditionExpression: 'pledged >= :q',
            ExpressionAttributeNames: { '#o': 'open', '#v': 'version' }, ExpressionAttributeValues: { ':q': c.qty, ':one': 1 } } },
          { Update: { TableName: T, Key: K(`POINT#${c.pointId}`, `STOCK#${c.category}`),
            UpdateExpression: 'ADD qty :q', ExpressionAttributeValues: { ':q': c.qty } } },
        ] }));
      } catch (e) { reasons(e); throw staleMsg; }
      await log(`${volunteer} released ${c.qty} ${c.category} back to ${await nameOf(`POINT#${c.pointId}`)}.`);
      return { claim: strip({ ...c, status: 'released', updatedAt: t }) };
    },

    async redirect(claimId, volunteer, toShelterId) {
      const c = await mustClaim(claimId, volunteer);
      if (toShelterId === c.shelterId) throw new ConflictError('SAME_SHELTER', 'The run is already going there.');
      if (!(await get(`SHELTER#${toShelterId}`, 'META'))) throw new ConflictError('NO_SHELTER', 'Unknown shelter.');
      const g = claimGuard(c);
      const t = now();
      try {
        await runTx(() => ({ TransactItems: [
          { Update: { TableName: T, Key: K(`CLAIM#${claimId}`, 'META'), UpdateExpression: 'SET shelterId = :to, updatedAt = :t',
            ConditionExpression: g.ConditionExpression, ExpressionAttributeNames: { '#st': 'status' },
            ExpressionAttributeValues: { ...g.values, ':to': toShelterId, ':t': t } } },
          { Update: { TableName: T, Key: K(`SHELTER#${c.shelterId}`, `NEED#${c.category}`),
            UpdateExpression: 'SET #o = #o + :q, pledged = pledged - :q, #v = #v + :one',
            ConditionExpression: 'pledged >= :q',
            ExpressionAttributeNames: { '#o': 'open', '#v': 'version' }, ExpressionAttributeValues: { ':q': c.qty, ':one': 1 } } },
          { Update: { TableName: T, Key: K(`SHELTER#${toShelterId}`, `NEED#${c.category}`),
            UpdateExpression: 'SET #o = #o - :q, pledged = pledged + :q, #v = #v + :one', ConditionExpression: '#o >= :q',
            ExpressionAttributeNames: { '#o': 'open', '#v': 'version' }, ExpressionAttributeValues: { ':q': c.qty, ':one': 1 } } },
        ] }));
      } catch (e) {
        const [claimFail, , toFail] = reasons(e);
        if (toFail && !claimFail) {
          const open = (await get(`SHELTER#${toShelterId}`, `NEED#${c.category}`))?.open ?? 0;
          throw new ConflictError('NEED_COVERED', `${await nameOf(`SHELTER#${toShelterId}`)} only needs ${Math.max(open, 0)} more ${c.category}.`);
        }
        throw staleMsg;
      }
      await log(`${volunteer} redirected ${c.qty} ${c.category} from ${await nameOf(`SHELTER#${c.shelterId}`)} to ${await nameOf(`SHELTER#${toShelterId}`)}.`);
      return { claim: strip({ ...c, shelterId: toShelterId, updatedAt: t }) };
    },

    // Atomic 4-item split: shrink original claim, create a new claim for the surplus at another shelter,
    // and rebalance both shelters' open/pledged counts in a single DynamoDB transaction.
    async split(claimId, newClaimId, volunteer, toShelterId, moveQty) {
      if (claimId === newClaimId) throw new ConflictError('INVALID_SPLIT', 'Split claim id must differ from original.');
      const existing = await get(`CLAIM#${newClaimId}`, 'META');
      if (existing) {
        const parent = await get(`CLAIM#${claimId}`, 'META');
        return { claim: strip(parent), splitClaim: strip(existing), duplicate: true };
      }
      const c = await mustClaim(claimId, volunteer);
      if (toShelterId === c.shelterId) throw new ConflictError('SAME_SHELTER', 'Choose a different shelter for the split portion.');
      if (!Number.isInteger(moveQty) || moveQty < 1 || moveQty >= c.qty) {
        throw new ConflictError('INVALID_SPLIT', `Split quantity must be between 1 and ${c.qty - 1}.`);
      }
      if (!(await get(`SHELTER#${toShelterId}`, 'META'))) throw new ConflictError('NO_SHELTER', 'Unknown shelter.');

      const origQty = c.qty;
      const keepQty = origQty - moveQty;
      const t = now();
      const splitClaim = {
        id: newClaimId,
        pointId: c.pointId,
        shelterId: toShelterId,
        category: c.category,
        qty: moveQty,
        volunteer: c.volunteer,
        status: c.status,
        splitFrom: c.id,
        createdAt: t,
        updatedAt: t,
      };
      const g = claimGuard(c);
      try {
        await runTx(() => ({ TransactItems: [
          { Update: { TableName: T, Key: K(`CLAIM#${claimId}`, 'META'),
            UpdateExpression: 'SET qty = qty - :m, updatedAt = :t',
            ConditionExpression: `${g.ConditionExpression} AND qty = :orig`,
            ExpressionAttributeNames: { '#st': 'status' },
            ExpressionAttributeValues: { ...g.values, ':m': moveQty, ':orig': origQty, ':t': t } } },
          { Put: { TableName: T, Item: { ...K(`CLAIM#${newClaimId}`, 'META'), type: 'claim', ...splitClaim },
            ConditionExpression: 'attribute_not_exists(pk)' } },
          { Update: { TableName: T, Key: K(`SHELTER#${c.shelterId}`, `NEED#${c.category}`),
            UpdateExpression: 'SET #o = #o + :m, pledged = pledged - :m, #v = #v + :one',
            ConditionExpression: 'pledged >= :m',
            ExpressionAttributeNames: { '#o': 'open', '#v': 'version' },
            ExpressionAttributeValues: { ':m': moveQty, ':one': 1 } } },
          { Update: { TableName: T, Key: K(`SHELTER#${toShelterId}`, `NEED#${c.category}`),
            UpdateExpression: 'SET #o = #o - :m, pledged = pledged + :m, #v = #v + :one',
            ConditionExpression: '#o >= :m',
            ExpressionAttributeNames: { '#o': 'open', '#v': 'version' },
            ExpressionAttributeValues: { ':m': moveQty, ':one': 1 } } },
        ] }));
      } catch (e) {
        const [claimFail, dupFail, , toFail] = reasons(e);
        if (dupFail) {
          const parent = await get(`CLAIM#${claimId}`, 'META');
          return { claim: strip(parent), splitClaim: strip(await get(`CLAIM#${newClaimId}`, 'META')), duplicate: true };
        }
        if (toFail && !claimFail) {
          const open = (await get(`SHELTER#${toShelterId}`, `NEED#${c.category}`))?.open ?? 0;
          throw new ConflictError('NEED_COVERED', `${await nameOf(`SHELTER#${toShelterId}`)} only needs ${Math.max(open, 0)} more ${c.category}.`);
        }
        throw staleMsg;
      }
      await log(`${volunteer} split ${origQty} ${c.category}: keeping ${keepQty} for ${await nameOf(`SHELTER#${c.shelterId}`)}, sending ${moveQty} to ${await nameOf(`SHELTER#${toShelterId}`)}.`);
      return { claim: strip({ ...c, qty: keepQty, updatedAt: t }), splitClaim };
    },

    // Invoked by the EventBridge SweepFunction: strictly releases unpicked 'claimed' runs older than cutoffIso.
    // Never touches 'picked_up' claims, even if a volunteer taps Picked Up at the exact same millisecond.
    async releaseStale(cutoffIso) {
      const items = await scanAll();
      const stale = items.filter((i) => i.type === 'claim' && i.status === 'claimed' && i.createdAt < cutoffIso);
      const releasedIds = [];
      for (const c of stale) {
        const cid = c.id ?? c.pk.split('#')[1];
        const t = now();
        try {
          await runTx(() => ({ TransactItems: [
            { Update: { TableName: T, Key: K(`CLAIM#${cid}`, 'META'),
              UpdateExpression: 'SET #st = :rel, autoReleased = :yes, updatedAt = :t',
              ConditionExpression: '#st = :claimed AND shelterId = :sid AND volunteer = :vol',
              ExpressionAttributeNames: { '#st': 'status' },
              ExpressionAttributeValues: { ':rel': 'released', ':yes': true, ':t': t, ':claimed': 'claimed', ':sid': c.shelterId, ':vol': c.volunteer } } },
            { Update: { TableName: T, Key: K(`SHELTER#${c.shelterId}`, `NEED#${c.category}`),
              UpdateExpression: 'SET #o = #o + :q, pledged = pledged - :q, #v = #v + :one',
              ConditionExpression: 'pledged >= :q',
              ExpressionAttributeNames: { '#o': 'open', '#v': 'version' },
              ExpressionAttributeValues: { ':q': c.qty, ':one': 1 } } },
            { Update: { TableName: T, Key: K(`POINT#${c.pointId}`, `STOCK#${c.category}`),
              UpdateExpression: 'ADD qty :q', ExpressionAttributeValues: { ':q': c.qty } } },
          ] }));
          releasedIds.push(cid);
          await log(`Auto-released ${c.qty} ${c.category} held by ${c.volunteer} (unpicked past cutoff) back to ${await nameOf(`POINT#${c.pointId}`)}.`);
        } catch (e) {
          if (e.name === 'TransactionCanceledException') continue; // picked up or modified concurrently; skip safely
          throw e;
        }
      }
      return { releasedCount: releasedIds.length, releasedIds };
    },

    // Optimistic lock on version: open must equal needed - pledged - delivered at the moment we write.
    async setNeed(shelterId, category, needed) {
      if (!(await get(`SHELTER#${shelterId}`, 'META'))) throw new ConflictError('NO_SHELTER', 'Unknown shelter.');
      for (let attempt = 0; attempt < 4; attempt++) {
        const cur = await get(`SHELTER#${shelterId}`, `NEED#${category}`);
        try {
          let next;
          if (!cur) {
            next = newNeed(needed);
            await doc.send(new PutCommand({ TableName: T, Item: { ...K(`SHELTER#${shelterId}`, `NEED#${category}`), type: 'need', ...next },
              ConditionExpression: 'attribute_not_exists(pk)' }));
          } else {
            next = { needed, pledged: cur.pledged, delivered: cur.delivered, open: needed - cur.pledged - cur.delivered, version: cur.version + 1 };
            await doc.send(new UpdateCommand({ TableName: T, Key: K(`SHELTER#${shelterId}`, `NEED#${category}`),
              UpdateExpression: 'SET needed = :n, #o = :open, #v = #v + :one', ConditionExpression: '#v = :ver',
              ExpressionAttributeNames: { '#o': 'open', '#v': 'version' },
              ExpressionAttributeValues: { ':n': needed, ':open': next.open, ':ver': cur.version, ':one': 1 } }));
          }
          await log(`${await nameOf(`SHELTER#${shelterId}`)} updated its ${category} need to ${needed}.`);
          return { need: next };
        } catch (e) {
          if (e.name !== 'ConditionalCheckFailedException') throw e; // someone pledged meanwhile: re-read and retry
        }
      }
      throw new ConflictError('BUSY', 'This need is changing fast. Try again in a moment.');
    },

    async addStock(pointId, category, qty) {
      if (!(await get(`POINT#${pointId}`, 'META'))) throw new ConflictError('NO_POINT', 'Unknown collection point.');
      const r = await doc.send(new UpdateCommand({ TableName: T, Key: K(`POINT#${pointId}`, `STOCK#${category}`),
        UpdateExpression: 'ADD qty :q SET #t = :type', ExpressionAttributeNames: { '#t': 'type' },
        ExpressionAttributeValues: { ':q': qty, ':type': 'stock' }, ReturnValues: 'UPDATED_NEW' }));
      await log(`${qty} ${category} donated at ${await nameOf(`POINT#${pointId}`)}.`);
      return { qty: r.Attributes.qty };
    },
  };
}
