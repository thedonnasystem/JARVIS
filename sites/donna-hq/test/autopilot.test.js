'use strict';
// Autopilot: chat that acts, smarter memory, reply detection, Cal.com bookings, Telegram pings, health, backup,
// weekly proposals, the Jarvis report, and engine fallback.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');
const { createApi } = require('../api');
const { MemoryStore } = require('../api/store');
const { rank } = require('../api/recall');

const ADMIN = 'admin-test';
const tick = () => new Promise(r => setTimeout(r, 30));

function fakeWorld() {
  const sent = [];
  const fetchImpl = async (url, opt = {}) => {
    sent.push({ url: String(url), opt });
    const j = (o, s = 200) => ({ ok: s < 400, status: s, text: async () => JSON.stringify(o), json: async () => o });
    if (url.includes('api.anthropic.com')) {
      const b = JSON.parse(opt.body); const sys = b.system, user = b.messages[0].content;
      let text = 'ok';
      if (sys.includes('runs the Donna.AI office')) {
        const last = user.split('\n').pop();
        if (/pause emails/i.test(last)) text = JSON.stringify({ reply: 'Pausing emails.', actions: [{ do: 'pause', what: 'emails' }] });
        else if (/resume/i.test(last)) text = JSON.stringify({ reply: 'Back on.', actions: [{ do: 'resume', what: 'emails' }] });
        else if (/dentists/i.test(last)) text = JSON.stringify({ reply: 'On it.', actions: [{ do: 'find_prospects', niche: 'dentists', city: 'Kanata', count: 10 }] });
        else if (/glebe/i.test(last)) text = '```json\n' + JSON.stringify({ reply: 'Done.', actions: [{ do: 'set_stage', prospect: 'glebe', stage: 'Contacted' }, { do: 'launch_rockets' }] }) + '\n```';
        else text = JSON.stringify({ reply: 'Nothing to do.', actions: [] });
      } else if (sys.includes('prospect scout')) text = JSON.stringify([{ company: 'Kanata Smiles', website: 'https://kanatasmiles.example', phone: '613-555-0199', city: 'Kanata', why: 'small clinic' }]);
      else if (sys.includes('A prospect replied')) text = JSON.stringify({ intent: 'interested', summary: 'Wants to see a demo next week', reply: 'Happy to show you. Pick a time here.' });
      else if (sys.includes("Donna's research desk")) text = JSON.stringify({ lessons: ['Put the hook in the first 2 seconds; no intro.', 'Burn captions in: most views start muted.'], proposals: [{ title: 'Captions', why: 'muted viewing', change: { type: 'rule', text: 'Every video script must work with the sound off.' } }] });
      else if (sys.includes('reviewing your own week')) text = JSON.stringify({ summary: 'Quiet week. 1 reply.', proposals: [{ title: 'Scout more', why: 'only 1 found', change: { type: 'setting', path: 'targets.per_day', value: 15 } }, { title: 'Bad one', why: 'x', change: { type: 'setting', path: 'budget.daily_cents', value: 99999 } }, { title: 'Shorter emails', why: 'edits', change: { type: 'rule', text: 'Keep first emails under 80 words.' } }] });
      return j({ content: [{ type: 'text', text }], usage: { input_tokens: 500, output_tokens: 100 } });
    }
    if (url.includes('api.telegram.org')) return j({ ok: true });
    if (url.includes('api.groq.com')) { const b = JSON.parse(opt.body); const sys = b.messages[0].content; const txt = sys.includes('runs the Donna.AI office') ? JSON.stringify({ reply: 'free brain here', actions: [] }) : sys.includes('You write emails') ? JSON.stringify({ subject: 'Quick question', body: 'Hi, free writer.' }) : 'ok'; return j({ choices: [{ message: { content: '<think>x</think>' + txt } }], usage: {} }); }
    if (url.includes('api.cal.com/v2/me')) return j({ status: 'success', data: { username: 'moe' } });
    if (url.includes('api.cal.com/v2/event-types')) return j({ status: 'success', data: { id: 1 } }, 201);
    if (url.includes('api.cal.com/v2/webhooks')) return opt.method === 'POST' ? j({ status: 'success', data: { id: 9 } }, 201) : j({ status: 'success', data: [] });
    if (url.includes('api.resend.com')) return j({ id: 'em_1' });
    return j({ error: 'unexpected' }, 500);
  };
  return { sent, fetchImpl };
}

