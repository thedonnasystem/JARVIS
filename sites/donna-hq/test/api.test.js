'use strict';
// End-to-end tests of the Donna App API over real HTTP, with an in-memory store and a fake outside world.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');
const { createApi } = require('../api');
const { MemoryStore } = require('../api/store');
const L = require('../api/lib');

const APP_KEY = crypto.randomBytes(32).toString('base64');
const ADMIN = 'admin-test-token';

function world() {
  const sent = [];
  const fetchImpl = async (url, opt = {}) => {
    sent.push({ url: String(url), opt });
    const j = (o, s = 200) => ({ ok: s < 400, status: s, text: async () => JSON.stringify(o) });
    if (url.includes('api.twilio.com')) return j({ sid: 'SM' + sent.length });
    if (url.includes('api.retellai.com')) return j({ call_id: 'call_out_' + sent.length });
    if (url.includes('api.anthropic.com')) return j({ content: [{ type: 'text', text: 'You had 1 call this week.' }], usage: { input_tokens: 10, output_tokens: 5 } });
    if (url.includes('api.stripe.com/v1/prices')) return j({ id: 'price_1' });
    if (url.includes('api.stripe.com/v1/payment_links')) return j({ id: 'plink_1', url: 'https://buy.stripe.com/test_1' });
    if (url.includes('graph.facebook.com') && url.includes('/insights')) return j({ data: [{ campaign_name: 'Spring', spend: '50.00', impressions: '1000', clicks: '40', date_start: '2026-12-07', actions: [{ action_type: 'lead', value: '5' }] }] });
    if (url.includes('graph.facebook.com')) return j({ message_id: 'm_out' });
    return j({ error: 'unexpected ' + url }, 500);
  };
  return { sent, fetchImpl };
}

async function boot(opts = {}) {
  let now = opts.now || '2026-12-08T15:00:00.000Z';
  const w = world();
  const env = { DONNA_ADMIN_TOKEN: ADMIN, DONNA_APP_KEY: APP_KEY, TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'twauth', TWILIO_FROM_NUMBER: '+16135550000', PUBLIC_URL: 'https://hq.test', ...(opts.env || {}) };
  const api = createApi({ store: new MemoryStore(), env, fetchImpl: w.fetchImpl, clock: () => now });
  const server = http.createServer((req, res) => { let raw = ''; req.on('data', d => (raw += d)); req.on('end', () => api.handle(req, res, raw)); });
  await new Promise(r => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, p, body, headers = {}) => {
    const isForm = typeof body === 'string';
    const r = await fetch(base + p, { method, headers: { ...(body !== undefined ? { 'content-type': isForm ? 'application/x-www-form-urlencoded' : 'application/json' } : {}), ...headers }, body: body === undefined ? undefined : isForm ? body : JSON.stringify(body) });
    const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
    return { status: r.status, body: j };
  };
  const admin = (m, p, b) => call(m, p, b, { authorization: 'Bearer ' + ADMIN });
  return { api, server, call, admin, w, env, setNow: v => (now = v), close: () => new Promise(r => server.close(r)) };
}

const texts = t => t.w.sent.filter(s => s.url.includes('twilio')).map(s => new URLSearchParams(s.opt.body).get('Body'));
const retellSign = (key, raw, ms) => `v=${ms},d=${crypto.createHmac('sha256', key).update(raw + ms).digest('hex')}`;

