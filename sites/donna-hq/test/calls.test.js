'use strict';
// Seller calls: only listed properties, legal hours in the seller's time zone, one at a time, do-not-call honoured,
// results to the owner with the 70% offer number; the Twilio number is imported into ElevenLabs server-side once.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const crypto = require('crypto');
const { createApi } = require('../api/index.js');
const { MemoryStore } = require('../api/store.js');

async function boot(env = {}, convo = {}) {
  let clock = '2026-12-14T16:00:00.000Z';   // 11:00 Toronto
  const calls = [], sent = [];
  const reply = (b, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(b), json: async () => b });
  const fetchImpl = async (url, opt = {}) => {
    calls.push({ url, opt });
    if (url.includes('api.telegram.org')) { sent.push({ url, opt }); return reply({ ok: true }); }
    if (url.endsWith('/convai/phone-numbers')) return reply({ phone_number_id: 'phnum_1' });
    if (url.endsWith('/convai/twilio/outbound-call')) return reply({ success: true, conversation_id: 'conv_' + calls.length, callSid: 'CA1' });
    if (url.includes('/convai/conversations/')) return reply(convo.next || { status: 'processing' });
    return reply({});
  };
  const api = createApi({ store: new MemoryStore(), fetchImpl, clock: () => clock,
    env: { NODE_ENV: 'test', PUBLIC_URL: 'https://hq.test', DONNA_ADMIN_TOKEN: 'admin', DONNA_APP_KEY: crypto.randomBytes(32).toString('base64'), TELEGRAM_BOT_TOKEN: 'tg', DONNA_OWNER_CHAT_ID: '42', ELEVENLABS_API_KEY: 'xi', TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'tok', TWILIO_FROM_NUMBER: '+16135550100', ...env } });
  await api.ctx.ensureDonna();
  const server = http.createServer((req, res) => { let raw = ''; req.on('data', d => (raw += d)); req.on('end', () => api.handle(req, res, raw)); });
  await new Promise(r => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, p, body) => { const res = await fetch(base + p, { method, headers: { authorization: 'Bearer admin', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }); const t = await res.text(); let b; try { b = JSON.parse(t); } catch { b = t; } return { status: res.status, body: b }; };
  return { api, calls, sent, call, convo, setNow: v => (clock = v), close: () => new Promise(r => server.close(r)) };
}