async function boot(env = {}) {
  let clock = '2026-12-08T15:00:00.000Z';
  const w = fakeWorld();
  const api = createApi({ store: new MemoryStore(), fetchImpl: w.fetchImpl, clock: () => clock,
    env: { DONNA_ADMIN_TOKEN: ADMIN, DONNA_APP_KEY: crypto.randomBytes(32).toString('base64'), ANTHROPIC_API_KEY: 'sk-ant', RESEND_API_KEY: 're_x', MAIL_FROM: 'Donna <donna@mail.example>', PUBLIC_URL: 'https://hq.test', INBOUND_EMAIL_SECRET: 'in-secret-123', CALCOM_WEBHOOK_SECRET: 'cal-secret', TELEGRAM_BOT_TOKEN: 'bot1:x', DONNA_OWNER_CHAT_ID: '42', ...env } });
  await api.ctx.ensureDonna();
  const server = http.createServer((req, res) => { let raw = ''; req.on('data', d => (raw += d)); req.on('end', () => api.handle(req, res, raw)); });
  await new Promise(r => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, p, body, auth = true, headers = {}) => {
    const raw = typeof body === 'string' ? body : body ? JSON.stringify(body) : undefined;
    const r = await fetch(base + p, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(auth ? { authorization: 'Bearer ' + ADMIN } : {}), ...headers }, body: raw });
    const t = await r.text(); let b; try { b = JSON.parse(t); } catch { b = t; } return { status: r.status, body: b };
  };
  return { api, w, call, base, setNow: v => (clock = v), close: () => new Promise(r => server.close(r)) };
}

test('memory: BM25 finds notes by meaning-ish (stems, rare words), pinned rules first', () => {
  const rows = [
    { text: 'Business owners like short emails', kind: 'lesson', created_at: '2026-12-01' },
    { text: 'Dentists in Kanata prefer morning calls', kind: 'fact', created_at: '2026-12-02' },
    { text: 'Never mention prices in a first email', kind: 'rule', pinned: true, created_at: '2026-11-01' },
    { text: 'Plumbers answer texts faster', kind: 'fact', created_at: '2026-12-03' },
  ];
  const out = rank(rows, 'write to a dental clinic: dentist in kanata', 3);
  assert.equal(out[0].pinned, true);
  assert.match(out[1].text, /Dentists in Kanata/);
});

test('chat acts: pause/resume emails, find prospects on order, set stage, unknown actions ignored, Jarvis can order', async () => {
  const t = await boot();
  try {
    let r = (await t.call('POST', '/admin/office/chat', { message: 'pause emails for now' })).body;
    assert.match(r.reply, /emails paused/);
    assert.equal((await t.call('GET', '/admin/office/settings')).body.agents.writer, false);
    r = (await t.call('POST', '/admin/office/chat', { message: 'ok resume them' })).body;
    assert.equal((await t.call('GET', '/admin/office/settings')).body.agents.writer, true);

    r = (await t.call('POST', '/admin/office/chat', { message: 'find 10 dentists in Kanata', from: 'jarvis' })).body;
    assert.match(r.reply, /searching for 10 dentists in Kanata/);
    await tick();
    const ps = (await t.call('GET', '/admin/office/prospects')).body;
    assert.equal(ps.length, 1); assert.equal(ps[0].niche, 'dentists');
    const chat = (await t.call('GET', '/admin/office/chat')).body;
    assert.ok(chat.some(x => x.role === 'jarvis'));

    await t.call('POST', '/admin/office/prospects', { company: 'Glebe Plumbing', email: 'info@glebe.example' });
    r = (await t.call('POST', '/admin/office/chat', { message: 'move glebe to contacted' })).body;
    assert.equal(r.actions.length, 1);
    assert.equal((await t.call('GET', '/admin/office/prospects?stage=Contacted')).body[0].company, 'Glebe Plumbing');
  } finally { await t.close(); }
});