test('business setup, tokens, isolation and feature gating', async () => {
  const t = await boot();
  try {
    assert.equal((await t.call('GET', '/admin/businesses')).status, 401);
    const zo = await t.admin('POST', '/admin/businesses', { name: "Zo's Barbershop", phone: '613-555-0101', address: '123 Bank St, Ottawa ON' });
    assert.equal(zo.status, 201); assert.equal(zo.body.id, 'zo-s-barbershop'); assert.ok(zo.body.app_token.startsWith('dk_'));
    const mikey = await t.admin('POST', '/admin/businesses', { name: 'MA Studio' });
    const zoAuth = { authorization: 'Bearer ' + zo.body.app_token };
    assert.equal((await t.call('GET', '/b/zo-s-barbershop', undefined, zoAuth)).status, 200);
    assert.equal((await t.call('GET', '/b/ma-studio', undefined, zoAuth)).status, 403, 'a business cannot read another business');
    assert.equal((await t.call('PATCH', '/b/zo-s-barbershop', { features: { ads: true } }, zoAuth)).status, 403, 'owners cannot switch on paid features');
    const ads = await t.call('GET', '/b/zo-s-barbershop/ads/report', undefined, zoAuth);
    assert.equal(ads.status, 402); assert.equal(ads.body.upsell.key, 'ads');
    const me = await t.call('GET', '/me', undefined, zoAuth);
    assert.ok(me.body.business.upsells.some(u => u.key === 'ads'));
    assert.equal((await t.call('POST', '/b/zo-s-barbershop/upsell-requests', { feature: 'ads' }, zoAuth)).status, 201);
    await t.admin('POST', '/admin/tokens/revoke', { app_token: zo.body.app_token });
    assert.equal((await t.call('GET', '/b/zo-s-barbershop', undefined, zoAuth)).status, 401);
    assert.ok(mikey.body.id);
  } finally { await t.close(); }
});

test('integration keys are sealed, never returned, and refused without an app key', async () => {
  const t = await boot();
  try {
    await t.admin('POST', '/admin/businesses', { name: 'Royal Coatings' });
    const put = await t.admin('PUT', '/b/royal-coatings/integrations/calcom', { config: { event_type_id: '42' }, secrets: { api_key: 'cal_live_SECRET' } });
    assert.equal(put.status, 200); assert.deepEqual(put.body.secrets_stored, ['api_key']);
    const [row] = await t.api.ctx.store.find('royal-coatings', 'integrations', { name: 'calcom' });
    assert.ok(!JSON.stringify(row).includes('cal_live_SECRET'), 'stored sealed');
    const st = await t.admin('GET', '/b/royal-coatings/integrations');
    assert.ok(!JSON.stringify(st.body).includes('SECRET')); assert.equal(st.body.find(i => i.name === 'calcom').connected, true);
  } finally { await t.close(); }
  const t2 = await boot({ env: { DONNA_APP_KEY: '' } });
  try {
    await t2.admin('POST', '/admin/businesses', { name: 'X' });
    assert.equal((await t2.admin('PUT', '/b/x/integrations/calcom', { secrets: { api_key: 'k' } })).status, 503);
  } finally { await t2.close(); }
});

test('CRM: upsert, pipeline, notes, tasks, memory, privacy delete', async () => {
  const t = await boot();
  try {
    await t.admin('POST', '/admin/businesses', { name: 'AutoWa Customs' });
    const a = await t.admin('POST', '/b/autowa-customs/contacts', { name: 'Sam', phone: '(613) 555-0199', value_cents: 250000 });
    assert.equal(a.body.phone, '+16135550199'); assert.equal(a.body.created, true);
    const again = await t.admin('POST', '/b/autowa-customs/contacts', { phone: '6135550199', email: 'sam@x.ca' });
    assert.equal(again.body.created, false); assert.equal(again.body.id, a.body.id);
    await t.admin('PATCH', `/b/autowa-customs/contacts/${a.body.id}`, { stage: 'Qualified' });
    const board = await t.admin('GET', '/b/autowa-customs/pipeline');
    assert.equal(board.body.find(s => s.stage === 'Qualified').count, 1);
    await t.admin('POST', '/b/autowa-customs/notes', { contact_id: a.body.id, text: 'Wants ceramic coating' });
    await t.admin('POST', `/b/autowa-customs/contacts/${a.body.id}/memory`, { fact: 'Drives a black Model 3' });
    const task = await t.admin('POST', '/b/autowa-customs/tasks', { title: 'Send quote', contact_id: a.body.id });
    await t.admin('PATCH', `/b/autowa-customs/tasks/${task.body.id}`, { done: true });
    const full = await t.admin('GET', `/b/autowa-customs/contacts/${a.body.id}`);
    assert.equal(full.body.notes.length, 1); assert.equal(full.body.memory[0].fact, 'Drives a black Model 3');
    assert.ok(full.body.timeline.some(e => e.type === 'contact.stage'));
    assert.equal((await t.admin('GET', '/b/autowa-customs/contacts?q=sam')).body.length, 1);
    await t.admin('DELETE', `/b/autowa-customs/contacts/${a.body.id}`);
    assert.equal((await t.admin('GET', `/b/autowa-customs/contacts/${a.body.id}`)).status, 404);
    assert.equal((await t.api.ctx.store.find('autowa-customs', 'notes', {})).length, 0);
  } finally { await t.close(); }
});

