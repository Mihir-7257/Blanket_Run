import { createSnow } from '/snow.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const uid = () => (crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^A-Za-z0-9_-]/g, '');
const ACTIVE = ['claimed', 'picked_up'];

const snow = createSnow($('#snow'));
let state = null, sig = '', busy = false, showAll = false;

// ---------- identity ----------
const nameInput = $('#volunteer');
nameInput.value = localStorage.getItem('br-volunteer') ?? '';
const me = () => nameInput.value.trim();
function syncWho() {
  const n = me();
  $('#avatar').textContent = n ? n[0].toUpperCase() : '?';
  $('#avatar').classList.toggle('set', !!n);
  $('#who-tip').classList.toggle('hide', !!n);
}
nameInput.addEventListener('input', () => {
  localStorage.setItem('br-volunteer', me());
  $('#who').classList.remove('need');
  syncWho(); render(true);
});
syncWho();
function requireName() {
  if (me()) return true;
  const w = $('#who');
  w.classList.remove('need'); void w.offsetWidth; w.classList.add('need');
  w.scrollIntoView({ behavior: 'smooth', block: 'center' });
  nameInput.focus();
  toast('Add your name first, so others know who has this run.', 'bad');
  return false;
}

// ---------- api / feedback ----------
async function api(method, path, body) {
  const r = await fetch(path, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(data.error ?? `Request failed (${r.status})`); e.code = data.code; throw e; }
  return data;
}
function toast(msg, kind = '', { shake = false } = {}) {
  const life = kind === 'bad' ? 6000 : 3800;
  const el = document.createElement('div');
  el.className = `toast ${kind}${shake ? ' shake' : ''}`;
  el.style.setProperty('--life', `${life}ms`);
  el.innerHTML = `<span class="ic">${kind === 'ok' ? '✓' : kind === 'bad' ? '!' : '❄'}</span><span></span>`;
  el.lastChild.textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => { el.classList.add('out'); el.addEventListener('animationend', () => el.remove(), { once: true }); }, life);
}
function burstFrom(el, colors) {
  const r = el.getBoundingClientRect();
  snow.burst(r.left + r.width / 2, r.top + r.height / 2, 30, colors);
}
async function refresh(force = false) {
  try {
    state = await api('GET', '/api/state');
    if (!document.activeElement?.matches?.('.qty-in')) render(force);
  } catch (e) { toast(`Couldn't load the board: ${e.message}`, 'bad'); }
}
// Actions queue up instead of being dropped when one is still in flight.
let queue = Promise.resolve();
function act(btn, fn, okMsg, burst) {
  if (btn?.classList.contains('loading')) return queue; // ignore double taps on the same button
  btn?.classList.add('loading');
  return (queue = queue.then(() => run(btn, fn, okMsg, burst)));
}
async function run(btn, fn, okMsg, burst) {
  busy = true;
  try {
    await fn();
    if (okMsg) toast(okMsg, 'ok');
    if (burst && btn) burstFrom(btn, burst);
  } catch (e) { toast(e.message, 'bad', { shake: true }); }
  finally { busy = false; btn?.classList.remove('loading'); await refresh(); }
}