test('replies: stop follow-ups, draft an answer with the booking link, ping the owner; unsubscribe suppresses', async () => {
  const t = await boot();
  try {
    await t.call('PATCH', '/admin/office/settings', { booking: { link: 'https://cal.com/donna/consult' } });
    const c = (await t.call('POST', '/admin/office/prospects', { company: 'Glebe Plumbing', email: 'info@glebe.example' })).body;
    await t.api.ctx.officeQueue('followup_email', { to: c.email, subject: 'Following up', body: 'Hi again', contact_id: c.id });
    assert.equal((await t.call('POST', '/hooks/inbound-email/wrong', { from: 'x@y.com', text: 'hi' }, false)).status, 404);
    const res = (await t.call('POST', '/hooks/inbound-email/in-secret-123', { type: 'email.received', data: { from: 'Bob <INFO@glebe.example>', subject: 'Re: Missed calls', text: 'Sounds interesting, can you show me?\n\nOn Mon, Donna wrote:\n> old' } }, false)).body;
    assert.equal(res.intent, 'interested');
    const ap = (await t.call('GET', '/admin/office/approvals')).body;
    assert.equal(ap.find(a => a.kind === 'followup_email').status, 'cancelled');
    const reply = ap.find(a => a.kind === 'reply_email');
    assert.equal(reply.subject, 'Re: Missed calls'); assert.equal(reply.status, 'pending');
    const prompt = JSON.parse(t.w.sent.find(s => s.url.includes('anthropic') && s.opt.body.includes('A prospect replied')).opt.body);
    assert.match(prompt.system, /cal\.com\/donna\/consult/);
    assert.doesNotMatch(prompt.messages[0].content, /old/, 'quoted history is cut');
    const inbox = (await t.call('GET', '/admin/office/inbox')).body;
    assert.ok(inbox.some(x => x.kind === 'hot_reply' && x.urgent));
    const pushed = await t.api.ctx.mod.autopilot.tick();
    assert.ok(pushed.pushed >= 1);
    const tg = t.w.sent.filter(s => s.url.includes('telegram'));
    assert.equal(tg.length, 1); assert.match(JSON.parse(tg[0].opt.body).text, /Glebe Plumbing replied/);
    assert.equal((await t.api.ctx.mod.autopilot.tick()).pushed, 0, 'nothing sent twice');

    await t.call('POST', '/hooks/inbound-email/in-secret-123', { from: 'info@glebe.example', subject: 'stop', text: 'Please unsubscribe me' }, false);
    const p = (await t.call('GET', '/admin/office/prospects')).body[0];
    assert.ok(p.replied);
    assert.equal((await t.api.ctx.store.find('donna', 'suppressions', { email: 'info@glebe.example' })).length, 1);
    assert.equal((await t.call('GET', '/admin/office/approvals')).body.find(a => a.kind === 'reply_email').status, 'cancelled');
  } finally { await t.close(); }
});

test('Cal.com booking moves the prospect to Demo booked and pings; bad signature refused', async () => {
  const t = await boot();
  try {
    const c = (await t.call('POST', '/admin/office/prospects', { company: 'Kanata Smiles', email: 'hi@smiles.example' })).body;
    const body = JSON.stringify({ triggerEvent: 'BOOKING_CREATED', payload: { title: 'AI consultation', startTime: '2026-12-10T19:00:00Z', attendees: [{ email: 'hi@smiles.example', name: 'Dr. Lee' }] } });
    assert.equal((await t.call('POST', '/hooks/calcom', body, false, { 'x-cal-signature-256': 'nope' })).status, 401);
    const sig = crypto.createHmac('sha256', 'cal-secret').update(body).digest('hex');
    assert.equal((await t.call('POST', '/hooks/calcom', body, false, { 'x-cal-signature-256': sig })).status, 200);
    assert.equal((await t.api.ctx.store.get('donna', 'contacts', c.id)).stage, 'Demo booked');
    assert.ok((await t.call('GET', '/admin/office/inbox')).body.some(x => x.kind === 'booking' && /Booked: Kanata Smiles/.test(x.title)));
  } finally { await t.close(); }
});