test('bookings: slots from hours, double-booking refused, confirmation + reminders, C confirms', async () => {
  const t = await boot({ now: '2026-12-08T13:00:00.000Z' });   // 8:00 Toronto, Tuesday
  try {
    await t.admin('POST', '/admin/businesses', { name: 'MA Studio', hours: { tue: [['10:00', '12:00']], wed: [['10:00', '12:00']] } });
    const slots = await t.admin('GET', '/b/ma-studio/slots?days=1');
    assert.equal(slots.body[0].start, '2026-12-08T15:00:00.000Z', '10:00 Toronto');
    assert.equal(slots.body.length, 4);
    const b1 = await t.admin('POST', '/b/ma-studio/appointments', { name: 'Ali', phone: '6135550111', start: '2026-12-08T15:00:00.000Z', service: 'Fade' });
    assert.equal(b1.status, 200); assert.equal(b1.body.appointment.status, 'booked');
    const b2 = await t.admin('POST', '/b/ma-studio/appointments', { name: 'Bo', phone: '6135550112', start: '2026-12-08T15:00:00.000Z' });
    assert.equal(b2.status, 409); assert.ok(b2.body.alternatives.length);
    assert.ok(texts(t).some(b => b.includes("You're booked")));
    t.setNow('2026-12-08T13:30:00.000Z'); await t.api.tick();   // 90 min before -> 2h reminder
    const appt = (await t.admin('GET', '/b/ma-studio/appointments')).body[0];
    assert.ok(appt.reminders.h2);
    // inbound "C" via signed Twilio webhook confirms
    const params = { From: '+16135550111', Body: 'C', MessageSid: 'SM9' };
    const url = 'https://hq.test/api/hooks/twilio/ma-studio/sms';
    const sig = L.twilioSig('twauth', url, params);
    const bad = await t.call('POST', '/hooks/twilio/ma-studio/sms', new URLSearchParams(params).toString(), { 'x-twilio-signature': 'nope' });
    assert.equal(bad.status, 403);
    const ok = await t.call('POST', '/hooks/twilio/ma-studio/sms', new URLSearchParams(params).toString(), { 'x-twilio-signature': sig });
    assert.equal(ok.status, 200);
    assert.equal((await t.admin('GET', '/b/ma-studio/appointments')).body[0].status, 'confirmed');
  } finally { await t.close(); }
});

