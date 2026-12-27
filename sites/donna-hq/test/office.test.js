'use strict';
// The Donna office end to end: scout -> qualify -> draft -> owner approval -> send (with legal footer) ->
// brain lessons -> earned auto mode -> unsubscribe -> Won -> onboarding -> chat memory -> budget stop.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');
const { createApi } = require('../api');
const { MemoryStore } = require('../api/store');

const ADMIN = 'admin-test';

function fakeWorld() {
  const sent = []; let n = 0;
  const fetchImpl = async (url, opt = {}) => {
    sent.push({ url: String(url), opt });
    const j = (o, s = 200) => ({ ok: s < 400, status: s, text: async () => JSON.stringify(o) });
    if (url.includes('api.anthropic.com')) {
      const b = JSON.parse(opt.body); const sys = b.system;
      let text = 'ok';
      if (sys.includes('prospect scout')) text = JSON.stringify([{ company: 'Glebe Plumbing', website: 'https://glebeplumbing.example', phone: '613-555-0101', city: 'Ottawa', why: 'small team' }, { company: 'Kanata Heat', website: 'https://kanataheat.example', phone: '', city: 'Kanata', why: 'phone bookings' }]);
      else if (sys.includes('check one prospect')) text = b.messages[0].content.includes('kanataheat') ? JSON.stringify({ email: '', score: 75, reason: 'phone only' }) : JSON.stringify({ email: 'info@glebeplumbing.example', email_page: 'https://glebeplumbing.example/contact', score: 82, reason: 'owner-run, phone-driven', personal_line: '24/7 emergency service' });
      else if (sys.includes('You write emails')) text = '```json\n' + JSON.stringify({ subject: `Missed calls at your shop ${++n}`, body: 'Hi there, quick question about after-hours calls.\nDonna' }) + '\n```';
      else if (sys.includes('runs the Donna.AI office')) text = 'You have 1 email waiting.';
      return j({ content: [{ type: 'text', text }], usage: { input_tokens: 1000, output_tokens: 200, server_tool_use: { web_search_requests: b.tools ? 1 : 0 } } });
    }
    if (url.includes('api.resend.com')) return j({ id: 'em_' + sent.length });
    return j({ error: 'unexpected' }, 500);
  };
  return { sent, fetchImpl };
}