test('health, backup, weekly proposals (only allowed changes), Jarvis report once a day, budget ping', async () => {
  const t = await boot();
  try {
    let h = (await t.call('POST', '/admin/office/run/health')).body;
    assert.equal(h.ok, false, 'no backup yet is a problem');
    const b = (await t.call('POST', '/admin/office/run/backup')).body;
    assert.ok(b.bytes > 0);
    const list = (await t.call('GET', '/admin/office/backups')).body; assert.equal(list.length, 1);
    assert.equal((await t.call('GET', `/admin/office/backups/${list[0].id}`)).status, 200);
    h = (await t.call('POST', '/admin/office/run/health')).body; assert.equal(h.ok, true);

    const rf = (await t.call('POST', '/admin/office/run/reflect')).body;
    assert.equal(rf.proposals, 2, 'the budget proposal is dropped');
    const props = (await t.call('GET', '/admin/office/inbox')).body.filter(x => x.kind === 'proposal');
    const scout = props.find(x => x.change.type === 'setting');
    await t.call('POST', `/admin/office/inbox/${scout.id}/apply`);
    assert.equal((await t.call('GET', '/admin/office/settings')).body.targets.per_day, 15);
    const rule = props.find(x => x.change.type === 'rule');
    await t.call('POST', `/admin/office/inbox/${rule.id}/apply`);
    assert.ok((await t.call('GET', '/admin/office/brain')).body.some(x => x.kind === 'rule' && x.pinned && /80 words/.test(x.text)));
    assert.equal((await t.call('POST', `/admin/office/inbox/${rule.id}/apply`)).status, 400);

    const r1 = (await t.call('POST', '/admin/office/report/claim')).body;
    assert.equal(r1.first, true); assert.match(r1.text, /Waiting for your OK/); assert.match(r1.text, /Quiet week/);
    assert.equal((await t.call('POST', '/admin/office/report/claim')).body.first, false);

    await t.call('PATCH', '/admin/office/settings', { budget: { daily_cents: 1 }, prompts: { writer: 'Always mention we are local.' } });
    await t.api.ctx.store.insert('donna', 'office_runs', { agent: 'scout', day: '2026-12-08', cost_cents: 50, status: 'ok' });
    assert.match((await t.call('POST', '/admin/office/chat', { message: 'anything?' })).body.reply, /AI budget/);
    await t.call('POST', '/admin/office/chat', { message: 'anything?' });
    assert.equal((await t.call('GET', '/admin/office/inbox')).body.filter(x => x.title === 'Daily AI budget reached').length, 1, 'one ping, not one per call');
  } finally { await t.close(); }
});

test('owner instructions reach the prompt; engine fallback picks the next connected engine', async () => {
  const t = await boot();
  try {
    await t.call('PATCH', '/admin/office/settings', { prompts: { chat: 'Answer in one line.' }, ai: { model: 'claude-sonnet-5-5' } });
    await t.call('POST', '/admin/office/chat', { message: 'hello' });
    const last = JSON.parse(t.w.sent.filter(s => s.url.includes('anthropic')).pop().opt.body);
    assert.match(last.system, /Answer in one line/); assert.equal(last.model, 'claude-sonnet-5-5');
    const studio = t.api.ctx.mod.studio; const st = await studio.settings();
    assert.equal(studio.pickEngine(st, { engine: 'hero_veo' }, { heygen: true }).name, 'heygen');
    assert.equal(studio.pickEngine(st, { engine: 'heygen' }, { heygen: true, fal: true }).name, 'heygen');
    assert.equal(studio.pickEngine(st, { engine: 'heygen', tries: 2 }, { heygen: true, fal: true }).name, 'omnihuman');
    assert.equal(studio.pickEngine(st, { engine: 'heygen' }, {}), null);
    await t.call('PATCH', '/admin/studio/settings', { content: { engine_overrides: { heygen: { cents_per_sec: 2.5 } } } });
    assert.equal((await t.call('GET', '/admin/studio')).body.engines.heygen.cents_per_sec, 2.5);
  } finally { await t.close(); }
});

