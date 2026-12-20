// One Lambda behind an API Gateway HTTP API: serves the web app and the JSON API.
// With TABLE_NAME set it uses DynamoDB; without it (local dev, tests) an in-memory store.
import { readFile } from 'node:fs/promises';
import { decorate, vVolunteer, vQty, vNeeded, vCategory, vId, BadRequest, STALE_MINUTES } from './logic.mjs';

const store = process.env.TABLE_NAME
  ? (await import('./store-dynamo.mjs')).createDynamoStore(process.env.TABLE_NAME)
  : (await import('./store-memory.mjs')).createMemoryStore();

const configuredStaleMinutes = Number(process.env.STALE_MINUTES ?? STALE_MINUTES);
const staleMinutes = Number.isInteger(configuredStaleMinutes) && configuredStaleMinutes > 0 ? configuredStaleMinutes : STALE_MINUTES;

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/snow.js': ['snow.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
};
const FAVICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#2357d9"/><path fill="#fff" d="M15 4h2v5h3v2h-3v4h4v-3h2v3h5v2h-5v3h-2v-3h-4v4h3v2h-3v5h-2v-5h-3v-2h3v-4h-4v3H9v-3H4v-2h5v-3h2v3h4v-4h-3V9h3z"/></svg>';
const PUBLIC = new URL('./public/', import.meta.url);

const json = (statusCode, body) => ({
  statusCode,
  headers: {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  },
  body: JSON.stringify(body),
});

export async function handler(event) {
  const method = event.requestContext?.http?.method ?? 'GET';
  const path = event.rawPath ?? '/';
  try {
    if (method === 'GET' && path === '/favicon.ico') {
      return { statusCode: 200, headers: { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400' }, body: FAVICON };
    }
    if (method === 'GET' && STATIC[path]) {
      const [file, type] = STATIC[path];
      return {
        statusCode: 200,
        headers: { 'content-type': type, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' },
        body: await readFile(new URL(file, PUBLIC), 'utf8'),
      };
    }
    let body = {};
    if (event.body) {
      try { body = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body); }
      catch { throw new BadRequest('Body must be JSON.'); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequest('Body must be a JSON object.');
    }
    const seg = path.split('/').filter(Boolean); // e.g. ['api','claims','abc','pickup']
    if (seg[0] !== 'api') return json(404, { error: 'Not found' });

    if (method === 'GET' && path === '/api/health') {
      return json(200, { ok: true, store: store.kind, staleMinutes, readOnly: process.env.READ_ONLY === 'true' });
    }
    if (method === 'GET' && path === '/api/state') {
      return json(200, { store: store.kind, staleMinutes, readOnly: process.env.READ_ONLY === 'true', ...decorate(await store.getState()) });
    }
    if (process.env.READ_ONLY === 'true' && (method === 'POST' || method === 'PUT')) {
      return json(403, {
        error: 'This sandbox Lambda Function URL runs in read-only mode (WorkshopLambdaBoundary). Full DynamoDB writes run via the SAM stack or the local server connected to the same DynamoDB table.',
        code: 'READ_ONLY_SANDBOX',
      });
    }
    if (method === 'POST' && path === '/api/claims') {
      const r = await store.claim({
        claimId: vId(body.claimId, 'claimId'), pointId: vId(body.pointId, 'pointId'), shelterId: vId(body.shelterId, 'shelterId'),
        category: vCategory(body.category), qty: vQty(body.qty), volunteer: vVolunteer(body.volunteer),
      });
      return json(r.duplicate ? 200 : 201, r);
    }
    if (method === 'POST' && seg[1] === 'claims' && seg.length === 4) {
      const id = vId(seg[2], 'claim id'), who = vVolunteer(body.volunteer);
      if (seg[3] === 'pickup') return json(200, await store.pickup(id, who));
      if (seg[3] === 'deliver') return json(200, await store.deliver(id, who));
      if (seg[3] === 'release') return json(200, await store.release(id, who));
      if (seg[3] === 'redirect') return json(200, await store.redirect(id, who, vId(body.shelterId, 'shelterId')));
      if (seg[3] === 'split') {
        const splitId = vId(body.splitId, 'splitId');
        if (splitId === id) throw new BadRequest('splitId must differ from claim id.');
        const r = await store.split(id, splitId, who, vId(body.shelterId, 'shelterId'), vQty(body.qty));
        return json(r.duplicate ? 200 : 201, r);
      }
    }
    if (method === 'PUT' && seg[1] === 'shelters' && seg[3] === 'needs' && seg.length === 5) {
      return json(200, await store.setNeed(vId(seg[2], 'shelter id'), vCategory(seg[4]), vNeeded(body.needed)));
    }
    if (method === 'POST' && seg[1] === 'points' && seg[3] === 'stock' && seg.length === 4) {
      return json(200, await store.addStock(vId(seg[2], 'point id'), vCategory(body.category), vQty(body.qty)));
    }
    if (method === 'POST' && path === '/api/reset') {
      if (process.env.ALLOW_RESET === 'false') return json(403, { error: 'Reset is turned off.' });
      await store.reset();
      return json(200, { ok: true });
    }
    return json(404, { error: 'Not found' });
  } catch (e) {
    if (e.status) return json(e.status, { error: e.message, code: e.code });
    console.error(e);
    return json(500, { error: 'Something went wrong on our side.' });
  }
}
