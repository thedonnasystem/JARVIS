'use strict';
// Market researcher: always a number (second pass when the first has none), only linked comps kept, research runs before each
// call and goes into the owner's summary, a deal with no room after research isn't called, and the scorecard proves accuracy.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const crypto = require('crypto');
const { createApi } = require('../api/index.js');
const { MemoryStore } = require('../api/store.js');

async function boot(answers) {
  let clock = '2026-12-14T16:00:00.000Z';
  const calls = [], sent = [], aiBodies = [];
  const reply = (b, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(b), json: async () => b });
  const fetchImpl = async (url, opt = {}) => {
    calls.push({ url, opt });
    if (url.includes('api.anthropic.com')) { const b = JSON.parse(opt.body); aiBodies.push(b); const a = answers.shift() || {}; return reply({ content: [{ type: 'text', text: typeof a === 'string' ? a : JSON.stringify(a) }], usage: { input_tokens: 1000, output_tokens: 300, server_tool_use: { web_search_requests: 3 } } }); }
    if (url.includes('api.telegram.org')) { sent.push({ url, opt }); return reply({ ok: true }); }
    if (url.endsWith('/convai/phone-numbers')) return reply({ phone_number_id: 'phnum_1' });
    if (url.endsWith('/convai/twilio/outbound-call')) return reply({ conversation_id: 'conv1' });
    if (url.includes('IncomingPhoneNumbers.json?')) return reply({ incoming_phone_numbers: [] });
    if (url.includes('/convai/conversations?')) return reply({ conversations: [] });
    if (url.includes('/convai/conversations/')) return reply({ status: 'done', transcript: [{ role: 'user', message: 'yes' }], analysis: { data_collection_results: { timeline: { value: 'soon' } } } });
    return reply({});
  };
  const api = createApi({ store: new MemoryStore(), fetchImpl, clock: () => clock,
    env: { NODE_ENV: 'test', PUBLIC_URL: 'https://hq.test', DONNA_ADMIN_TOKEN: 'admin', DONNA_APP_KEY: crypto.randomBytes(32).toString('base64'), ANTHROPIC_API_KEY: 'sk-ant', TELEGRAM_BOT_TOKEN: 'tg', DONNA_OWNER_CHAT_ID: '42', ELEVENLABS_API_KEY: 'xi', TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'tok', TWILIO_FROM_NUMBER: '+16135550100', RE_FEED_TOKEN: 'feedtok' } });
  await api.ctx.ensureDonna();
  const server = http.createServer((req, res) => { let raw = ''; req.on('data', d => (raw += d)); req.on('end', () => api.handle(req, res, raw)); });
  await new Promise(r => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, p, body) => { const res = await fetch(base + p, { method, headers: { authorization: 'Bearer admin', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }); const t = await res.text(); let b; try { b = JSON.parse(t); } catch { b = t; } return { status: res.status, body: b }; };
  const pub = async (method, p, body, tok) => { const res = await fetch(base + p, { method, headers: { authorization: 'Bearer ' + tok, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }); const t = await res.text(); let b; try { b = JSON.parse(t); } catch { b = t; } return { status: res.status, body: b }; };
  return { api, calls, sent, aiBodies, call, pub, setNow: v => (clock = v), close: () => new Promise(r => server.close(r)) };
}
const GOOD = { arv: 410000, arv_low: 390000, arv_high: 430000, confidence: 'MEDIUM', rung: 1, method: '3 sold within 2 km in 2026', sold_comps: [{ address: '14 Elm St', price: 405000, date: '2026-10', url: 'https://example.ca/sold/14-elm' }, { address: 'made up', price: 1, url: '' }], assessed_value: 350000, assessed_url: 'https://example.ca/assess', area_stats: { figure: 'Board benchmark $415k (Nov 2026)', url: 'https://example.ca/board' }, repairs_estimate: 35000, repairs_why: 'kitchen, floors', rent_estimate: 2200 };

test('always a number: a second pass when the first comes back empty; links required; web search on; scorecard', async () => {
  const t = await boot(['{"arv": null, "notes": "not enough data"}', GOOD]);
  try {
    const x = (await t.call('POST', '/admin/re/research', { address: '12 Main St', city: 'Smiths Falls', province: 'Ontario', beds: 3, baths: 1, sqft: 1300, lot: '0.5 acre', floors: 2, asking: 260000 })).body;
    assert.equal(x.arv, 410000); assert.equal(x.confidence, 'MEDIUM');
    assert.equal(x.sold_comps.length, 1, 'a comp without a link is dropped');
    assert.equal(t.aiBodies.length, 2); assert.match(t.aiBodies[1].messages[0].content, /no usable ARV.*rungs 4-5/s);
    assert.ok(t.aiBodies[0].tools.some(tl => tl.name === 'web_search'), 'searches the web');
    assert.equal(t.aiBodies[0].model, 'claude-haiku-5-5', 'cheap by default'); assert.equal(t.aiBodies[0].tools.find(tl => tl.name === 'web_search').max_uses, 3); assert.match(t.aiBodies[0].system, /MUST always return a number/);
    assert.match(t.aiBodies[0].messages[0].content, /lot: 0\.5 acre/); assert.match(t.aiBodies[0].messages[0].content, /floors: 2/);
    let sc = (await t.call('POST', `/admin/re/research/${x.id}/verify`, { sold_value: 400000 })).body;
    assert.equal(sc.checked, 1); assert.equal(sc.typical_miss_pct, 2.5); assert.equal(sc.proven, false); assert.equal(sc.needed, 9);
  } finally { await t.close(); }
});

test('research runs before the call, feeds the 70% number and the summary; no room after research means no call', async () => {
  const t = await boot([GOOD, { ...GOOD, arv: 300000, arv_low: 290000, arv_high: 310000 }]);
  try {
    const C = t.api.ctx.mod.calls;
    const a = (await t.call('POST', '/admin/calls', { phone: '6135550130', address: '12 Main St', listing_url: 'https://kijiji.ca/a', asking: 260000 })).body;
    const b = (await t.call('POST', '/admin/calls', { phone: '6135550131', address: '99 Pricey Rd', listing_url: 'https://kijiji.ca/b', asking: 295000 })).body;
    const r1 = await C.tick();
    assert.equal(r1.calling, a.id);
    const rec = await t.api.ctx.store.get('realestate', 'seller_calls', a.id);
    assert.equal(rec.arv, 410000); assert.equal(rec.repairs, 35000);
    await C.tick();
    const msg = JSON.parse(t.sent.filter(s => /Mike talked/.test(JSON.parse(s.opt.body).text)).pop().opt.body).text;
    assert.match(msg, /max offer \(ARV \$410,000 × 70% − repairs \$35,000 − fee \$15,000\): \$237,000/);
    assert.match(msg, /Market research: ARV \$410,000 \(range \$390,000 to \$430,000\), MEDIUM/); assert.match(msg, /Sold: 14 Elm St \$405,000 2026-10 https:\/\/example\.ca\/sold\/14-elm/);
    assert.match(msg, /Assessed: \$350,000/);
    assert.equal((await t.api.ctx.store.get('realestate', 'seller_calls', b.id)).status, 'skipped_no_room', '295k asking vs 300k ARV: no call');
  } finally { await t.close(); }
});

test('pipeline feed: token required, leads upserted, research only when switched on and under the cap, verdict + results back', async () => {
  const t = await boot([GOOD, GOOD]);
  try {
    const R = t.api.ctx.mod.research;
    assert.ok(R && R.tick && R.verdict);
    const lead = { listing_url: 'https://www.kijiji.ca/v/1', address: '12 Main St', city: 'Smiths Falls', province: 'Ontario', asking: 200000, status: 'WATCH', phone: '+16132653965', free_arv_high: 420000 };
    let r = await t.pub('POST', '/public/re/feed', { leads: [lead] }, 'wrong'); assert.equal(r.status, 401);
    r = await t.pub('POST', '/public/re/feed', { leads: [lead, { ...lead, listing_url: 'https://www.kijiji.ca/v/2', address: '9 Oak', asking: 400000 }] }, 'feedtok');
    assert.equal(r.body.added, 2);
    r = await t.pub('POST', '/public/re/feed', { leads: [lead] }, 'feedtok'); assert.equal(r.body.added, 0); assert.equal(r.body.updated, 0, 'unchanged lead not rewritten');
    assert.deepEqual(await R.tick(), { idle: 'research off' }, 'no spend until the owner switches it on');
    assert.equal(t.aiBodies.length, 0);
    await t.call('POST', '/admin/re/feed/settings', { research_auto: true, research_daily: 1 });
    const one = await R.tick(); assert.equal(one.verdict, 'DEAL');      // 70% of 390k - 35k repairs - 200k asking = 38k room
    assert.match(String((await R.tick()).idle), /daily cap/);
    const res = (await t.pub('GET', '/public/re/feed/results', null, 'feedtok')).body.results;
    assert.equal(res.length, 1); assert.equal(res[0].listing_url, 'https://www.kijiji.ca/v/1'); assert.equal(res[0].arv_low, 390000);
    const inbox = await t.api.ctx.store.find('donna', 'office_inbox', {});
    assert.ok(inbox.some(x => /Deal found: 12 Main St/.test(x.title) && /\+16132653965/.test(x.detail) && x.urgent), 'owner told (urgent) about the deal, with the phone');
  } finally { await t.close(); }
});