test('Cal.com in one click: event + webhook with the secret, booking link saved', async () => {
  const t = await boot({ CALCOM_API_KEY: 'cal_live_x' });
  try {
    const r = (await t.call('POST', '/admin/office/calcom/setup')).body;
    assert.deepEqual(r, { event: 'created', webhook: 'added', booking_link: 'https://cal.com/moe/free-ai-consultation' });
    const wh = JSON.parse(t.w.sent.find(s => s.url.endsWith('/v2/webhooks') && s.opt.method === 'POST').opt.body);
    assert.equal(wh.secret, 'cal-secret'); assert.equal(wh.subscriberUrl, 'https://hq.test/api/hooks/calcom');
    assert.equal((await t.call('GET', '/admin/office/settings')).body.booking.link, 'https://cal.com/moe/free-ai-consultation');
  } finally { await t.close(); }
});

test('free brain: inside jobs run on free models, research stays on Claude, cold-email writer chosen by results', async () => {
  const t = await boot({ GROQ_API_KEY: 'gsk_x' });
  try {
    const r = (await t.call('POST', '/admin/office/chat', { message: 'hello' })).body;
    assert.equal(r.reply, 'free brain here');
    assert.equal(t.w.sent.filter(s => s.url.includes('anthropic')).length, 0, 'chat did not touch Claude');
    // research needs the web: Claude
    await t.call('PATCH', '/admin/office/settings', { targets: { niches: ['dentists'] } });
    await t.call('POST', '/admin/office/run/scout');
    assert.ok(t.w.sent.some(s => s.url.includes('anthropic') && s.opt.body.includes('prospect scout')));
    // stats: Claude-written vs free-written cold emails and replies
    const st = t.api.ctx.store;
    const c1 = await st.insert('donna', 'contacts', { company: 'A', tags: ['prospect'], replied: '2026-12-09T00:00:00Z' });
    const c2 = await st.insert('donna', 'contacts', { company: 'B', tags: ['prospect'] });
    await st.insert('donna', 'approvals', { kind: 'outreach_email', status: 'sent', sent_at: '2026-12-08T10:00:00Z', decided_at: 'x', contact_id: c1.id, meta: { writer: 'free' } });
    await st.insert('donna', 'approvals', { kind: 'outreach_email', status: 'sent', sent_at: '2026-12-08T10:00:00Z', decided_at: 'x', edited: true, contact_id: c2.id, meta: { writer: 'claude' } });
    const g = await t.api.ctx.officeEmailStats();
    assert.deepEqual([g.free.sent, g.free.replied, g.free.clean_rate, g.claude.sent, g.claude.replied, g.claude.clean_rate], [1, 1, 1, 1, 0, 0]);
    // owner can force the writer; the approval records who wrote it
    await t.call('PATCH', '/admin/office/settings', { ai: { email_writer: 'free' }, sender: { address: 'PO Box 1, Ottawa ON' } });
    await t.call('POST', '/admin/office/prospects', { company: 'Glebe Plumbing', email: 'info@glebe.example' });
    const p = (await t.call('GET', '/admin/office/prospects')).body.find(x => x.company === 'Glebe Plumbing');
    await st.update('donna', 'contacts', p.id, { qualified_at: 'x', score: 90 });
    await t.call('POST', '/admin/office/run/writer');
    const ap = (await t.call('GET', '/admin/office/approvals')).body.find(a => a.contact_id === p.id);
    assert.equal(ap.meta.writer, 'free'); assert.equal(ap.subject, 'Quick question');
    // owner switch: everything back on Claude
    await t.call('PATCH', '/admin/office/settings', { ai: { free: false } });
    const before = t.w.sent.filter(s => s.url.includes('anthropic')).length;
    await t.call('POST', '/admin/office/chat', { message: 'hello again' });
    assert.equal(t.w.sent.filter(s => s.url.includes('anthropic')).length, before + 1);
  } finally { await t.close(); }
});