test('texts: STOP opts out and blocks further texts; marketing needs consent + address', async () => {
  const t = await boot();
  try {
    await t.admin('POST', '/admin/businesses', { name: 'Brows', features: { crm: true, campaigns: true } });
    const params = { From: '+16135550123', Body: 'STOP', MessageSid: 'SM1' };
    const url = 'https://hq.test/api/hooks/twilio/brows/sms';
    const r = await t.call('POST', '/hooks/twilio/brows/sms', new URLSearchParams(params).toString(), { 'x-twilio-signature': L.twilioSig('twauth', url, params) });
    assert.match(r.body, /unsubscribed/);
    const [c] = (await t.admin('GET', '/b/brows/contacts')).body;
    assert.equal(c.consent.opted_out, true);
    const send = await t.admin('POST', `/b/brows/conversations/${c.id}`, { text: 'hi' });
    assert.equal(send.status, 400);
    assert.equal((await t.admin('POST', '/b/brows/campaigns', { name: 'Promo', text: 'Deal' })).status, 400, 'needs mailing address');
    await t.admin('PATCH', '/b/brows', { address: 'PO Box 1, Ottawa ON' });
    await t.admin('POST', '/b/brows/contacts', { name: 'Opted in', phone: '6135550124', source: 'form' });
    await t.admin('POST', '/b/brows/contacts', { name: 'Cold', email: 'cold@x.ca' });
    const cam = await t.admin('POST', '/b/brows/campaigns', { name: 'Promo', text: 'Hi {first}, 20% off this week' });
    assert.equal(cam.body.audience_size, 1, 'only the person with consent');
    await t.admin('POST', `/b/brows/campaigns/${cam.body.id}/send`, {});
    await t.api.tick();
    const out = texts(t);
    assert.ok(out.some(b => b.includes('20% off') && b.includes('Reply STOP') && b.includes('PO Box 1')));
  } finally { await t.close(); }
});

test('receptionist: signed Retell webhooks, live functions, missed-call text-back, usage', async () => {
  const t = await boot({ now: '2026-12-08T13:00:00.000Z' });
  try {
    await t.admin('POST', '/admin/businesses', { name: 'Zo', hours: { tue: [['10:00', '18:00']] }, features: { receptionist: true, crm: true, followups: true } });
    await t.admin('PUT', '/b/zo/integrations/retell', { config: { from_number: '+16135550900' }, secrets: { api_key: 'rk_test' } });
    const ms = Date.parse('2026-12-08T13:00:00.000Z');
    const hook = async (p, obj, sigOk = true) => { const raw = JSON.stringify(obj); return t.call('POST', p, raw && obj, { 'x-retell-signature': sigOk ? retellSign('rk_test', raw, ms) : 'v=1,d=00' }); };
    assert.equal((await hook('/hooks/retell/zo', { event: 'call_started', call: { call_id: 'c1' } }, false)).status, 403);
    const avail = await hook('/hooks/retell/zo/fn/check_availability', { name: 'check_availability', args: {}, call: { call_id: 'c1', from_number: '+16135550777' } });
    assert.match(avail.body.result, /Open times/);
    const book = await hook('/hooks/retell/zo/fn/book_appointment', { args: { start: avail.body.slots[0].start, name: 'Kay', service: 'Cut' }, call: { call_id: 'c1', from_number: '+16135550777' } });
    assert.match(book.body.result, /Booked/);
    await hook('/hooks/retell/zo', { event: 'call_ended', call: { call_id: 'c1', direction: 'inbound', from_number: '+16135550777', start_timestamp: ms, end_timestamp: ms + 95000, transcript: '...' } });
    const calls = (await t.admin('GET', '/b/zo/calls')).body;
    assert.equal(calls[0].outcome, 'booked'); assert.equal(calls[0].seconds, 95);
    const usage = await t.api.ctx.store.find('zo', 'usage', {});
    assert.equal(usage[0].qty, 2);
    const inbound = await hook('/hooks/retell/zo/inbound', { call_inbound: { from_number: '+16135550777' } });
    assert.equal(inbound.body.call_inbound.dynamic_variables.caller_name, 'Kay');
    assert.ok(inbound.body.call_inbound.dynamic_variables.next_appointment);
    // missed call -> text-back job
    await hook('/hooks/retell/zo', { event: 'call_ended', call: { call_id: 'c2', direction: 'inbound', from_number: '+16135550888', start_timestamp: ms, end_timestamp: ms + 4000 } });
    t.setNow('2026-12-08T13:02:00.000Z'); await t.api.tick();
    assert.ok(texts(t).some(b => b.includes('Sorry we missed your call')));
    const xfer = await hook('/hooks/retell/zo/fn/transfer_check', { args: { reason: 'quote' }, call: { call_id: 'c3', from_number: '+16135550999' } });
    assert.notEqual(xfer.body.result, 'transfer', 'no owner number set, so no transfer');
    await t.admin('PATCH', '/b/zo/receptionist', { transfer_number: '613-555-0100', on: false });
    const xfer2 = await hook('/hooks/retell/zo/fn/transfer_check', { args: { reason: 'quote' }, call: { call_id: 'c3' } });
    assert.equal(xfer2.body.transfer_number, '+16135550100');
    const inbound2 = await hook('/hooks/retell/zo/inbound', { call_inbound: { from_number: '+16135550111' } });
    assert.equal(inbound2.body.call_inbound.dynamic_variables.donna_on, 'false');
  } finally { await t.close(); }
});

