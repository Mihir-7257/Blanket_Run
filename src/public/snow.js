// Pixel snow: a low-resolution canvas scaled up with crisp pixels. Flakes fall,
// drift with a slow wind, and settle into small drifts along the top edge of any
// element marked [data-snowcap]. burst(x, y) throws a puff of flakes (used on claim).
export function createSnow(canvas, { scale = 3 } = {}) {
  const ctx = canvas.getContext('2d');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let W = 0, H = 0, flakes = [], sparks = [], t = 0, last = performance.now();
  const caps = new WeakMap(); // element -> { w, h: Float32Array, max: Float32Array }

  function resize() {
    W = Math.ceil(innerWidth / scale); H = Math.ceil(innerHeight / scale);
    canvas.width = W; canvas.height = H;
    const want = Math.round((W * H) / (reduced ? 2400 : 700));
    while (flakes.length < want) flakes.push(flake(true));
    flakes.length = want;
  }
  function flake(anywhere) {
    const near = Math.random() < 0.25; // a few bigger, faster "close" flakes
    return {
      x: Math.random() * W, y: anywhere ? Math.random() * H : -2 - Math.random() * 20,
      vy: near ? 0.35 + Math.random() * 0.3 : 0.12 + Math.random() * 0.2,
      s: near ? 2 : 1, ph: Math.random() * 6.28, sway: 0.15 + Math.random() * 0.3,
      a: near ? 0.95 : 0.55 + Math.random() * 0.35,
    };
  }
  // A drift profile: thicker in the middle, ragged edges, a little noise.
  function capFor(el, w) {
    let c = caps.get(el);
    if (c && c.w === w) return c;
    const h = new Float32Array(w), max = new Float32Array(w);
    const seed = Math.random() * 100;
    for (let i = 0; i < w; i++) {
      const edge = Math.min(i, w - 1 - i);
      const taper = Math.min(1, edge / 4);
      const noise = 0.5 + 0.5 * Math.sin(i * 0.21 + seed) * Math.sin(i * 0.067 + seed * 2);
      max[i] = Math.max(0, (3 + noise * 4 + (Math.sin(i * 0.9 + seed) > 0.6 ? 1 : 0)) * taper);
      h[i] = max[i] * (0.55 + 0.25 * noise); // start with a light dusting
    }
    c = { w, h, max }; caps.set(el, c);
    return c;
  }

  function frame(now) {
    const dt = Math.min(3, (now - last) / 16.67); last = now; t += dt * 0.01;
    const wind = Math.sin(t * 0.7) * 0.12 + 0.05;
    const inset = 3; // keep drifts off the rounded corners
    const targets = [];
    for (const el of document.querySelectorAll('[data-snowcap]')) {
      const r = el.getBoundingClientRect();
      if (r.bottom < 0 || r.top > innerHeight || r.width < 20) continue;
      const l = Math.round(r.left / scale) + inset, w = Math.round(r.width / scale) - inset * 2, top = Math.round(r.top / scale);
      if (w > 4) targets.push({ l, w, top, cap: capFor(el, w) });
    }

    ctx.clearRect(0, 0, W, H);
    for (const f of flakes) {
      const py = f.y;
      f.y += f.vy * dt;
      f.x += (Math.sin(f.ph + t * 3) * f.sway * 0.3 + wind) * dt;
      if (f.x < -2) f.x += W + 4; else if (f.x > W + 2) f.x -= W + 4;
      let landed = false;
      if (f.s === 1) {
        for (const g of targets) {
          const col = Math.floor(f.x - g.l);
          if (col < 0 || col >= g.w) continue;
          const surface = g.top - g.cap.h[col];
          if (py < surface && f.y >= surface) {
            const { h, max } = g.cap;
            if (h[col] < max[col]) {
              h[col] = Math.min(max[col], h[col] + 0.6);
              if (col > 0) h[col - 1] = Math.min(max[col - 1], h[col - 1] + 0.25);
              if (col < g.w - 1) h[col + 1] = Math.min(max[col + 1], h[col + 1] + 0.25);
            }
            landed = Math.random() < 0.7; // some flakes tumble past the edge
            break;
          }
        }
      }
      if (landed || f.y > H + 2) Object.assign(f, flake(false));
      ctx.globalAlpha = f.a;
      ctx.fillStyle = '#fff';
      ctx.fillRect(Math.round(f.x), Math.round(f.y), f.s, f.s);
    }

    // drifts
    ctx.globalAlpha = 1;
    for (const g of targets) {
      const { h } = g.cap;
      for (let i = 0; i < g.w; i++) {
        const hh = Math.round(h[i]);
        if (hh <= 0) continue;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(g.l + i, g.top - hh, 1, hh);
        ctx.fillStyle = '#d3e3f5'; // crisp outline on top so drifts read against light backgrounds
        ctx.fillRect(g.l + i, g.top - hh - 1, 1, 1);
        ctx.fillStyle = '#dbe8f7'; // a touch of shadow where snow meets the card
        ctx.fillRect(g.l + i, g.top - 1, 1, 1);
      }
    }

    // bursts
    for (let i = sparks.length - 1; i >= 0; i--) {
      const s = sparks[i];
      s.vy += 0.035 * dt; s.x += s.vx * dt; s.y += s.vy * dt; s.life -= dt;
      if (s.life <= 0) { sparks.splice(i, 1); continue; }
      ctx.globalAlpha = Math.min(1, s.life / 25);
      ctx.fillStyle = s.c;
      ctx.fillRect(Math.round(s.x), Math.round(s.y), s.s, s.s);
      if (s.s === 2) { ctx.fillRect(Math.round(s.x) - 1, Math.round(s.y) + 0.5, 1, 1); ctx.fillRect(Math.round(s.x) + 2, Math.round(s.y) + 0.5, 1, 1); }
    }
    ctx.globalAlpha = 1;
    requestAnimationFrame(frame);
  }

  addEventListener('resize', resize);
  resize();
  requestAnimationFrame(frame);

  return {
    burst(x, y, n = 28, colors = ['#ffffff', '#cfe1ff', '#9cc0ff']) {
      if (reduced) return;
      for (let i = 0; i < n; i++) {
        const a = Math.random() * Math.PI * 2, v = 0.6 + Math.random() * 1.6;
        sparks.push({ x: x / scale, y: y / scale, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 1.1,
          life: 40 + Math.random() * 40, s: Math.random() < 0.35 ? 2 : 1, c: colors[i % colors.length] });
      }
    },
  };
}
