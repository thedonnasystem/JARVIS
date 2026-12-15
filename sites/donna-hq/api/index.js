'use strict';
// Donna App API. Mounted by server.js under /api. No framework, no dependencies: Node 20+ only.
//
// Access:
//   admin     - Donna HQ (DONNA_ADMIN_TOKEN bearer, or the HQ login cookie). Can act on any business.
//   business  - a business's own app token (Bearer dk_...). Only ever sees its own business.
//   public    - website forms (lead, job application). Rate limited, no data returned.
//   hook      - Twilio / Retell / Meta / Stripe webhooks. Signature checked against that business's keys.
const L = require('./lib');
const S = require('./store');
const { Integrations } = require('./integrations');

const MODULES = ['tenants', 'crm', 'messaging', 'bookings', 'receptionist', 'orders', 'automations', 'social', 'ads', 'recruiting', 'billing', 'ai', 'hq', 'office', 'studio', 'autopilot', 'leaks', 'connect', 'research', 'calls', 'sellers', 'label'];

function createApi({ store, env = process.env, fetchImpl, adminCheck, clock } = {}) {
  store = store || S.fromEnv(env);
  const ctx = {
    store, env, L, S,
    now: clock || (() => new Date().toISOString()),
    integrations: new Integrations(store, env, fetchImpl),
    handlers: {},          // event type -> [fn(tenant, event)]
    mod: {},
  };
  ctx.on = (type, fn) => (ctx.handlers[type] = ctx.handlers[type] || []).push(fn);
  // Every important thing that happens is an event: it lands on the contact's timeline and drives automations.
  ctx.event = async (tenant, type, data = {}) => {
    const ev = await store.insert(tenant, 'events', { type, ...data, at: ctx.now() });
    for (const fn of ctx.handlers[type] || []) { try { await fn(tenant, ev); } catch (e) { console.error('handler failed', type, e.message); } }
    for (const fn of ctx.handlers['*'] || []) { try { await fn(tenant, ev); } catch (e) { console.error('handler failed *', e.message); } }
    return ev;
  };
  ctx.settings = async (tenant) => (await store.get(S.SYSTEM, 'businesses', tenant)) || null;

  const routes = [];
  const add = (method, pattern, fn, access = 'business') => {
    const keys = []; const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '/?$');
    routes.push({ method, re, keys, fn, access });
  };
  const r = { get: (p, f, a) => add('GET', p, f, a), post: (p, f, a) => add('POST', p, f, a), patch: (p, f, a) => add('PATCH', p, f, a), put: (p, f, a) => add('PUT', p, f, a), del: (p, f, a) => add('DELETE', p, f, a) };
  for (const m of MODULES) ctx.mod[m] = require('./modules/' + m)(r, ctx);

  // simple per-ip limiter for public endpoints
  const hits = new Map();
  const limited = (ip, max = 20) => { const t = Date.now(), w = hits.get(ip) || []; const f = w.filter(x => t - x < 60000); f.push(t); hits.set(ip, f); if (hits.size > 5000) hits.clear(); return f.length > max; };

  async function auth(req, access, params) {
    if (access === 'public' || access === 'hook') return { role: access };
    const h = req.headers.authorization || '';
    const bearer = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    const isAdmin = (env.DONNA_ADMIN_TOKEN && bearer && L.eq(bearer, env.DONNA_ADMIN_TOKEN)) || (adminCheck && adminCheck(req));
    if (isAdmin) return { role: 'admin' };
    if (access === 'admin') throw new L.HttpError(401, 'admin only');
    if (!bearer) throw new L.HttpError(401, 'sign in required');
    const [t] = await store.find(S.SYSTEM, 'access_tokens', { hash: L.sha(bearer), revoked: false });
    if (!t) throw new L.HttpError(401, 'invalid token');
    if (params.biz && params.biz !== t.business) throw new L.HttpError(403, 'not your business');
    return { role: t.role || 'owner', business: t.business, user: t.label };
  }

  async function handle(req, res, raw) {
    const u = new URL(req.url, 'http://x');
    const path = u.pathname.replace(/^\/api/, '') || '/';
    const send = (status, body, headers = {}) => {
      const isText = typeof body === 'string', isBuf = Buffer.isBuffer(body);
      res.writeHead(status, { 'content-type': isText ? (headers['content-type'] || 'text/plain; charset=utf-8') : isBuf ? (headers['content-type'] || 'application/octet-stream') : 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
      res.end(isText || isBuf ? body : JSON.stringify(body));
    };
    try {
      let match = null, wrongMethod = false;
      for (const rt of routes) { const m = rt.re.exec(path); if (!m) continue; if (rt.method !== req.method) { wrongMethod = true; continue; } match = { rt, m }; break; }
      if (!match) return send(wrongMethod ? 405 : 404, { error: wrongMethod ? 'method not allowed' : 'no such endpoint' });
      const params = {}; match.rt.keys.forEach((k, i) => (params[k] = decodeURIComponent(match.m[i + 1])));
      const ip = String(req.headers['x-forwarded-for'] || req.socket && req.socket.remoteAddress || '').split(',')[0].trim();
      if (match.rt.access === 'public' && limited(ip)) return send(429, { error: 'too many requests' });
      const who = await auth(req, match.rt.access, params);
      if (params.biz && match.rt.access !== 'public' && match.rt.access !== 'hook') {
        if (!(await ctx.settings(params.biz))) throw L.notFound('no such business');
      }
      const ctype = String(req.headers['content-type'] || '');
      let body = {};
      if (raw && raw.length) {
        if (ctype.includes('application/json')) { try { body = JSON.parse(raw); } catch { throw L.bad('invalid JSON'); } }
        else if (ctype.includes('application/x-www-form-urlencoded')) body = Object.fromEntries(new URLSearchParams(raw));
      }
      const out = await match.rt.fn({ params, query: Object.fromEntries(u.searchParams), body, raw: raw || '', req, who, url: u, send });
      if (out === undefined) return;               // handler already responded
      if (out && out.__raw) {
        // Byte ranges (Dec 13 2026): iPhone Safari won't play a <video> unless the server answers Range requests with 206.
        const rg = Buffer.isBuffer(out.body) && /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim());
        if (rg && (rg[1] || rg[2])) {
          const size = out.body.length;
          let start = rg[1] ? +rg[1] : Math.max(0, size - +rg[2]), end = rg[1] && rg[2] ? Math.min(+rg[2], size - 1) : size - 1;
          if (start >= size || start > end) return send(416, '', { 'content-range': `bytes */${size}` });
          return send(206, out.body.subarray(start, end + 1), { ...out.headers, 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${size}` });
        }
        return send(out.status || 200, out.body, Buffer.isBuffer(out.body) ? { 'accept-ranges': 'bytes', ...out.headers } : out.headers);
      }
      send(req.method === 'POST' && out && out.id && !out.ok ? 201 : 200, out);
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) console.error('api error', req.method, path, e.stack || e.message);
      send(status, { error: status >= 500 && !(e instanceof L.HttpError) ? 'server error' : e.message, ...(e.extra || {}) });
    }
  }

  // Background work: due follow-up steps, scheduled texts, review requests, monthly invoices, ad syncs.
  let ticking = false;
  async function tick() {
    if (ticking) return { skipped: 'previous run still going' };
    ticking = true;
    try { return await tickOnce(); } finally { ticking = false; }
  }
  async function tickOnce() {
    const results = {};
    for (const m of MODULES) if (ctx.mod[m] && ctx.mod[m].tick) {
      try { results[m] = await ctx.mod[m].tick(); } catch (e) { results[m] = { error: e.message }; console.error('tick failed', m, e.message); }
    }
    return results;
  }
  ctx.runTick = tick;
  let timer = null;
  const start = (ms = 60000) => { if (!timer) { timer = setInterval(() => tick().catch(() => {}), ms); if (timer.unref) timer.unref(); } };
  const stop = () => { if (timer) clearInterval(timer); timer = null; };

  return { handle, tick, start, stop, ctx, routes };
}

module.exports = { createApi };