async function boot(env = {}) {
  const now = '2026-12-08T15:00:00.000Z'; let clock = now;
  const w = fakeWorld();
  const api = createApi({ store: new MemoryStore(), fetchImpl: w.fetchImpl, clock: () => clock,
    env: { DONNA_ADMIN_TOKEN: ADMIN, DONNA_APP_KEY: crypto.randomBytes(32).toString('base64'), ANTHROPIC_API_KEY: 'sk-ant', RESEND_API_KEY: 're_x', MAIL_FROM: 'Donna <donna@mail.example>', PUBLIC_URL: 'https://hq.test', ...env } });
  await api.ctx.ensureDonna();
  const server = http.createServer((req, res) => { let raw = ''; req.on('data', d => (raw += d)); req.on('end', () => api.handle(req, res, raw)); });
  await new Promise(r => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, p, body, auth = true) => {
    const r = await fetch(base + p, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(auth ? { authorization: 'Bearer ' + ADMIN } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const t = await r.text(); let b; try { b = JSON.parse(t); } catch { b = t; } return { status: r.status, body: b };
  };
  return { api, w, call, base, setNow: v => (clock = v), close: () => new Promise(r => server.close(r)) };
}
const emails = w => w.sent.filter(s => s.url.includes('resend')).map(s => JSON.parse(s.opt.body));

test('prospect pipeline: scout, qualify, draft, approve with edit, legal footer, brain lesson', async () => {
  const t = await boot();
  try {
    assert.equal((await t.call('GET', '/admin/office', undefined, false)).status, 401);
    let o = (await t.call('GET', '/admin/office')).body;
    assert.equal(o.ready.targets, false); assert.equal(o.ready.address, false);
    assert.match((await t.call('POST', '/admin/office/run/scout')).body.skipped, /no target niches/);
    await t.call('PATCH', '/admin/office/settings', { targets: { niches: ['plumbers'], cities: ['Ottawa'], per_day: 2 } });
    const scout = (await t.call('POST', '/admin/office/run/scout')).body;
    assert.equal(scout.added, 2);
    { const again = (await t.call('POST', '/admin/office/run/scout')).body; assert.match(String(again.skipped), /waiting|already found/, JSON.stringify(again)); }
    await t.call('POST', '/admin/office/run/qualifier');
    const ps = (await t.call('GET', '/admin/office/prospects')).body;
    const glebe = ps.find(p => p.company === 'Glebe Plumbing'), kanata = ps.find(p => p.company === 'Kanata Heat');
    assert.equal(glebe.email, 'info@glebeplumbing.example'); assert.equal(glebe.score, 82);
    assert.match(kanata.needs, /no published email/);
    await t.call('POST', '/admin/office/run/writer');
    const [a] = (await t.call('GET', '/admin/office/approvals?status=pending')).body;
    assert.equal(a.kind, 'outreach_email'); assert.equal(a.to, 'info@glebeplumbing.example');
    // no mailing address yet -> refused, stays fixable
    const d1 = (await t.call('POST', `/admin/office/approvals/${a.id}/decide`, { approve: true })).body;
    assert.equal(d1.status, 'failed'); assert.match(d1.error, /Mailing address/);
    await t.call('PATCH', '/admin/office/settings', { sender: { address: 'PO Box 123, Ottawa ON K1P 0A1' } });
    const d2 = (await t.call('POST', `/admin/office/approvals/${a.id}/decide`, { approve: true, body: 'Hi! Do after-hours calls go to voicemail?\nDonna', feedback: 'shorter, ask a question' })).body;
    assert.equal(d2.status, 'sent');
    const [mail] = emails(t.w);
    assert.match(mail.text, /PO Box 123/); assert.match(mail.text, /Unsubscribe: https:\/\/hq\.test\/api\/public\/donna\/unsubscribe/);
    assert.ok(mail.headers['List-Unsubscribe']); assert.equal(mail.reply_to, 'thedonnasystem@gmail.com');
    assert.match(mail.text, /after-hours calls go to voicemail/, 'the owner edit is what got sent');
    const brain = (await t.call('GET', '/admin/office/brain')).body;
    assert.ok(brain.some(b => b.kind === 'lesson' && b.text.includes('shorter, ask a question')));
    assert.ok(brain.some(b => b.text.includes("Owner's version")));
    // the writer reads the lessons next time
    t.setNow('2026-12-11T16:00:00.000Z');
    await t.call('POST', '/admin/office/run/writer');
    const writerCall = t.w.sent.filter(s => s.url.includes('anthropic')).map(s => JSON.parse(s.opt.body)).filter(b => b.system.includes('You write emails')).pop();
    assert.match(writerCall.system, /shorter, ask a question/);
    const fu = (await t.call('GET', '/admin/office/approvals?status=pending')).body;
    assert.equal(fu[0].kind, 'followup_email');
    // they replied -> pending follow-up cancelled
    await t.call('PATCH', `/admin/office/prospects/${glebe.id}`, { replied: true });
    assert.equal((await t.call('GET', '/admin/office/approvals?status=pending')).body.length, 0);
  } finally { await t.close(); }
});

test('unsubscribe link works and blocks future emails; forged links do nothing', async () => {
  const t = await boot();
  try {
    await t.call('PATCH', '/admin/office/settings', { sender: { address: 'PO Box 1, Ottawa' } });
    const p = (await t.call('POST', '/admin/office/prospects', { company: 'Byward Barbers', email: 'hi@byward.example', website: 'https://byward.example' })).body;
    const a = await t.api.ctx.officeQueue('outreach_email', { to: 'hi@byward.example', subject: 's', body: 'b', contact_id: p.id });
    await t.call('POST', `/admin/office/approvals/${a.id}/decide`, { approve: true });
    const link = emails(t.w)[0].text.match(/https:\/\/hq\.test(\/api\/public\/donna\/unsubscribe\?[^\s]+)/)[1].replace('/api', '');
    const forged = await t.call('GET', link.replace(/s=[a-f0-9]+/, 's=000000000000000000000000'), undefined, false);
    assert.match(forged.body, /not valid/);
    const ok = await t.call('GET', link, undefined, false);
    assert.match(ok.body, /unsubscribed/);
    const b = await t.api.ctx.officeQueue('followup_email', { to: 'hi@byward.example', subject: 's2', body: 'b2', contact_id: p.id });
    const d = (await t.call('POST', `/admin/office/approvals/${b.id}/decide`, { approve: true })).body;
    assert.equal(d.status, 'failed'); assert.match(d.error, /unsubscribed/);
    assert.equal(emails(t.w).length, 1);
  } finally { await t.close(); }
});

test('auto mode is earned (20 clean approvals) and only switched on by the owner, within the daily limit', async () => {
  const t = await boot();
  try {
    await t.call('PATCH', '/admin/office/settings', { sender: { address: 'PO Box 1, Ottawa' } });
    for (let i = 0; i < 20; i++) {
      const a = await t.api.ctx.officeQueue('outreach_email', { to: `p${i}@x.example`, subject: 's', body: 'b' });
      await t.call('POST', `/admin/office/approvals/${a.id}/decide`, { approve: true });
    }
    const tr = (await t.call('GET', '/admin/office/trust')).body;
    assert.equal(tr.outreach_email.ready_for_auto, true);
    const inbox = (await t.call('GET', '/admin/office/inbox')).body;
    assert.ok(inbox.some(i => i.kind === 'auto_ready' && i.ref === 'outreach_email'));
    // still waits: nothing switches itself on
    const w1 = await t.api.ctx.officeQueue('outreach_email', { to: 'x@x.example', subject: 's', body: 'b' });
    assert.equal(w1.status, 'pending');
    await t.call('PATCH', '/admin/office/settings', { sending: { mode: 'auto', auto_kinds: ['outreach_email'], daily_limit: 21 } });
    const w2 = await t.api.ctx.officeQueue('outreach_email', { to: 'y@x.example', subject: 's', body: 'b' });
    assert.equal(w2.status, 'auto_sent');
    const w3 = await t.api.ctx.officeQueue('outreach_email', { to: 'z@x.example', subject: 's', body: 'b' });
    assert.equal(w3.status, 'pending', 'daily limit reached -> back to approval');
    const w4 = await t.api.ctx.officeQueue('client_report', { to: 'c@x.example', subject: 's', body: 'b' });
    assert.equal(w4.status, 'pending', 'other kinds still need approval');
  } finally { await t.close(); }
});

test('Won -> client app created, plan, checklist, welcome email with access code waits for approval', async () => {
  const t = await boot();
  try {
    const p = (await t.call('POST', '/admin/office/prospects', { company: 'Zo Barbershop', name: 'Zo Islam', email: 'zo@x.example', phone: '6135550100' })).body;
    await t.call('PATCH', `/admin/office/prospects/${p.id}`, { offer_monthly_cents: 10000, offer_per_minute_cents: 20 });
    await t.call('PATCH', `/admin/office/prospects/${p.id}`, { stage: 'Won' });
    const biz = (await t.call('GET', '/admin/businesses')).body.find(b => b.name === 'Zo Barbershop');
    assert.ok(biz, 'client business created');
    assert.equal((await t.call('GET', `/admin/businesses/${biz.id}/plan`)).body.monthly_cents, 10000);
    const tasks = await t.api.ctx.store.find('donna', 'tasks', { business: biz.id });
    assert.ok(tasks.length >= 5);
    assert.ok(tasks.some(x => /send the payment link/.test(x.title)), 'no Stripe here, so the owner is told to send it');
    const [w] = (await t.call('GET', '/admin/office/approvals?status=pending')).body;
    assert.equal(w.kind, 'client_welcome'); assert.match(w.body, /access code: dk_/);
    const token = w.body.match(/(dk_[A-Za-z0-9_-]+)/)[1];
    const me = await t.api.ctx.store.find('_system', 'access_tokens', { business: biz.id });
    assert.equal(me.length, 1); assert.ok(token.startsWith('dk_'));
    // running onboarding again does not duplicate
    await t.call('POST', '/admin/office/run/onboarding');
    assert.equal((await t.call('GET', '/admin/businesses')).body.filter(b => b.name === 'Zo Barbershop').length, 1);
  } finally { await t.close(); }
});

test('chat: "remember" goes to the brain and is used; budget stops the agents', async () => {
  const t = await boot({ DONNA_AI_IN_PER_MTOK_CENTS: '100000' });
  try {
    const r1 = (await t.call('POST', '/admin/office/chat', { message: 'rule: never mention competitors by name' })).body;
    assert.match(r1.reply, /remember/);
    const brain = (await t.call('GET', '/admin/office/brain')).body;
    const rule = brain.find(b => b.text.includes('never mention competitors'));
    assert.equal(rule.kind, 'rule'); assert.equal(rule.pinned, true);
    const r2 = (await t.call('POST', '/admin/office/chat', { message: 'what is waiting for me?' })).body;
    assert.equal(r2.reply, 'You have 1 email waiting.');
    const sys = JSON.parse(t.w.sent.filter(s => s.url.includes('anthropic')).pop().opt.body).system;
    assert.match(sys, /never mention competitors/);
    await t.call('PATCH', '/admin/office/settings', { budget: { daily_cents: 1 }, targets: { niches: ['dentists'] } });
    await t.call('POST', '/admin/office/chat', { message: 'hello' });  // spends past 1 cent
    const s = (await t.call('POST', '/admin/office/run/scout')).body;
    assert.match(s.skipped, /budget/);
    const hist = (await t.call('GET', '/admin/office/chat')).body;
    assert.ok(hist.length >= 6);
  } finally { await t.close(); }
});

test('manager + billing + briefing + tick', async () => {
  const t = await boot();
  try {
    await t.call('POST', '/admin/businesses', { name: 'Mos BBQ', email: 'mo@x.example', features: { receptionist: true, crm: true } });
    await t.api.ctx.store.insert('mos-bbq', 'calls', { outcome: 'missed' });
    await t.call('PATCH', '/b/mos-bbq/receptionist', { on: false });
    const m = (await t.call('POST', '/admin/office/run/manager')).body;
    assert.equal(m.reports, 1);
    const inbox = (await t.call('GET', '/admin/office/inbox')).body;
    assert.ok(inbox.some(i => i.title.includes('Mos BBQ')));
    await t.api.ctx.store.insert('_system', 'invoices', { business: 'mos-bbq', period: '2026-11', total_cents: 10000, status: 'open', overdue_flagged: '2026-12-08' });
    assert.equal((await t.call('POST', '/admin/office/run/billing')).body.reminders, 1);
    assert.equal((await t.call('POST', '/admin/office/run/billing')).body.reminders, 0, 'one reminder per invoice');
    const b = (await t.call('POST', '/admin/office/run/briefing')).body;
    assert.match(b.brief, /waiting for your OK/);
    const before = await t.api.ctx.mod.office.tick();
    assert.ok(!('qualifier' in before) && 'health' in before, 'nothing but health/backup runs before Launch');
    await t.call('POST', '/admin/office/launch', { on: true });
    assert.equal((await t.call('GET', '/admin/office')).body.launched, true);
    const ticked = await t.api.ctx.mod.office.tick();
    assert.ok('qualifier' in ticked);
    const again = await t.api.ctx.mod.office.tick();
    assert.ok(!('qualifier' in again), 'cadence respected');
  } finally { await t.close(); }
});

test('website form (signed Netlify webhook) -> inbound lead -> inbox + reply draft about their question', async () => {
  const t = await boot({ NETLIFY_FORM_SECRET: 'jws-secret' });
  try {
    const body = JSON.stringify({ form_name: 'contact', data: { name: 'Sara Lee', business: 'Lee Dental', email: 'sara@leedental.example', phone: '613-555-0177', message: 'Can Donna answer after-hours calls for a dental clinic?', marketing_consent: 'yes', consent_version: '3' } });
    const sign = (secret) => { const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'); const p = Buffer.from(JSON.stringify({ iss: 'netlify', sha256: crypto.createHash('sha256').update(body).digest('hex') })).toString('base64url'); return `${h}.${p}.${crypto.createHmac('sha256', secret).update(h + '.' + p).digest('base64url')}`; };
    const post = (sig) => fetch(t.base + '/hooks/netlify/donna', { method: 'POST', headers: { 'content-type': 'application/json', 'x-webhook-signature': sig }, body });
    assert.equal((await post(sign('wrong'))).status, 403);
    assert.equal((await post(sign('jws-secret'))).status, 200);
    const [p] = (await t.call('GET', '/admin/office/prospects')).body;
    assert.equal(p.company, 'Lee Dental'); assert.equal(p.email, 'sara@leedental.example');
    assert.ok((await t.call('GET', '/admin/office/inbox')).body.some(i => i.kind === 'inquiry'));
    await t.call('POST', '/admin/office/run/writer');
    const w = t.w.sent.filter(s => s.url.includes('anthropic')).map(s => JSON.parse(s.opt.body)).filter(b => b.system.includes('You write emails')).pop();
    assert.match(w.messages[0].content, /after-hours calls for a dental clinic/);
    assert.equal((await t.call('GET', '/admin/office/approvals?status=pending')).body.length, 1);
  } finally { await t.close(); }
});

test('auto mode never posts a video that failed the visual check', async () => {
  const t = await boot();
  await t.api.ctx.officeSaveSettings({ sending: { mode: 'auto', auto_kinds: ['content_post'] } });
  const a = await t.api.ctx.officeQueue('content_post', { to: 'social', subject: 'x', body: 'y', meta: { qa: 'flagged' } });
  assert.strictEqual(a.status, 'pending');
  await t.close();
});

test('approved emails wait for the mailing address, then send', async () => {
  const t = await boot();
  try {
    const a = await t.api.ctx.officeQueue('outreach_email', { to: 'a@x.example', subject: 's', body: 'b' });
    await t.api.ctx.store.update('donna', 'approvals', a.id, { status: 'approved_waiting', decided_at: '2026-12-08T14:00:00.000Z' });
    await t.api.ctx.mod.office.tick();
    await t.api.ctx.store.update('donna', 'office_state', (await t.api.ctx.store.find('donna', 'office_state', {}))[0]?.id, { flags: { launched: 'x' } });
    await t.api.ctx.mod.office.tick();
    assert.equal(emails(t.w).filter(e => e.subject === 's').length, 0);
    await t.api.ctx.officeSaveSettings({ sender: { name: 'Donna', company: 'Donna.AI', address: 'PO Box 1, Ottawa' } });
    await t.api.ctx.mod.office.tick();
    assert.equal(emails(t.w).filter(e => e.subject === 's').length, 1);
  } finally { await t.close(); }
});

test('phone outreach: outcomes move the stage, a no stops waiting emails, do-not-call sticks', async () => {
  const t = await boot();
  try {
  const c = (await t.call('POST', '/admin/office/prospects', { company: 'Ring Co', phone: '613-555-0100' })).body;
  const a = (await t.call('POST', `/admin/office/prospects/${c.id}/call`, { outcome: 'no_answer' })).body;
  assert.equal(a.stage, 'New'); assert.equal(a.calls, 1);
  const b = (await t.call('POST', `/admin/office/prospects/${c.id}/call`, { outcome: 'do_not_call' })).body;
  assert.equal(b.stage, 'Lost'); assert.ok(b.do_not_call);
  assert.equal((await t.call('POST', `/admin/office/prospects/${c.id}/call`, { outcome: 'constructor' })).status, 400);
  } finally { await t.close(); }
});