test('strategist: weekly web research becomes lessons in her memory + a proposal, rotating fields', async () => {
  const t = await boot();
  try {
    const r = (await t.call('POST', '/admin/office/run/strategist')).body;
    assert.equal(r.lessons, 2); assert.equal(r.proposals, 1);
    const req = JSON.parse(t.w.sent.find(s => s.url.includes('anthropic') && s.opt.body.includes('research desk')).opt.body);
    assert.ok(req.tools && req.tools.some(x => x.name === 'web_search'), 'uses live web search');
    assert.ok((await t.call('GET', '/admin/office/brain')).body.some(b => b.kind === 'lesson' && /first 2 seconds/.test(b.text)));
    assert.equal((await t.call('POST', '/admin/office/run/strategist')).body.field.startsWith('cold email'), true, 'next week: next field');
  } finally { await t.close(); }
});

test('approvals reach the owner on Telegram: each video with Approve/Reject buttons; emails only once they could really send; never twice, not at night', async () => {
  const t = await boot();
  try {
    const q = t.api.ctx.officeQueue;
    const v = await q('content_post', { to: 'social', subject: 'A missed call is money walking out the door.', body: 'Caption #donna', meta: { post_id: 'p1', media_id: 'm1' } });
    await q('outreach_email', { to: 'info@glebe.example', subject: 'Missed calls', body: 'Hi there', business: 'Glebe Plumbing' });
    t.setNow('2026-12-09T04:00:00.000Z');   // 23:00 Toronto
    assert.deepEqual(await t.api.ctx.mod.autopilot.pushApprovals(), { held: 'night' });
    t.setNow('2026-12-09T15:00:00.000Z');
    const r = await t.api.ctx.mod.autopilot.pushApprovals();
    assert.deepEqual(r, { videos: 1, emails: 0 }, 'no mailing address yet, so the email is held back');
    const vid = t.w.sent.find(s => s.url.endsWith('/sendVideo'));
    const b = JSON.parse(vid.opt.body);
    assert.equal(b.chat_id, '42');
    assert.match(b.video, /^https:\/\/hq\.test\/api\/public\/media\/m1\?e=\d+&s=[0-9a-f]{32}$/);
    assert.match(b.caption, /missed call is money/);
    const [yes, no] = b.reply_markup.inline_keyboard[0].map(x => x.url);
    assert.match(yes, new RegExp(`^https://hq\\.test/api/public/donna/decide\\?a=${v.id}&d=y&s=[0-9a-f]{32}$`));
    // Reject opens a page that asks why; the reason becomes a rule
    const pg = await fetch(no.replace('https://hq.test/api', t.base));
    assert.equal(pg.status, 200); const html = await pg.text(); assert.match(html, /Why are you rejecting it\?/); assert.match(html, /name="reason" value="Her hair looks wrong"/);
    const forged = await fetch(no.replace('https://hq.test/api', t.base).replace(/s=[0-9a-f]+/, 's=' + '0'.repeat(32)));
    assert.equal(forged.status, 403, 'a tampered link does nothing');
    const sig = new URL(no).searchParams.get('s');
    const post = await fetch(t.base + '/public/donna/decide', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ a: v.id, s: sig, reason: 'Her hair looks wrong', other: 'and the phone has 8 cameras' }) });
    assert.match(await post.text(), /never repeat: “Her hair looks wrong. and the phone has 8 cameras”/);
    const ap = (await t.call('GET', '/admin/office/approvals')).body.find(x => x.id === v.id);
    assert.equal(ap.status, 'rejected');
    const rule = (await t.api.ctx.store.find('donna', 'brain', { kind: 'rule', pinned: true })).find(r => /8 cameras/.test(r.text));
    assert.ok(rule, 'the reason is now a pinned rule');
    assert.match(await (await fetch(yes.replace('https://hq.test/api', t.base))).text(), /Already rejected/);
    assert.deepEqual(await t.api.ctx.mod.autopilot.pushApprovals(), { videos: 0, emails: 0 }, 'nothing sent twice');
    await t.api.ctx.officeSaveSettings({ sender: { name: 'Donna', company: 'Donna.AI', address: 'PO Box 1, Ottawa ON' } });
    assert.deepEqual(await t.api.ctx.mod.autopilot.pushApprovals(), { videos: 0, emails: 1 });
    const mail = JSON.parse(t.w.sent.filter(s => s.url.endsWith('/sendMessage')).pop().opt.body);
    assert.match(mail.text, /To: info@glebe\.example \(Glebe Plumbing\)/);
    assert.ok((await t.api.ctx.mod.autopilot.tick()).approvals, 'runs on the regular tick');
  } finally { await t.close(); }
});

