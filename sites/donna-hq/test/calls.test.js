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
    if (url.includes('/convai/conversations?agent_id=')) return reply({ conversations: convo.list || [] });
    if (url.includes('/convai/conversations/')) { const id = url.split('/conversations/')[1]; return reply((convo.byId && convo.byId[id]) || convo.next || { status: 'processing' }); }
    if (url.includes('IncomingPhoneNumbers.json?')) return reply({ incoming_phone_numbers: [{ sid: 'PN1' }] });
    if (url.includes('api.twilio.com')) return reply({ sid: 'SM1' });
    return reply({});
  };
  const api = createApi({ store: new MemoryStore(), fetchImpl, clock: () => clock,
    env: { NODE_ENV: 'test', PUBLIC_URL: 'https://hq.test', DONNA_ADMIN_TOKEN: 'admin', DONNA_APP_KEY: crypto.randomBytes(32).toString('base64'), TELEGRAM_BOT_TOKEN: 'tg', DONNA_OWNER_CHAT_ID: '42', ELEVENLABS_API_KEY: 'xi', TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'tok', TWILIO_FROM_NUMBER: '+16135550100', ...env } });
  await api.ctx.ensureDonna();
  const server = http.createServer((req, res) => { let raw = ''; req.on('data', d => (raw += d)); req.on('end', () => api.handle(req, res, raw)); });
  await new Promise(r => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, p, body) => { const res = await fetch(base + p, { method, headers: { authorization: 'Bearer admin', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }); const t = await res.text(); let b; try { b = JSON.parse(t); } catch { b = t; } return { status: res.status, body: b }; };
  return { api, calls, sent, call, convo, base, setNow: v => (clock = v), close: () => new Promise(r => server.close(r)) };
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
    { const r0 = await C.tick(); assert.equal(r0.idle, true); assert.equal(r0.calling, undefined); }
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

test('quality gate, a text when nobody answers (only with a mailing address), seller replies and STOP, callers greeted by their property', async () => {
  const t = await boot();
  try {
    const C = t.api.ctx.mod.calls;
    assert.match((await t.call('POST', '/admin/calls', { phone: '6135550120', address: '5 Rich St', listing_url: 'https://kijiji.ca/r', arv: 500000, asking: 480000 })).body.skipped, /no room: asking 96% of ARV/);
    const good = (await t.call('POST', '/admin/calls', { phone: '6135550121', address: '7 Deal St', listing_url: 'https://kijiji.ca/d', arv: 500000, asking: 300000, repairs: 50000 })).body;
    const ok = (await t.call('POST', '/admin/calls', { phone: '6135550122', address: '8 Meh St', listing_url: 'https://kijiji.ca/m', arv: 500000, asking: 420000 })).body;
    const r = await C.tick();
    assert.equal(r.calling, good.id, 'best spread called first');
    assert.equal(r.setup, 'done');
    assert.ok(t.calls.some(c => c.url.endsWith('/phone-numbers/phnum_1') && c.opt.method === 'PATCH'), 'Mike answers the number');
    const agentPatch = JSON.parse(t.calls.find(c => /\/agents\/agent_/.test(c.url)).opt.body);
    assert.match(agentPatch.platform_settings.workspace_overrides.conversation_initiation_client_data_webhook.url, /\/api\/public\/calls\/init$/);
    assert.ok(t.calls.some(c => c.url.includes('IncomingPhoneNumbers/PN1.json') && /SmsUrl=/.test(String(c.opt.body))), 'texts come back to Donna');

    t.convo.next = { status: 'done', transcript: [{ role: 'agent', message: 'Hey this is Mike' }], analysis: {} };
    await C.tick();
    assert.ok(!t.calls.some(c => c.url.endsWith('/Messages.json')), 'no mailing address yet: no text (CASL)');
    await t.call('PATCH', '/admin/calls/settings', { mailing_address: 'PO Box 123, Ottawa ON' });
    await t.api.ctx.store.update('realestate', 'seller_calls', ok.id, { status: 'calling', conversation_id: 'c_ok', attempts: 1 });
    t.convo.byId = { c_ok: { status: 'done', transcript: [], analysis: {} } };
    await C.tick();
    const sms = new URLSearchParams(String(t.calls.find(c => c.url.endsWith('/Messages.json')).opt.body));
    assert.equal(sms.get('To'), '+16135550122');
    assert.equal(sms.get('Body'), 'Hey this is Mike, texting on behalf of Mo Alafandi, regarding your property listed for sale at 8 Meh St. Is it still available? Mo Alafandi, PO Box 123, Ottawa ON. Reply STOP to opt out.');

    const crypto = require('crypto');
    const post = async params => { const url = 'https://hq.test/api/public/calls/sms'; const sig = crypto.createHmac('sha1', 'tok').update(url + Object.keys(params).sort().map(k => k + params[k]).join('')).digest('base64');
      return fetch(t.base + '/public/calls/sms', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': sig }, body: new URLSearchParams(params) }); };
    assert.equal((await fetch(t.base + '/public/calls/sms', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'From=%2B16135550122&Body=hi' })).status, 403, 'forged texts refused');
    await post({ From: '+16135550122', Body: 'Yes still available, call me after 5' });
    assert.match(JSON.parse(t.sent.pop().opt.body).text, /Seller texted back \(8 Meh St\): "Yes still available, call me after 5"/);
    assert.equal((await t.api.ctx.store.get('realestate', 'seller_calls', ok.id)).status, 'replied');
    await post({ From: '+16135550121', Body: 'STOP' });
    assert.equal((await t.api.ctx.store.find('realestate', 'dnc', { phone: '+16135550121' })).length, 1);

    const tok = C.hookToken();
    const init = async caller => (await fetch(t.base + '/public/calls/init', { method: 'POST', headers: { 'content-type': 'application/json', 'x-calls-token': tok }, body: JSON.stringify({ caller_id: caller, agent_id: 'a', called_number: '+16135550100', call_sid: 'CA' }) })).json();
    assert.equal((await init('+16135550122')).conversation_config_override.agent.first_message, 'Hey, this is Mike with Mo Alafandi, thanks for calling back about your property at 8 Meh St.');
    assert.equal((await init('+16135559999')).conversation_config_override.agent.first_message, 'Hey, this is Mike with Mo Alafandi. Which property are you calling about?');
    assert.equal((await fetch(t.base + '/public/calls/init', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);

    t.convo.list = [{ conversation_id: 'in1', status: 'done' }];
    t.convo.byId.in1 = { status: 'done', metadata: { phone_call: { direction: 'inbound', external_number: '+16135550122' } }, transcript: [{ role: 'user', message: 'calling back about my house' }],
      analysis: { data_collection_results: { timeline: { value: 'ASAP' }, callback_time: { value: 'tonight 7pm' } } } };
    const before = t.sent.length;
    await C.tick();
    const inMsg = JSON.parse(t.sent[before].opt.body).text;
    assert.match(inMsg, /A seller called back and talked to Mike: 8 Meh St/); assert.match(inMsg, /Timeline: ASAP/);
    const n = t.sent.length; await C.tick(); assert.equal(t.sent.length, n, 'each inbound call reported once');
  } finally { await t.close(); }
});
