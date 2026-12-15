'use strict';
// Inbound sellers: the page, express consent required (not pre-ticked), owner alerted at once, research first in line,
// Mike's callback held until the owner approves the opener, then placed with that opener; feed hands leads to the pipeline.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const crypto = require('crypto');
const { createApi } = require('../api/index.js');
const { MemoryStore } = require('../api/store.js');

async function boot() {
  let clock = '2026-12-15T16:00:00.000Z';   // 11:00 in Ottawa
  const sent = [], outbound = [];
  const reply = (b, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(b), json: async () => b });
  const fetchImpl = async (url, opt = {}) => {
    if (url.includes('api.telegram.org')) { sent.push(JSON.parse(opt.body)); return reply({ ok: true }); }
    if (url.endsWith('/convai/phone-numbers')) return reply({ phone_number_id: 'phnum_1' });
    if (url.endsWith('/convai/twilio/outbound-call')) { outbound.push(JSON.parse(opt.body)); return reply({ conversation_id: 'conv1' }); }
    if (url.includes('IncomingPhoneNumbers.json?')) return reply({ incoming_phone_numbers: [] });
    if (url.includes('/convai/conversations?')) return reply({ conversations: [] });
    if (url.includes('/convai/conversations/')) return reply({ status: 'processing' });
    return reply({});
  };
  const api = createApi({ store: new MemoryStore(), fetchImpl, clock: () => clock,
    env: { NODE_ENV: 'test', PUBLIC_URL: 'https://hq.test', DONNA_ADMIN_TOKEN: 'admin', DONNA_APP_KEY: crypto.randomBytes(32).toString('base64'), TELEGRAM_BOT_TOKEN: 'tg', DONNA_OWNER_CHAT_ID: '42', ELEVENLABS_API_KEY: 'xi', TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'tok', TWILIO_FROM_NUMBER: '+16135550100', RE_FEED_TOKEN: 'feedtok' } });
  await api.ctx.ensureDonna();
  const server = http.createServer((req, res) => { let raw = ''; req.on('data', d => (raw += d)); req.on('end', () => api.handle(req, res, raw)); });
  await new Promise(r => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const go = async (method, p, body, headers = {}) => { const res = await fetch(base + p, { method, headers, body }); const t = await res.text(); let b; try { b = JSON.parse(t); } catch { b = t; } return { status: res.status, body: b }; };
  const form = o => go('POST', '/public/re/sell', new URLSearchParams(o).toString(), { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '1.2.3.4' });
  return { api, sent, outbound, go, form, setNow: v => (clock = v), close: () => new Promise(r => server.close(r)) };
}
const LEAD = { address: '12 Main St', city: 'Smiths Falls', province: 'Ontario', type: 'Detached house', beds: '3', condition: 'Needs major repairs', timeline: 'ASAP (under 30 days)', notes: 'inherited, roof leaks', name: 'Dana Roy', phone: '613-555-0142', consent: 'yes' };

test('page: consent box is required and not pre-ticked; no consent = no lead', async () => {
  const t = await boot();
  try {
    const p = await t.go('GET', '/public/re/sell');
    assert.equal(p.status, 200); assert.match(p.body, /name="consent"[^>]*required/); assert.ok(!/name="consent"[^>]*checked/.test(p.body));
    assert.match(p.body, /including automated calls and texts/); assert.ok(!/testimonial|\d+ homes bought/i.test(p.body), 'no made-up proof');
    const r = await t.form({ ...LEAD, consent: '' });
    assert.match(r.body, /tick the box/);
    assert.equal((await t.api.ctx.store.find('realestate', 'seller_inbound', {})).length, 0);
    await t.form({ ...LEAD, website: 'spam.com' });
    assert.equal((await t.api.ctx.store.find('realestate', 'seller_inbound', {})).length, 0, 'honeypot');
  } finally { await t.close(); }
});

test('lead: owner alerted, research first in line, call held until the opener is approved, then placed with it; feed hands it on', async () => {
  const t = await boot();
  try {
    const r = await t.form(LEAD);
    assert.match(r.body, /Got it, thank you/);
    const [lead] = await t.api.ctx.store.find('realestate', 'seller_inbound', {});
    assert.equal(lead.phone, '+16135550142'); assert.equal(lead.consent.calls_texts, true);
    assert.ok(t.sent.some(m => /NEW SELLER LEAD/.test(m.text) && /12 Main St, Smiths Falls/.test(m.text) && /approve his callback opener/.test(m.text)));
    const [rl] = await t.api.ctx.store.find('realestate', 're_leads', {}); assert.equal(rl.status, 'INBOUND'); assert.equal(rl.rank, -1);
    const [call] = await t.api.ctx.store.find('realestate', 'seller_calls', {}); assert.equal(call.inbound_form, true); assert.equal(call.listing_url, '');
    const C = t.api.ctx.mod.calls;
    const r1 = await C.tick(); assert.equal(r1.held_form, 1); assert.equal(t.outbound.length, 0, 'no call before the owner approves the opener');
    await t.go('PATCH', '/admin/re/sellers/settings', JSON.stringify({ form_opener_ok: true }), { authorization: 'Bearer admin', 'content-type': 'application/json' });
    const r2 = await C.tick(); assert.ok(r2.calling, JSON.stringify(r2));
    assert.match(t.outbound[0].conversation_initiation_client_data.conversation_config_override.agent.first_message, /on behalf of Mo Alafandi, regarding your property at 12 Main St, Smiths Falls/);
    const f = await t.go('GET', '/public/re/feed/inbound', undefined, { authorization: 'Bearer feedtok' });
    assert.equal(f.body.leads[0].key, `inbound:${lead.id}`); assert.equal(f.body.leads[0].timeline, 'ASAP (under 30 days)');
    assert.equal((await t.go('GET', '/public/re/feed/inbound', undefined, { authorization: 'Bearer nope' })).status, 401);
  } finally { await t.close(); }
});

test('listing calls unchanged: still need a listing url', async () => {
  const t = await boot();
  try {
    const r = await t.go('POST', '/admin/calls', JSON.stringify({ phone: '6135550199', address: '1 A St' }), { authorization: 'Bearer admin', 'content-type': 'application/json' });
    assert.equal(r.status, 400); assert.match(r.body.error, /listing_url is required/);
  } finally { await t.close(); }
});