test('speed-to-lead: website lead gets a text and a warm AI call; cold contacts never get called', async () => {
  const t = await boot();
  try {
    await t.admin('POST', '/admin/businesses', { name: 'Royal', features: { crm: true, followups: true, outbound: true }, booking_link: 'https://book.example/royal' });
    await t.admin('PUT', '/b/royal/integrations/retell', { config: { from_number: '+16135550900' }, secrets: { api_key: 'rk' } });
    assert.equal((await t.call('POST', '/public/royal/lead', { name: 'Lee', phone: '6135550150' })).status, 400, 'consent required');
    assert.equal((await t.call('POST', '/public/royal/lead', { name: 'Lee', phone: '6135550150', consent: true })).status, 200);
    await t.api.tick();
    assert.ok(texts(t).some(b => b.includes('thanks for reaching out to Royal')));
    assert.ok(t.w.sent.some(s => s.url.includes('create-phone-call')));
    const cold = await t.admin('POST', '/b/royal/contacts', { name: 'Cold', phone: '6135550151', source: 'manual' });
    const call = await t.admin('POST', `/b/royal/contacts/${cold.body.id}/call`, {});
    assert.equal(call.body.ok, false); assert.match(call.body.error, /contacted the business/);
  } finally { await t.close(); }
});

test('sequences stop when the person replies', async () => {
  const t = await boot();
  try {
    await t.admin('POST', '/admin/businesses', { name: 'Mort', features: { crm: true, followups: true } });
    await t.admin('PATCH', '/b/mort/automations/speed_to_lead', { on: false });
    const seq = await t.admin('POST', '/b/mort/sequences', { name: 'Nurture', trigger: 'lead.new', steps: [{ delay_min: 0, text: 'Step 1' }, { delay_min: 60, text: 'Step 2' }] });
    await t.call('POST', '/public/mort/lead', { name: 'Pat', phone: '6135550160', consent: 'on' });
    await t.api.tick();
    assert.ok(texts(t).some(b => b.includes('Step 1')));
    const params = { From: '+16135550160', Body: 'yes interested', MessageSid: 'SMr' };
    await t.call('POST', '/hooks/twilio/mort/sms', new URLSearchParams(params).toString(), { 'x-twilio-signature': L.twilioSig('twauth', 'https://hq.test/api/hooks/twilio/mort/sms', params) });
    t.setNow('2026-12-08T16:05:00.000Z'); await t.api.tick();
    assert.ok(!texts(t).some(b => b.includes('Step 2')), 'stopped after reply');
    assert.ok(seq.body.id);
  } finally { await t.close(); }
});