test('seller calls: listing-only, legal hours by time zone, one at a time, do-not-call, result with the 70% number', async () => {
  const t = await boot();
  try {
    const C = t.api.ctx.mod.calls;
    assert.equal((await t.call('POST', '/admin/calls', { phone: '613-555-0101', address: '12 Main St' })).status, 400, 'no listing, no call');
    const a = (await t.call('POST', '/admin/calls', { phone: '(613) 555-0101', address: '12 Main St, Ottawa', listing_url: 'https://www.kijiji.ca/v-house/1', arv: 400000, repairs: 40000, asking: 330000 })).body;
    assert.equal(a.phone, '+16135550101');
    assert.match((await t.call('POST', '/admin/calls', { phone: '6135550101', address: '12 main st, ottawa', listing_url: 'https://www.kijiji.ca/v-house/1' })).body.skipped, /already/);
    await t.call('POST', '/admin/calls', { phone: '780-555-0102', address: '9 Jasper Ave', listing_url: 'https://www.kijiji.ca/v-house/2' });

    t.setNow('2026-12-14T13:00:00.000Z');   // 08:00 Toronto, 06:00 Edmonton: too early for both
    assert.deepEqual(await C.tick(), { finished: 0, idle: true });
    t.setNow('2026-12-14T16:00:00.000Z');   // 11:00 Toronto, 09:00 Edmonton
    const r1 = await C.tick();
    assert.equal(r1.calling, a.id, 'Toronto is in hours; Edmonton (9am) is not yet');
    const oc = t.calls.find(c => c.url.endsWith('/twilio/outbound-call'));
    const body = JSON.parse(oc.opt.body);
    assert.equal(body.agent_phone_number_id, 'phnum_1'); assert.equal(body.to_number, '+16135550101');
    assert.equal(body.conversation_initiation_client_data.dynamic_variables.address, '12 Main St, Ottawa');
    assert.equal(JSON.parse(t.calls.find(c => c.url.endsWith('/phone-numbers')).opt.body).sid, 'AC1', 'Twilio number imported server-side');
    t.setNow('2026-12-14T17:30:00.000Z');   // 10:30 Edmonton, but a call is still in progress
    assert.equal((await C.tick()).waiting, 'a call is in progress', 'one at a time');

    t.convo.next = { status: 'done', transcript: [{ role: 'agent', message: 'Hey this is Mike' }, { role: 'user', message: 'yeah still for sale' }],
      analysis: { transcript_summary: 'Seller relocating, flexible.', data_collection_results: { still_available: { value: 'yes' }, reason_selling: { value: 'moving for work' }, timeline: { value: 'within a month' }, condition: { value: 'needs roof' }, price_flexibility: { value: 'some room' }, callback_time: { value: 'tomorrow 6pm' }, do_not_call: { value: false }, motivation_score: { value: 8 } } } };
    const r2 = await C.tick();
    assert.equal(r2.finished, 1);
    const msg = JSON.parse(t.sent.pop().opt.body).text;
    assert.match(msg, /12 Main St/); assert.match(msg, /Why selling: moving for work/); assert.match(msg, /Motivation: 8\/10/);
    assert.match(msg, /max offer .*: \$225,000/, '400k × 70% − 40k − 15k fee');
    assert.match(msg, /Call them back: tomorrow 6pm at \+16135550101/);
    assert.equal(r2.calling !== undefined, true, 'then the Edmonton call goes (10:30 there)');

    t.convo.next = { status: 'done', transcript: [{ role: 'user', message: 'not interested, dont call me' }], analysis: { data_collection_results: { do_not_call: { value: true } } } };
    await C.tick();
    assert.equal((await t.api.ctx.store.find('realestate', 'dnc', { phone: '+17805550102' })).length, 1, 'never called again');
    assert.match((await t.call('POST', '/admin/calls', { phone: '7805550102', address: 'Other place', listing_url: 'https://www.kijiji.ca/v-house/3' })).body.skipped, /do-not-call/);
  } finally { await t.close(); }
});

test('no answer: one retry the next day, then stop; daily cap; nothing without a Twilio number', async () => {
  const t = await boot({ TWILIO_FROM_NUMBER: '' });
  try {
    const C = t.api.ctx.mod.calls;
    await t.call('POST', '/admin/calls', { phone: '6135550109', address: '1 A St', listing_url: 'https://kijiji.ca/x' });
    assert.match((await C.tick()).held, /Twilio number/);
    assert.equal(C.tzOf('+19025550000'), 'America/Halifax'); assert.equal(C.tzOf('+17095550000'), 'America/St_Johns');
  } finally { await t.close(); }
  const u = await boot();
  try {
    const C = u.api.ctx.mod.calls;
    const c = (await u.call('POST', '/admin/calls', { phone: '6135550110', address: '2 B St', listing_url: 'https://kijiji.ca/y' })).body;
    await C.tick();
    u.convo.next = { status: 'done', transcript: [{ role: 'agent', message: 'Hey this is Mike' }], analysis: {} };
    await C.tick();
    let rec = await u.api.ctx.store.get('realestate', 'seller_calls', c.id);
    assert.equal(rec.status, 'queued'); assert.ok(rec.next_at > '2026-12-15');
    u.setNow('2026-12-15T16:00:00.000Z'); u.convo.next = { status: 'processing' };
    await C.tick();
    u.convo.next = { status: 'done', transcript: [], analysis: {} };
    await C.tick();
    rec = await u.api.ctx.store.get('realestate', 'seller_calls', c.id);
    assert.equal(rec.status, 'no_answer', 'two tries, then stop');
    await u.call('PATCH', '/admin/calls/settings', { daily_cap: 0 });
    await u.call('POST', '/admin/calls', { phone: '6135550111', address: '3 C St', listing_url: 'https://kijiji.ca/z' });
    assert.ok((await C.tick()).capped !== undefined);
  } finally { await u.close(); }
});