// ---------- helpers ----------
const P = (id) => state.points.find((p) => p.id === id);
const S = (id) => state.shelters.find((s) => s.id === id);
const ago = (iso) => {
  const m = Math.round((Date.now() - new Date(iso)) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
};
const ICON = {
  snow: '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M7 0h2v3h2v2H9v2h2V5h2v2h3v2h-3v2h-2V9H9v2h2v2H9v3H7v-3H5v-2h2V9H5v2H3V9H0V7h3V5h2v2h2V5H5V3h2z"/></svg>',
  warn: '<svg viewBox="0 0 20 20" aria-hidden="true"><path fill="currentColor" d="M10 1 0 19h20L10 1Zm-1 6h2v6H9V7Zm0 8h2v2H9v-2Z"/></svg>',
};
const qtyBadge = (q, cat) => `<span class="qty c-${esc(cat)}">${q}<small>${esc(cat)}</small></span>`;
const route = (pid, sid, km) => `<div class="route">${esc(P(pid)?.name)} <span class="arrow">→</span> ${esc(S(sid)?.name)}${km != null ? ` <span class="km">${km} km</span>` : ''}</div>`;
const empty = (text) => `<li class="empty">${ICON.snow}<span>${text}</span></li>`;

// Lists animate only the items that are new since the last render.
const seen = new Map();
function setList(el, items) {
  el.innerHTML = items.map((i) => i.html).join('');
  const prev = seen.get(el.id) ?? new Set(), next = new Set();
  let n = 0;
  [...el.children].forEach((li, idx) => {
    const k = items[idx]?.key;
    if (!k) return;
    next.add(k);
    if (!prev.has(k)) { li.classList.add('enter'); li.style.setProperty('--i', n++); }
  });
  seen.set(el.id, next);
}
// Bars and trackers animate from their previous value.
const widths = new Map();
function animateWidths() {
  const els = document.querySelectorAll('[data-w]');
  els.forEach((el) => { el.style.width = widths.get(el.dataset.k) ?? '0%'; });
  requestAnimationFrame(() => requestAnimationFrame(() => els.forEach((el) => {
    el.style.width = el.dataset.w; widths.set(el.dataset.k, el.dataset.w);
  })));
  document.querySelectorAll('[data-p]').forEach((el) => {
    el.style.setProperty('--p', widths.get(el.dataset.k) ?? '0%');
    requestAnimationFrame(() => requestAnimationFrame(() => { el.style.setProperty('--p', el.dataset.p); widths.set(el.dataset.k, el.dataset.p); }));
  });
}
const shown = {};
function countTo(el, to) {
  const key = el.dataset.stat, from = shown[key] ?? 0;
  if (from === to) return;
  shown[key] = to;
  const t0 = performance.now(), dur = 700;
  el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump');
  (function tick(now) {
    const p = Math.min(1, (now - t0) / dur), e = 1 - (1 - p) ** 3;
    el.textContent = Math.round(from + (to - from) * e);
    if (p < 1) requestAnimationFrame(tick);
  })(t0);
}
const prevStock = new Map();

// ---------- render ----------
function render(force = false) {
  if (!state) return;
  const s2 = JSON.stringify([state.points, state.shelters, state.claims, state.log, me(), Math.floor(Date.now() / 60000)]);
  if (!force && s2 === sig) return;
  sig = s2;

  const store = $('#store');
  if (state.store === 'dynamodb') {
    store.textContent = state.readOnly ? 'Live on AWS · DynamoDB (read-only view)' : 'Live on AWS · DynamoDB';
    store.title = state.readOnly
      ? 'Live Lambda Function URL reading real Amazon DynamoDB (WorkshopLambdaBoundary is read-only; full writes run via SAM or local server connected to DynamoDB)'
      : `Backed by DynamoDB TransactWriteItems + EventBridge stale-claim sweep (${state.staleMinutes ?? 120}m)`;
  } else {
    store.textContent = 'Local · in-memory';
    store.title = 'Running locally with in-memory atomic transactions';
  }
  store.classList.toggle('aws', state.store === 'dynamodb');

  // stats
  let open = 0, pledged = 0, delivered = 0, needed = 0;
  for (const s of state.shelters) for (const n of Object.values(s.needs)) {
    open += Math.max(n.open, 0); pledged += n.pledged; delivered += n.delivered; needed += n.needed;
  }
  const vols = new Set(state.claims.filter((c) => ACTIVE.includes(c.status)).map((c) => c.volunteer)).size;
  const stat = (k, v) => countTo(document.querySelector(`[data-stat="${k}"]`), v);
  stat('open', open); stat('pledged', pledged); stat('delivered', delivered); stat('vols', vols);
  $('#stat-fill').style.width = `${needed ? Math.min(100, (100 * (needed - open)) / needed) : 0}%`;

  // suggestions
  const list = showAll ? state.suggestions : state.suggestions.slice(0, 5);
  const more = state.suggestions.length > 5
    ? [{ key: `more|${showAll}`, html: `<li><button class="btn ghost" style="width:100%" data-more>${showAll ? 'Show fewer' : `Show all ${state.suggestions.length} runs`}</button></li>` }] : [];
  setList($('#suggestions'), state.suggestions.length ? list.map((g, i) => ({
    key: `${g.pointId}|${g.shelterId}|${g.category}|${g.qty}`,
    html: `<li class="run hoverable" data-sugg="${i}">
      <div class="run-top">${qtyBadge(g.qty, g.category)}
        <div><div class="what">${g.qty} ${esc(g.category)}</div>${route(g.pointId, g.shelterId, g.km)}</div></div>
      <div class="actions">
        <input class="qty-in" type="number" min="1" max="${g.qty}" value="${g.qty}" aria-label="How many to take" data-q="${i}">
        <button class="btn" data-claim="${i}">Claim this run</button>
      </div></li>`,
  })).concat(more) : [{ key: 'empty', html: empty('Every request is covered. Log new donations or check back later.') }]);

  // my runs / everyone
  const mine = state.claims.filter((c) => c.volunteer === me() && ACTIVE.includes(c.status));
  $('#mine-count').textContent = mine.length ? `${mine.length} active` : '';
  setList($('#mine'), mine.length ? mine.map((c) => ({ key: `${c.id}|${c.status}|${c.shelterId}|${c.qty}|${c.risk?.excess ?? 0}`, html: runCard(c) }))
    : [{ key: 'empty', html: empty(me() ? 'No active runs. Claim one from the suggestions.' : 'Type your name at the top to claim runs.') }]);
  const others = state.claims.filter((c) => !mine.includes(c)).slice(0, 12);
  setList($('#others'), others.length ? others.map((c) => ({
    key: `${c.id}|${c.status}|${c.qty}|${c.shelterId}`,
    html: `<li class="run${c.risk ? ' risk' : ''}">
      <div class="who-line"><span class="pill ${esc(c.status)}">${esc(c.autoReleased ? 'auto-released' : c.status.replace('_', ' '))}</span>
        ${c.splitFrom ? '<span class="pill split-tag">split</span>' : ''}
        <span><b>${c.qty} ${esc(c.category)}</b> · ${esc(c.volunteer)}</span><span class="ago">${ago(c.updatedAt)}</span></div>
      ${route(c.pointId, c.shelterId)}</li>`,
  })) : [{ key: 'empty', html: empty('No runs yet tonight.') }]);

  // shelters
  setList($('#shelters'), state.shelters.map((s) => ({
    key: s.id,
    html: `<li class="run shelter" data-shelter="${esc(s.id)}">
      <h3>${esc(s.name)} <span class="area">${esc(s.area)}</span></h3>
      ${state.categories.filter((c) => s.needs[c]).map((c) => needRow(s, c)).join('')}
      ${state.categories.some((c) => !s.needs[c]) ? `<div class="actions"><select class="ask" data-addneed="${esc(s.id)}" aria-label="Ask for another item">
        <option value="">+ Ask for something else</option>
        ${state.categories.filter((c) => !s.needs[c]).map((c) => `<option value="${c}">${c}</option>`).join('')}
      </select></div>` : ''}
    </li>`,
  })));

  // points
  setList($('#points'), state.points.map((p) => ({
    key: p.id,
    html: `<li class="run point" data-point="${esc(p.id)}"><h3>${esc(p.name)}</h3>
      <div class="chips2">${state.categories.map((c) => {
        const q = p.stock[c] ?? 0, k = `${p.id}|${c}`, changed = prevStock.has(k) && prevStock.get(k) < q;
        prevStock.set(k, q);
        return `<span class="stock${q === 0 ? ' zero' : ''}${changed ? ' flash' : ''}">${c}<b>${q}</b></span>`;
      }).join('')}</div></li>`,
  })));
  const dp = $('#d-point'), dc = $('#d-cat');
  if (!dp.options.length) {
    dp.innerHTML = state.points.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    dc.innerHTML = state.categories.map((c) => `<option value="${c}">${c[0].toUpperCase() + c.slice(1)}</option>`).join('');
  }

  setList($('#log'), state.log.map((l) => ({ key: l.at + l.text, html: `<li><time>${ago(l.at)}</time>${esc(l.text)}</li>` })));
  renderMap();
  animateWidths();
}

function needRow(s, c) {
  const n = s.needs[c];
  const total = Math.max(n.needed, n.pledged + n.delivered, 1);
  const pct = (x) => `${(100 * x) / total}%`;
  const tail = n.open < 0 ? `<span class="over" title="More is on the way than this shelter now needs">+${-n.open} extra</span>`
    : n.open === 0 ? '<span class="done-tag">covered ✓</span>' : `<span>${n.open} left</span>`;
  return `<div class="need">
    <span class="label">${c}</span>
    <div class="bar" role="img" aria-label="${c}: ${n.delivered} delivered, ${n.pledged} on the way, of ${n.needed} needed">
      <i class="d" data-k="${s.id}|${c}|d" data-w="${pct(n.delivered)}"></i><i class="p" data-k="${s.id}|${c}|p" data-w="${pct(n.pledged)}"></i>
    </div>
    <span class="nums"><b>${n.delivered + n.pledged}</b>/${n.needed} · ${tail}
      <button class="edit" data-need="${esc(s.id)}|${c}" aria-label="Change ${c} need for ${esc(s.name)}">edit</button></span>
  </div>`;
}

function runCard(c) {
  const steps = ['claimed', 'picked_up', 'delivered'];
  const at = steps.indexOf(c.status);
  const splits = c.risk?.splitOptions?.slice(0, 2) ?? [];
  const alts = c.risk?.alternatives?.slice(0, 3) ?? [];
  const splitHtml = splits.length ? `
    <div class="alt-label mono">Split · keep ${splits[0].keepQty}, take ${splits[0].moveQty} on</div>
    <div class="alt">${splits.map((a) => `<button class="btn small split-btn" data-split="${esc(c.id)}|${esc(a.shelterId)}|${a.moveQty}">Keep ${a.keepQty}, send ${a.moveQty} → ${esc(a.name)} <span>${a.km} km · needs ${a.open}</span></button>`).join('')}</div>` : '';
  const altHtml = alts.length ? `
    ${splits.length ? `<div class="alt-label mono">Or redirect all ${c.qty}</div>` : ''}
    <div class="alt">${alts.map((a) => `<button class="btn small" data-redirect="${esc(c.id)}|${esc(a.shelterId)}">→ ${esc(a.name)} <span>${a.km} km · needs ${a.open}</span></button>`).join('')}</div>` : '';
  const risk = c.risk ? `
    <div class="risk-note">${ICON.warn}<span>${esc(c.risk.reason)} ${splits.length || alts.length ? 'Rebalance in one atomic tap:' : 'No other shelter needs this surplus right now. You can release it.'}</span></div>
    ${splitHtml}${altHtml}` : '';
  return `<li class="run mine${c.risk ? ' risk' : ''}">
    <div class="run-top">${qtyBadge(c.qty, c.category)}<div><div class="what">${c.qty} ${esc(c.category)}${c.splitFrom ? ' <span class="pill split-tag">split</span>' : ''}</div>${route(c.pointId, c.shelterId, c.km)}</div></div>
    <div class="track" data-k="track|${c.id}" data-p="${at * 50}%">${steps.map((s, i) => `<span class="${i <= at ? 'on' : ''}">${s.replace('_', ' ')}</span>`).join('')}</div>
    ${risk}
    <div class="actions">
      ${c.status === 'claimed' ? `<button class="btn" data-pickup="${esc(c.id)}">I've picked it up</button>` : ''}
      <button class="btn green" data-deliver="${esc(c.id)}">Delivered</button>
      <button class="btn danger" data-release="${esc(c.id)}">Release</button>
    </div>
  </li>`;
}

// ---------- map ----------
// Label placement per node so nearby labels don't collide: [dx, dy, anchor]
const LABEL = { nizamuddin: [-16, 4, 'end'], saraikalekhan: [16, 4, 'start'], yamunapushta: [16, 4, 'start'], kashmeregate: [0, -17, 'middle'], mayurvihar: [0, 24, 'middle'] };
const lbl = (id, x, y, text, def) => { const [dx, dy, a] = LABEL[id] ?? def; return `<text class="lbl" x="${x + dx}" y="${y + dy}" text-anchor="${a}">${esc(text)}</text>`; };
const RIVER = [[28.70, 77.236], [28.667, 77.241], [28.64, 77.251], [28.615, 77.263], [28.59, 77.272], [28.56, 77.285], [28.53, 77.30]];
function renderMap() {
  const all = [...state.points, ...state.shelters];
  const W = 600, H = 380, pad = 46;
  const lats = all.map((n) => n.lat), lngs = all.map((n) => n.lng);
  const minLat = Math.min(...lats), maxLat = Math.max(...lats), minLng = Math.min(...lngs), maxLng = Math.max(...lngs);
  const k = Math.cos((((minLat + maxLat) / 2) * Math.PI) / 180);
  const sx = (W - 2 * pad) / ((maxLng - minLng) * k), sy = (H - 2 * pad) / (maxLat - minLat), sc = Math.min(sx, sy);
  const ox = (W - (maxLng - minLng) * k * sc) / 2, oy = (H - (maxLat - minLat) * sc) / 2;
  const xy = (lat, lng) => [ox + (lng - minLng) * k * sc, oy + (maxLat - lat) * sc];
  const curve = (a, b, bend = 0.18) => {
    const [x1, y1] = xy(a.lat, a.lng), [x2, y2] = xy(b.lat, b.lng);
    const mx = (x1 + x2) / 2 - (y2 - y1) * bend, my = (y1 + y2) / 2 + (x2 - x1) * bend;
    return `M${x1.toFixed(1)} ${y1.toFixed(1)} Q${mx.toFixed(1)} ${my.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
  };
  const delay = `animation-delay:-${(performance.now() % 1000) / 1000}s`; // keep the march continuous across redraws
  const grid = [];
  for (let x = 0; x <= W; x += 40) grid.push(`<line class="grid-l" x1="${x}" y1="0" x2="${x}" y2="${H}"/>`);
  for (let y = 0; y <= H; y += 40) grid.push(`<line class="grid-l" x1="0" y1="${y}" x2="${W}" y2="${y}"/>`);
  const river = `<polyline class="river" points="${RIVER.map(([a, b]) => xy(a, b).map((v) => v.toFixed(1)).join(',')).join(' ')}"/>`;
  const [rx, ry] = xy(28.625, 77.262);
  const sugg = state.suggestions.map((g, i) => `<path class="sugg-line" data-sl="${i}" d="${curve(P(g.pointId), S(g.shelterId), 0.12)}"/>`).join('');
  const runs = state.claims.filter((c) => ACTIVE.includes(c.status) && P(c.pointId) && S(c.shelterId))
    .map((c) => `<path class="run-line ${c.status}${c.risk ? ' risk' : ''}" style="${delay}" d="${curve(P(c.pointId), S(c.shelterId))}"><title>${esc(c.volunteer)}: ${c.qty} ${esc(c.category)}</title></path>`).join('');
  const over = new Set(state.shelters.filter((s) => Object.values(s.needs).some((n) => n.open < 0)).map((s) => s.id));
  const pts = state.points.map((p) => {
    const [x, y] = xy(p.lat, p.lng);
    return `<g class="node" data-node="${esc(p.id)}"><rect x="${x - 9}" y="${y - 9}" width="18" height="18" rx="5" fill="#2357d9"/>
      <rect x="${x - 4}" y="${y - 3}" width="8" height="6" rx="1" fill="#fff"/>${lbl(p.id, x, y, p.area, [0, 24, 'middle'])}</g>`;
  }).join('');
  const shs = state.shelters.map((s) => {
    const [x, y] = xy(s.lat, s.lng);
    return `<g class="node" data-node="${esc(s.id)}">${over.has(s.id) ? `<circle class="ring" cx="${x}" cy="${y}" r="13"/>` : ''}
      <circle cx="${x}" cy="${y}" r="11" fill="#0e1a3a"/><path d="M${x - 5} ${y + 4}v-5l5-4 5 4v5z" fill="#fff"/>
      ${lbl(s.id, x, y, s.area, [0, -17, 'middle'])}</g>`;
  }).join('');
  $('#map').innerHTML = `${grid.join('')}${river}<text x="${rx + 12}" y="${ry}" font-size="11" font-style="italic" fill="#7fa3cf">Yamuna</text>${sugg}${runs}${pts}${shs}`;
}
function highlight(i, on) {
  document.querySelector(`[data-sl="${i}"]`)?.classList.toggle('show', on);
  const g = state?.suggestions[i];
  if (!g) return;
  for (const id of [g.pointId, g.shelterId]) document.querySelector(`[data-node="${id}"]`)?.classList.toggle('hl', on);
}
$('#suggestions').addEventListener('mouseover', (e) => { const li = e.target.closest('[data-sugg]'); if (li) highlight(li.dataset.sugg, true); });
$('#suggestions').addEventListener('mouseout', (e) => { const li = e.target.closest('[data-sugg]'); if (li && !li.contains(e.relatedTarget)) highlight(li.dataset.sugg, false); });

// ---------- events ----------
const WARM = ['#ffffff', '#ffe2a8', '#ffc061'], GREEN = ['#ffffff', '#b9f0d2', '#4fd197'];
document.addEventListener('click', (e) => {
  const t = e.target.closest('button');
  if (!t) return;
  const d = t.dataset;
  if (d.step) {
    const input = t.parentElement.querySelector('input');
    input.value = Math.max(Number(input.min || 0), Math.min(Number(input.max || 9999), (Number(input.value) || 0) + Number(d.step)));
    return;
  }
  if (d.more !== undefined) { showAll = !showAll; render(true); return; }
  if (d.claim !== undefined) {
    if (!requireName()) return;
    const g = state.suggestions[Number(d.claim)];
    const qty = Number(document.querySelector(`[data-q="${d.claim}"]`).value);
    act(t, () => api('POST', '/api/claims', { claimId: uid(), pointId: g.pointId, shelterId: g.shelterId, category: g.category, qty, volunteer: me() }),
      `Run claimed: ${qty} ${g.category}. Head to ${P(g.pointId).name}.`, ['#ffffff', '#cfe1ff', '#9cc0ff']);
  } else if (d.pickup) act(t, () => api('POST', `/api/claims/${d.pickup}/pickup`, { volunteer: me() }), 'Marked as picked up. Safe travels!', WARM);
  else if (d.deliver) act(t, () => api('POST', `/api/claims/${d.deliver}/deliver`, { volunteer: me() }), 'Delivered. Someone sleeps warmer tonight.', GREEN);
  else if (d.release) act(t, () => api('POST', `/api/claims/${d.release}/release`, { volunteer: me() }), 'Released. The items are back in stock.');
  else if (d.redirect) {
    const [id, shelterId] = d.redirect.split('|');
    act(t, () => api('POST', `/api/claims/${id}/redirect`, { volunteer: me(), shelterId }), `Redirected to ${S(shelterId).name}.`, WARM);
  } else if (d.split) {
    const [id, shelterId, qty] = d.split.split('|');
    act(t, () => api('POST', `/api/claims/${id}/split`, { splitId: uid(), volunteer: me(), shelterId, qty: Number(qty) }),
      `Split run: ${qty} redirected to ${S(shelterId).name}.`, WARM);
  } else if (d.need) openNeed(...d.need.split('|'));
});
document.addEventListener('change', (e) => {
  const sid = e.target.dataset?.addneed;
  if (sid && e.target.value) openNeed(sid, e.target.value);
});

const dlg = $('#need-dialog');
function openNeed(shelterId, cat) {
  const s = S(shelterId), n = s.needs[cat];
  $('#need-title').textContent = `${s.name}: ${cat}`;
  $('#need-hint').textContent = n ? `${n.delivered} delivered and ${n.pledged} on the way. Lowering the need below that flags the runs heading here.` : 'This shelter has not asked for these yet.';
  $('#need-input').value = n?.needed ?? 10;
  dlg.dataset.target = `${shelterId}|${cat}`;
  dlg.returnValue = '';
  dlg.showModal();
}
dlg.addEventListener('close', () => {
  if (dlg.returnValue !== 'save') return render(true);
  const [shelterId, cat] = dlg.dataset.target.split('|');
  const needed = Number($('#need-input').value);
  act(null, () => api('PUT', `/api/shelters/${shelterId}/needs/${cat}`, { needed }), `${S(shelterId).name} now needs ${needed} ${cat}.`);
});

$('#donate').addEventListener('submit', (e) => {
  e.preventDefault();
  const btn = e.submitter, qty = Number($('#d-qty').value), cat = $('#d-cat').value, point = $('#d-point').value;
  act(btn, () => api('POST', `/api/points/${point}/stock`, { category: cat, qty }), `Logged ${qty} ${cat} at ${P(point).name}.`, GREEN);
});
$('#reset').addEventListener('click', (e) => {
  if (confirm('Reset the board to demo data? All runs will be cleared.')) act(e.currentTarget, () => api('POST', '/api/reset'), 'Board reset.');
});

// Two volunteers on two phones tap "Claim" on the same bundle at the same instant.
$('#race').addEventListener('click', async (e) => {
  const btn = e.currentTarget, g = state?.suggestions[0];
  if (!g) return toast('No open runs to race for.', 'bad');
  btn.classList.add('loading');
  const body = (volunteer) => ({ claimId: uid(), pointId: g.pointId, shelterId: g.shelterId, category: g.category, qty: g.qty, volunteer });
  toast(`Asha and Rohan both tap Claim on ${g.qty} ${g.category} at the same moment…`);
  const results = await Promise.allSettled([api('POST', '/api/claims', body('Asha')), api('POST', '/api/claims', body('Rohan'))]);
  btn.classList.remove('loading');
  results.forEach((r, i) => {
    const who = i ? 'Rohan' : 'Asha';
    setTimeout(() => r.status === 'fulfilled' ? toast(`${who}: got it`, 'ok') : toast(`${who}: ${r.reason.message}`, 'bad', { shake: true }), 250 + i * 250);
  });
  burstFrom(btn);
  refresh();
});

refresh(true);
setInterval(() => { if (!busy && !dlg.open && document.visibilityState === 'visible') refresh(); }, 4000);