test('every video already made reaches the owner once: engine tests become rate-only (approving never posts), old-button messages are re-sent with working buttons', async () => {
  const t = await boot();
  try {
    const st = t.api.ctx.store;
    const tp = await st.insert('donna', 'posts', { hook: 'Engine test: HeyGen', status: 'test_ready', bakeoff: true, media_id: 'mt1', engine: 'heygen' });
    await st.insert('donna', 'posts', { hook: 'no video', status: 'test_ready', bakeoff: true });
    const old = await t.api.ctx.officeQueue('content_post', { to: 'social', subject: 'Old one', body: 'cap', meta: { post_id: 'px', media_id: 'm9' } });
    await st.update('donna', 'approvals', old.id, { tg_sent: '2026-12-08T10:00:00.000Z' });
    t.setNow('2026-12-09T15:00:00.000Z');
    assert.deepEqual(await t.api.ctx.mod.autopilot.pushApprovals(), { videos: 2, emails: 0 });
    const caps = t.w.sent.filter(s => s.url.endsWith('/sendVideo')).map(s => JSON.parse(s.opt.body).caption);
    assert.ok(caps.some(c => /engine test video, rate it \(never posted\)/.test(c)));
    assert.deepEqual(await t.api.ctx.mod.autopilot.pushApprovals(), { videos: 0, emails: 0 }, 'backfill runs once');
    const [ta] = await st.find('donna', 'approvals', { subject: 'Engine test: HeyGen' });
    const r = await t.api.ctx.mod.office.decide(ta.id, { approve: true });
    assert.equal(r.status, 'approved'); assert.equal(r.send.rated_only, true);
    assert.ok(!t.w.sent.some(s => /graph\.facebook|tiktok|youtube/.test(s.url)), 'nothing posted');
    assert.equal((await st.get('donna', 'posts', tp.id)).approval_id, ta.id, 'counts on the scoreboard');
  } finally { await t.close(); }
});

test('once Jarvis handles the taps, buttons stay in the chat and waiting videos are re-sent once with them', async () => {
  const t = await boot();
  try {
    const v = await t.api.ctx.officeQueue('content_post', { to: 'social', subject: 'Hook', body: 'cap', meta: { post_id: 'p1', media_id: 'm1' } });
    t.setNow('2026-12-09T15:00:00.000Z');
    await t.api.ctx.mod.autopilot.pushApprovals();
    const first = JSON.parse(t.w.sent.filter(s => s.url.endsWith('/sendVideo')).pop().opt.body).reply_markup.inline_keyboard[0];
    assert.ok(first[0].url, 'links before Jarvis is ready');
    assert.deepEqual((await t.call('POST', '/admin/office/telegram-buttons', { inline: true })).body, { inline: true });
    assert.deepEqual(await t.api.ctx.mod.autopilot.pushApprovals(), { videos: 1, emails: 0 }, 're-sent once');
    const again = JSON.parse(t.w.sent.filter(s => s.url.endsWith('/sendVideo')).pop().opt.body).reply_markup.inline_keyboard[0];
    assert.deepEqual(again.map(b => b.callback_data), [`dn:y:${v.id}`, `dn:n:${v.id}`]);
    await t.call('POST', '/admin/office/telegram-buttons', { inline: true });
    assert.deepEqual(await t.api.ctx.mod.autopilot.pushApprovals(), { videos: 0, emails: 0 }, 'Jarvis restarting does not re-send');
  } finally { await t.close(); }
});
