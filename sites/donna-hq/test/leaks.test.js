'use strict';
// Revenue Leak Reports: built from the research reply (verbatim quotes with a source only), signed links, the page shows
// the business's own facts, a forged link shows nothing, the first view pings the owner once, and the outreach draft links it.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');
const { createApi } = require('../api');
const { MemoryStore } = require('../api/store');
const ADMIN = 'admin-test';

async function boot() {
  const sent = [];
  const fetchImpl = async (url, opt = {}) => {
    sent.push({ url: String(url), opt });
    const j = o => ({ ok: true, status: 200, text: async () => JSON.stringify(o) });
    if (String(url).includes('api.anthropic.com')) {
      const b = JSON.parse(opt.body); const sys = b.system; let text = 'ok';
      if (sys.includes('prospect scout')) text = JSON.stringify([{ company: 'Glebe Plumbing', website: 'https://glebeplumbing.example', phone: '613-555-0101', city: 'Ottawa', why: 'small team' }]);
      else if (sys.includes('check one prospect')) text = JSON.stringify({ email: 'info@glebeplumbing.example', email_page: 'https://glebeplumbing.example/contact', score: 82, reason: 'owner-run', personal_line: '24/7 emergency service' });
      else if (sys.includes('Revenue Leak Report')) text = JSON.stringify({ quotes: [{ text: 'Called three times, nobody picked up or called back.', source: 'Google', url: 'https://maps.example/r/1', date: 'Oct 2026' }, { text: 'Made up quote with no source', source: 'Google', url: '' }], online_booking: false, after_hours: false, live_chat: false, reply_promise: '', site_notes: 'Phone number only, no booking form.', fixes: ['Answer every call day and night', 'Text back missed callers in minutes', 'Online booking into your calendar'] });
      else if (sys.includes('You write emails')) { const u = b.messages[0].content; const link = (u.match(/https:\/\/hq\.test\/api\/public\/donna\/leak\?\S+/) || [''])[0]; text = JSON.stringify({ subject: 'Your leak report', body: `Hi, I made you a one-page report.\n${link}\nDonna` }); }
      return j({ content: [{ type: 'text', text }], usage: { input_tokens: 100, output_tokens: 50, server_tool_use: { web_search_requests: 1 } } });
    }
    if (String(url).includes('api.telegram.org')) return j({ ok: true });
    return j({});
  };
  const api = createApi({ store: new MemoryStore(), fetchImpl, clock: () => '2026-12-09T15:00:00.000Z',
    env: { DONNA_ADMIN_TOKEN: ADMIN, DONNA_APP_KEY: crypto.randomBytes(32).toString('base64'), ANTHROPIC_API_KEY: 'sk-ant', PUBLIC_URL: 'https://hq.test' } });
  await api.ctx.ensureDonna();
  const server = http.createServer((req, res) => { let raw = ''; req.on('data', d => (raw += d)); req.on('end', () => api.handle(req, res, raw)); });
  await new Promise(r => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, p, body, auth = true) => {
    const r = await fetch(base + p, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(auth ? { authorization: 'Bearer ' + ADMIN } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const t = await r.text(); let b; try { b = JSON.parse(t); } catch { b = t; } return { status: r.status, body: b, headers: r.headers };
  };
  return { api, sent, call, close: () => new Promise(r => server.close(r)) };
}

test('leak report: built for good fits, real quotes only, signed page, first view pings once, linked in the first email', async () => {
  const t = await boot();
  try {
    await t.call('PATCH', '/admin/office/settings', { targets: { niches: ['plumbing'], cities: ['Ottawa'], per_day: 1 }, booking: { link: 'https://cal.com/donna/audit' } });
    await t.call('POST', '/admin/office/run/scout');
    await t.call('POST', '/admin/office/run/qualifier');
    const [p] = (await t.call('GET', '/admin/office/prospects')).body;
    assert.ok(p.leak_url, 'report link exposed to HQ'); assert.equal(p.leak_quotes, 1, 'a quote without a source is dropped');
    assert.match(p.leak_url, /preview=1$/, 'HQ link does not count as the prospect opening it');
    await t.call('GET', p.leak_url.replace('https://hq.test/api', ''), undefined, false);
    assert.equal((await t.call('GET', '/admin/office/inbox')).body.filter(i => /opened their Leak Report/.test(i.title || i.subject || '')).length, 0, 'owner preview pings nobody');
    const path = p.leak_url.replace('https://hq.test/api', '').replace('&preview=1', '');
    const page = await t.call('GET', path, undefined, false);
    assert.equal(page.status, 200); assert.match(page.headers.get('content-type'), /text\/html/); assert.match(page.headers.get('x-robots-tag'), /noindex/);
    assert.match(page.body, /Glebe Plumbing/); assert.match(page.body, /nobody picked up or called back/); assert.doesNotMatch(page.body, /Made up quote/);
    assert.match(page.body, /No online booking found/); assert.match(page.body, /cal\.com\/donna\/audit/); assert.match(page.body, /unsubscribe\?c=/);
    await t.call('GET', path, undefined, false);
    const pings = (await t.call('GET', '/admin/office/inbox')).body.filter(i => /opened their Leak Report/.test(i.title || i.subject || ''));
    assert.equal(pings.length, 1, 'owner pinged once, not per view');
    const forged = await t.call('GET', path.replace(/s=[0-9a-f]+/, 's=' + '0'.repeat(24)), undefined, false);
    assert.match(forged.body, /not valid/); assert.doesNotMatch(forged.body, /Glebe/);
    await t.call('POST', '/admin/office/run/writer');
    const [a] = (await t.call('GET', '/admin/office/approvals?status=pending')).body;
    assert.match(a.body, /\/api\/public\/donna\/leak\?c=/, 'the first email links their report');
    const brief = (await t.call('POST', '/admin/office/run/briefing')).body;
    assert.match(JSON.stringify(brief), /1 prospects found, 1 Leak Reports made, 0 emails sent, 1 reports opened/, JSON.stringify(brief));
  } finally { await t.close(); }
});