test('orders: menu match, totals with HST, ready text, review request an hour later', async () => {
  const t = await boot();
  try {
    await t.admin('POST', '/admin/businesses', { name: 'Mos BBQ', features: { receptionist: true, crm: true, orders: true, reviews: true } });
    await t.admin('PATCH', '/b/mos-bbq', { review_link: 'https://g.page/r/mos' });
    await t.admin('POST', '/b/mos-bbq/menu', { items: [{ name: 'Brisket Plate', price: 24.99 }, { name: 'Wings (10)', price: 15 }] });
    const o = await t.admin('POST', '/b/mos-bbq/orders', { name: 'Dee', phone: '6135550170', items: [{ name: 'brisket plate', qty: 2 }, { name: 'tacos' }] });
    assert.equal(o.body.order.subtotal_cents, 4998); assert.equal(o.body.order.tax_cents, 650); assert.deepEqual(o.body.order.unknown, ['tacos']);
    await t.admin('PATCH', `/b/mos-bbq/orders/${o.body.order.id}`, { status: 'ready' });
    t.setNow('2026-12-08T16:01:00.000Z'); await t.api.tick();
    const out = texts(t);
    assert.ok(out.some(b => b.includes('ready in about')));
    assert.ok(out.some(b => b.includes('ready for pickup')));
    assert.ok(out.some(b => b.includes('g.page/r/mos')));
  } finally { await t.close(); }
});

test('social inbox: signed Meta webhook creates a lead and Donna replies', async () => {
  const t = await boot();
  try {
    await t.admin('POST', '/admin/businesses', { name: 'Royal', features: { crm: true, social: true } });
    await t.admin('PUT', '/b/royal/integrations/meta', { config: { verify_token: 'vt', page_id: '555' }, secrets: { app_secret: 'ms', page_token: 'pt' } });
    const v = await t.call('GET', '/hooks/meta/royal?hub.mode=subscribe&hub.verify_token=vt&hub.challenge=abc');
    assert.equal(v.body, 'abc');
    const payload = { object: 'page', entry: [{ id: '555', messaging: [{ sender: { id: '999' }, message: { mid: 'mid1', text: 'How much for a driveway coating?' } }] }] };
    const raw = JSON.stringify(payload);
    const sig = 'sha256=' + crypto.createHmac('sha256', 'ms').update(raw).digest('hex');
    assert.equal((await t.call('POST', '/hooks/meta/royal', payload, { 'x-hub-signature-256': 'sha256=00' })).status, 403);
    assert.equal((await t.call('POST', '/hooks/meta/royal', payload, { 'x-hub-signature-256': sig })).status, 200);
    const [c] = (await t.admin('GET', '/b/royal/contacts')).body;
    assert.equal(c.social_id, 'messenger:999');
    assert.ok(t.w.sent.some(s => s.url.includes('graph.facebook.com/v21.0/me/messages')));
    const conv = await t.admin('GET', `/b/royal/conversations/${c.id}`);
    assert.equal(conv.body.length, 2);
  } finally { await t.close(); }
});

test('ads report and recruiting funnel', async () => {
  const t = await boot();
  try {
    await t.admin('POST', '/admin/businesses', { name: 'Insure', features: { crm: true, ads: true, recruiting: true } });
    await t.admin('PUT', '/b/insure/integrations/meta', { config: { ad_account_id: '123' }, secrets: { ads_token: 'at' } });
    const s = await t.admin('POST', '/b/insure/ads/sync', { days: 7 });
    assert.equal(s.body.rows, 1);
    const rep = await t.admin('GET', '/b/insure/ads/report?from=2026-12-01&to=2026-12-08');
    assert.equal(rep.body.spend_cents, 5000); assert.equal(rep.body.leads, 5); assert.equal(rep.body.cost_per_lead_cents, 1000);
    assert.match(rep.body.summary, /\$50\.00/);
    const job = await t.admin('POST', '/b/insure/jobs-posts', { title: 'Licensed agent' });
    assert.equal((await t.call('POST', `/public/insure/apply/${job.body.id}`, { name: 'Ana', phone: '6135550180', utm_source: 'fb' })).status, 200);
    const apps = (await t.admin('GET', '/b/insure/applicants')).body;
    await t.admin('PATCH', `/b/insure/applicants/${apps[0].id}`, { stage: 'Interview' });
    const st = await t.admin('GET', '/b/insure/recruiting/stats');
    assert.equal(st.body.total, 1); assert.equal(st.body.by_stage.Interview, 1); assert.equal(st.body.by_source.fb, 1);
  } finally { await t.close(); }
});

test('billing: plan floor, free month, per-minute invoice, Stripe link, webhook marks paid, HQ totals', async () => {
  const t = await boot({ env: { STRIPE_SECRET_KEY: 'sk_test', STRIPE_WEBHOOK_SECRET: 'whsec' } });
  try {
    await t.admin('POST', '/admin/businesses', { name: 'Zo' });
    assert.equal((await t.admin('PUT', '/admin/businesses/zo/plan', { monthly_cents: 10000, per_minute_cents: 6, start_date: '2026-11-01' })).status, 400, 'below cost');
    await t.admin('PUT', '/admin/businesses/zo/plan', { monthly_cents: 10000, per_minute_cents: 20, free_months: 1, start_date: '2026-11-01' });
    const nov = await t.admin('POST', '/admin/businesses/zo/invoices', { period: '2026-11' });
    assert.equal(nov.body.total_cents, 0, 'free first month');
    await t.api.ctx.recordUsage('zo', { kind: 'call_minutes', qty: 30 });
    const dec = await t.admin('POST', '/admin/businesses/zo/invoices', { period: '2026-12' });
    assert.equal(dec.body.total_cents, 10000 + 30 * 20); assert.equal(dec.body.pay_url, 'https://buy.stripe.com/test_1');
    const evt = JSON.stringify({ type: 'checkout.session.completed', data: { object: { mode: 'payment', metadata: { invoice_id: dec.body.id } } } });
    const ts = Math.floor(Date.parse('2026-12-08T15:00:00.000Z') / 1000);
    const sig = `t=${ts},v1=${crypto.createHmac('sha256', 'whsec').update(ts + '.' + evt).digest('hex')}`;
    assert.equal((await t.call('POST', '/hooks/stripe', JSON.parse(evt), { 'stripe-signature': 't=1,v1=00' })).status, 400);
    assert.equal((await t.call('POST', '/hooks/stripe', JSON.parse(evt), { 'stripe-signature': sig })).status, 200);
    assert.equal((await t.admin('GET', '/admin/invoices?status=paid')).body.length, 1);
    const hq = await t.admin('GET', '/admin/hq');
    assert.equal(hq.body.mrr_cents, 10600); assert.equal(hq.body.clients[0].margin_cents, 10600 - 30 * 14);
    const bill = await t.admin('GET', '/b/zo/billing');
    assert.equal(bill.body.minutes_this_month, 30);
  } finally { await t.close(); }
});

test('Ask Donna answers from data; Donna.AI is created as the first business', async () => {
  const t = await boot({ env: { ANTHROPIC_API_KEY: 'sk-ant-test' } });
  try {
    assert.equal(await t.api.ctx.ensureDonna(), true);
    assert.equal(await t.api.ctx.ensureDonna(), false);
    const a = await t.admin('POST', '/b/donna/ask', { question: 'How many calls this week?' });
    assert.equal(a.body.answer, 'You had 1 call this week.');
    const prompt = JSON.parse(t.w.sent.find(s => s.url.includes('anthropic')).opt.body);
    assert.match(prompt.messages[0].content, /last_7_days/);
  } finally { await t.close(); }
  const t2 = await boot();
  try {
    await t2.api.ctx.ensureDonna();
    const a = await t2.admin('POST', '/b/donna/ask', { question: 'calls?' });
    assert.match(a.body.answer, /Last 7 days/); assert.match(a.body.ai, /not connected/);
  } finally { await t2.close(); }
});
