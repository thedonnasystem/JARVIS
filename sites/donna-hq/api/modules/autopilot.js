'use strict';
// Autopilot: the parts that let the Donna office run for weeks without the owner touching code.
//
//   notify      every alert lands in the HQ inbox; urgent ones (hot reply, booking, inquiry, breakage) also go to the
//               owner on Telegram (TELEGRAM_BOT_TOKEN + DONNA_OWNER_CHAT_ID), bundled, rate-limited, quiet at night
//   chat acts   "find 10 dentists in Kanata", "pause emails", "draft Zo's offer", "make a video about X": Donna turns the
//               message into actions from a fixed list. Anything that leaves the building still waits for approval.
//   replies     /hooks/inbound-email/:secret: a reply stops follow-ups, gets read, and a draft answer (with the booking
//               link) goes to the approval queue; "unsubscribe" suppresses the address at once
//   bookings    /hooks/calcom: a booked consultation moves the prospect to "Demo booked" and pings the owner
//   health      hourly self-check; stuck videos are retried; issues go to the inbox and the morning brief
//   backup      daily snapshot of the office's data (gzip JSON) into media storage, last 14 kept
//   reflect     weekly: a summary into her memory + up to 3 proposed changes the owner approves or ignores
//   report      /admin/office/report: the daily report Jarvis reads, acts on and forwards to the owner
const crypto = require('crypto');
const zlib = require('zlib');

module.exports = (r, ctx) => {
  const { store, L, S } = ctx;
  const OFFICE = 'donna';
  const today = () => ctx.now().slice(0, 10);
  const office = () => ctx.mod.office;
  const URGENT = ['hot_reply', 'booking', 'inquiry'];
  const PUSH = ['hot_reply', 'booking', 'inquiry', 'client_alert', 'alert', 'auto_ready', 'proposal', 'email'];

  // ---- notify ----------------------------------------------------------------------------------------------------
  async function notify(kind, title, detail = '', opt = {}) {
    if (opt.key) { const [dup] = await store.find(OFFICE, 'office_inbox', { key: opt.key }); if (dup) return dup; }
    return store.insert(OFFICE, 'office_inbox', { kind, title: L.str(title, 200), detail: L.str(detail, 1500) || '', ref: opt.ref || null, key: opt.key || null, change: opt.change || null, urgent: !!opt.urgent || URGENT.includes(kind), status: 'open' });
  }
  ctx.notify = notify;

  const tg = () => (ctx.env.TELEGRAM_BOT_TOKEN && ctx.env.DONNA_OWNER_CHAT_ID) ? { token: ctx.env.TELEGRAM_BOT_TOKEN, chat: ctx.env.DONNA_OWNER_CHAT_ID } : null;
  async function telegram(text) {
    const t = tg(); if (!t) return { ok: false, not_connected: true };
    try {
      const res = await ctx.integrations.fetch(`https://api.telegram.org/bot${t.token}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: t.chat, text: text.slice(0, 4000), disable_web_page_preview: true }) });
      return { ok: res.ok };
    } catch (e) { return { ok: false, error: e.message }; }
  }
  // Bundles everything new into one message. Max 6 messages an hour; 22:00-07:00 only urgent things go out.
  async function pushPending() {
    if (!tg()) return { skipped: 'Telegram not set' };
    const open = (await store.find(OFFICE, 'office_inbox', { status: 'open' }, { limit: 300 })).filter(x => !x.pushed);
    if (!open.length) return { pushed: 0 };
    const hm = L.localParts(ctx.now()).hm, night = hm >= '22:00' || hm < '07:00';
    const skip = open.filter(x => !PUSH.includes(x.kind));
    for (const x of skip) await store.update(OFFICE, 'office_inbox', x.id, { pushed: 'skip' });
    const send = open.filter(x => PUSH.includes(x.kind) && (!night || x.urgent));
    if (!send.length) return { pushed: 0 };
    const hourAgo = new Date(Date.parse(ctx.now()) - 3600e3).toISOString();
    const recent = (await store.find(OFFICE, 'pushes', {}, { limit: 20 })).filter(p => p.at > hourAgo).length;
    if (recent >= 6 && !send.some(x => x.urgent)) return { held: send.length };
    const lines = send.slice(0, 8).map(x => `${x.urgent ? '🔥' : '•'} ${x.title}${x.detail ? '\n   ' + L.str(x.detail, 220) : ''}`);
    if (send.length > 8) lines.push(`…and ${send.length - 8} more in HQ.`);
    const res = await telegram(`Donna:\n${lines.join('\n')}\n\nOpen HQ to act on these.`);
    if (!res.ok) return { error: res.error || 'Telegram refused the message' };
    for (const x of send) await store.update(OFFICE, 'office_inbox', x.id, { pushed: ctx.now() });
    await store.insert(OFFICE, 'pushes', { at: ctx.now(), n: send.length });
    return { pushed: send.length };
  }

  // ---- approvals in the owner's Telegram (Dec 13 2026: he never saw content to clear; it only sat in HQ) ----------------
  // Each finished video goes to his chat as the video itself with Approve / Reject buttons. The bot is Jarvis's, so Jarvis
  // handles the tap and calls /admin/office/approvals/:id/decide. Emails go only once they could really send (mailing
  // address + email connected), up to 10 a day; before that, approving one would only fail. Nothing goes out 22:00-07:00.
  const MAIL_KINDS = ['outreach_email', 'followup_email', 'offer_email', 'reply_email'];
  // Buttons are signed links to Donna's own page (Dec 13 2026), so they work without anything on Jarvis's side: Approve records it in
  // one tap; Reject opens a page that asks why (quick reasons or his own words) and Donna turns the reason into a rule.
  const decideKey = () => L.appKey(ctx.env) || Buffer.from(String(ctx.env.DONNA_ADMIN_TOKEN || 'donna-decide'));
  const decideSig = (id, d) => crypto.createHmac('sha256', decideKey()).update(`decide:${id}:${d}`).digest('hex').slice(0, 32);
  const decideUrl = (id, d) => `${(ctx.env.PUBLIC_URL || 'https://donna-hq-production.up.railway.app').replace(/\/+$/, '')}/api/public/donna/decide?a=${encodeURIComponent(id)}&d=${d}&s=${decideSig(id, d)}`;
  // In-chat buttons once Jarvis says he handles the taps (owner, Dec 13 2026: "do it all in the Jarvis bot"); signed links before that.
  let inlineButtons = false;
  const decideButtons = id => (inlineButtons
    ? { inline_keyboard: [[{ text: '✅ Approve', callback_data: `dn:y:${id}` }, { text: '❌ Reject', callback_data: `dn:n:${id}` }]] }
    : { inline_keyboard: [[{ text: '✅ Approve', url: decideUrl(id, 'y') }, { text: '❌ Reject (say why)', url: decideUrl(id, 'n') }]] });
  async function tgCall(method, payload) {
    const t = tg(); if (!t) return { ok: false, not_connected: true };
    try {
      const res = await ctx.integrations.fetch(`https://api.telegram.org/bot${t.token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: t.chat, ...payload }) });
      return { ok: res.ok };
    } catch (e) { return { ok: false, error: e.message }; }
  }
  ctx.officeTelegram = tgCall;
  async function mailReady() {
    const st = await ctx.officeSettings();
    return !!(st.sender && st.sender.address) && !!(await ctx.integrations.connected(OFFICE, 'resend'));
  }
  async function pushApprovals() {
    if (!tg()) return { skipped: 'Telegram not set' };
    const hm = L.localParts(ctx.now()).hm; if (hm >= '22:00' || hm < '07:00') return { held: 'night' };
    // Owner (Dec 13 2026): every video already made comes to him. Engine test videos become rate-only approvals (never posted),
    // and anything sent with the old tap buttons is sent again with the working ones. Runs once.
    const flags = ((await ctx.officeState()).flags || {});
    inlineButtons = !!flags.tg_inline;
    if (!flags.tg_backfill_v1) {
      for (const p of await store.find(OFFICE, 'posts', { status: 'test_ready' }, { limit: 50 })) {
        if (!p.media_id || p.approval_id) continue;
        const a = await store.insert(OFFICE, 'approvals', { kind: 'content_post', label: 'Engine test video', to: 'rating only', subject: L.str(p.hook, 200), body: 'Engine test: rate it. Approving never posts it; it tells Donna which video maker you like.', contact_id: null, business: null, meta: { post_id: p.id, media_id: p.media_id, test: true }, status: 'pending' });
        await store.update(OFFICE, 'posts', p.id, { approval_id: a.id });
      }
      for (const a of await store.find(OFFICE, 'approvals', { status: 'pending', kind: 'content_post' }, { limit: 300 })) if (a.tg_sent) await store.update(OFFICE, 'approvals', a.id, { tg_sent: null });
      await ctx.officeSetState({ flags: { ...flags, tg_backfill_v1: ctx.now() } });
    }
    const pending = (await store.find(OFFICE, 'approvals', { status: 'pending' }, { limit: 300 })).filter(a => !a.tg_sent);
    let videos = 0, emails = 0;
    for (const a of pending.filter(a => a.kind === 'content_post' && a.meta && a.meta.media_id).slice(0, 12)) {
      const flag = a.meta.qa === 'flagged' ? `\n⚠️ My check still found: ${(a.meta.qa_problems || []).join('; ')}` : '';
      const text = L.str(`Donna: ${a.meta.test ? 'engine test video, rate it (never posted)' : 'video waiting for your OK'}${flag}\n\n${a.subject || ''}\n\n${a.body || ''}`, 1000);
      let res = ctx.media ? await tgCall('sendVideo', { video: ctx.media.publicUrl(a.meta.media_id, 7 * 86400), caption: text, supports_streaming: true, reply_markup: decideButtons(a.id) }) : { ok: false };
      if (!res.ok) res = await tgCall('sendMessage', { text: `${text}\n\nWatch it in HQ > Content.`, reply_markup: decideButtons(a.id), disable_web_page_preview: true });
      if (!res.ok) break;
      await store.update(OFFICE, 'approvals', a.id, { tg_sent: ctx.now(), tg_buttons: inlineButtons ? 'inline' : 'link' }); videos++;
    }
    const mail = pending.filter(a => MAIL_KINDS.includes(a.kind));
    if (mail.length && await mailReady()) {
      const sentToday = (await store.find(OFFICE, 'approvals', {}, { limit: 1000 })).filter(a => a.kind !== 'content_post' && String(a.tg_sent || '').slice(0, 10) === today()).length;
      for (const a of mail.slice(0, Math.max(0, 10 - sentToday))) {
        const res = await tgCall('sendMessage', { text: L.str(`Donna: email waiting for your OK (tap below, or HQ > Approve)\nTo: ${a.to}${a.business ? ` (${a.business})` : ''}\nSubject: ${a.subject}\n\n${a.body}`, 3800), reply_markup: decideButtons(a.id), disable_web_page_preview: true });
        if (!res.ok) break;
        await store.update(OFFICE, 'approvals', a.id, { tg_sent: ctx.now(), tg_buttons: inlineButtons ? 'inline' : 'link' }); emails++;
      }
    }
    return { videos, emails };
  }

  const page = (title, body) => ({ __raw: true, body: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{font:17px/1.4 system-ui,sans-serif;background:#0f0f10;color:#f4f1ea;margin:0;padding:28px 18px;max-width:520px}h1{font-size:22px}button,.q{display:block;width:100%;margin:8px 0;padding:14px;border-radius:12px;border:1px solid #c9a24a;background:#1b1b1d;color:#f4f1ea;font-size:16px;text-align:left}textarea{width:100%;box-sizing:border-box;min-height:90px;border-radius:12px;padding:12px;font-size:16px;background:#1b1b1d;color:#f4f1ea;border:1px solid #444}.go{background:#c9a24a;color:#111;text-align:center;font-weight:600}</style>${body}`, headers: { 'content-type': 'text/html; charset=utf-8' } });
  const escH = x => String(x || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const QUICK = [['Voice', "I don't like the voice"], ['Looks fake', 'It looks fake / AI-ish'], ['Hair', 'Her hair looks wrong'], ['Hands / fingers', 'Hands or fingers look wrong'], ['Phone / objects', 'A phone or object looks wrong'], ['Weak hook', 'The hook is weak'], ['Too long', 'Too long'], ['Off-brand', 'Off-brand: not how Donna should come across']];
  async function decided(id, approve, feedback) {
    const a = await store.get(OFFICE, 'approvals', id); if (!a) return page('Not found', '<h1>That item is gone.</h1>');
    if (!['pending', 'failed'].includes(a.status)) return page('Already done', `<h1>Already ${escH(a.status.replace('_', ' '))}.</h1><p>${escH(a.subject)}</p>`);
    const r = await office().decide(id, { approve, feedback });
    if (!approve) return page('Rejected', `<h1>❌ Rejected.</h1>${feedback ? `<p>Donna will never repeat: “${escH(feedback)}”</p>` : ''}<p>You can close this.</p>`);
    const note = r.send && r.send.rated_only ? 'Rated. It counts for the video maker that made it; test videos are never posted.' : r.status === 'approved_waiting' ? 'It posts as soon as the social accounts are connected.' : r.status === 'sent' ? 'It’s out.' : `It couldn’t go out yet: ${escH(r.error || r.status)}`;
    return page('Approved', `<h1>✅ Approved.</h1><p>${note}</p><p>You can close this.</p>`);
  }
  // Jarvis calls this once his bot handles the taps: from then on buttons stay in the chat, and anything still waiting is re-sent once with them.
  r.post('/admin/office/telegram-buttons', async ({ body }) => {
    const s0 = await ctx.officeState(); const flags = s0.flags || {}; const on = body.inline !== false;
    if (on && !flags.tg_inline) for (const a of await store.find(OFFICE, 'approvals', { status: 'pending' }, { limit: 300 })) if (a.tg_sent && a.tg_buttons !== 'inline') await store.update(OFFICE, 'approvals', a.id, { tg_sent: null });
    await ctx.officeSetState({ flags: { ...flags, tg_inline: on ? (flags.tg_inline || ctx.now()) : null } });
    return { inline: on };
  }, 'admin');
  r.get('/public/donna/decide', async ({ query }) => {
    const id = String(query.a || ''), d = query.d === 'y' ? 'y' : 'n';
    if (!id || !L.eq(decideSig(id, d), String(query.s || ''))) throw new L.HttpError(403, 'link invalid');
    if (d === 'y') return decided(id, true, '');
    const a = await store.get(OFFICE, 'approvals', id); if (!a) return page('Not found', '<h1>That item is gone.</h1>');
    if (a.status !== 'pending') return page('Already done', `<h1>Already ${escH(a.status.replace('_', ' '))}.</h1>`);
    return page('Why reject?', `<h1>Why are you rejecting it?</h1><p>${escH(a.subject)}</p><form method="post"><input type="hidden" name="a" value="${escH(id)}"><input type="hidden" name="s" value="${escH(query.s)}">${QUICK.map(([l, v]) => `<button class="q" name="reason" value="${escH(v)}">${escH(l)}</button>`).join('')}<textarea name="other" placeholder="Or say it in your own words"></textarea><button class="go" name="reason" value="">Reject</button></form>`);
  }, 'public');
  r.post('/public/donna/decide', async ({ body }) => {
    const id = String(body.a || '');
    if (!id || !L.eq(decideSig(id, 'n'), String(body.s || ''))) throw new L.HttpError(403, 'link invalid');
    return decided(id, false, L.str([body.reason, body.other].filter(x => x && String(x).trim()).join('. '), 1000));
  }, 'public');

  // ---- prospects by name -------------------------------------------------------------------------------------------
  async function findProspect(name) {
    const q = String(name || '').toLowerCase().trim(); if (!q) return null;
    const all = await store.find(OFFICE, 'contacts', { tags: { has: 'prospect' } }, { limit: 10000 });
    return all.find(c => [c.company, c.name, c.email].some(v => v && v.toLowerCase() === q)) || all.find(c => [c.company, c.name].some(v => v && v.toLowerCase().includes(q))) || null;
  }

  // ---- chat that acts ------------------------------------------------------------------------------------------------
  const STAGES = ['New', 'Contacted', 'Demo booked', 'Offer sent', 'Won', 'Lost'];
  const PAUSE = { emails: ['writer'], prospecting: ['scout', 'qualifier', 'writer'], content: ['creator', 'renderer'] };
  const later = fn => setImmediate(() => Promise.resolve().then(fn).catch(e => console.error('chat action failed', e.message)));
  async function act(a, from) {
    const o = office(); const st = await ctx.officeSettings();
    switch (a.do) {
      case 'find_prospects': {
        const niche = L.str(a.niche, 60), city = L.str(a.city, 60) || st.targets.cities[0] || 'Ottawa';
        if (!niche) return 'which kind of business?';
        const s = await ctx.officeState(); await ctx.officeSetState({ flags: { ...(s.flags || {}), scout_once: { niche, city, count: Math.max(1, Math.min(25, L.num(a.count, 10))) } } });
        later(() => o.runAgent('scout', true));
        return `searching for ${a.count || 10} ${niche} in ${city}; they'll show in Prospects in a few minutes, then I check each website before writing`;
      }
      case 'run_agent': {
        if (!ctx.officeAgents.includes(a.agent)) return `no agent called ${a.agent}`;
        later(() => o.runAgent(a.agent, true));
        return `${a.agent} is running`;
      }
      case 'pause': case 'resume': {
        const what = PAUSE[a.what] ? a.what : 'all';
        const names = what === 'all' ? ctx.officeAgents.filter(x => !['briefing', 'health', 'backup'].includes(x)) : PAUSE[what];
        const patch = { agents: { ...st.agents, ...Object.fromEntries(names.map(n => [n, a.do === 'resume'])) } };
        const s = await ctx.officeState(); const flags = { ...(s.flags || {}) };
        if (a.do === 'pause' && ['emails', 'prospecting', 'all'].includes(what) && st.sending.mode === 'auto') { flags.paused_mode = 'auto'; patch.sending = { ...st.sending, mode: 'approve' }; }
        if (a.do === 'resume' && flags.paused_mode) { patch.sending = { ...st.sending, mode: flags.paused_mode }; flags.paused_mode = null; }
        await ctx.officeSaveSettings(patch); await ctx.officeSetState({ flags });
        await ctx.officeRemember('fact', `${from} ${a.do}d ${what} on ${today()}.`, { source: 'chat' });
        return `${what} ${a.do === 'pause' ? 'paused' : 'back on'}`;
      }
      case 'set_stage': {
        const c = await findProspect(a.prospect); if (!c) return `couldn't find "${a.prospect}" in Prospects`;
        if (!STAGES.includes(a.stage)) return `stage must be one of ${STAGES.join(', ')}`;
        await store.update(OFFICE, 'contacts', c.id, { stage: a.stage, last_activity: ctx.now() });
        if (a.stage !== c.stage) await ctx.event(OFFICE, 'contact.stage', { contact_id: c.id, from: c.stage, to: a.stage });
        return `${c.company || c.name} moved to ${a.stage}`;
      }
      case 'draft_offer': {
        const c = await findProspect(a.prospect); if (!c) return `couldn't find "${a.prospect}" in Prospects`;
        if (!c.email) return `${c.company || c.name} has no email yet; add it in Prospects first`;
        await store.update(OFFICE, 'contacts', c.id, { stage: 'Offer sent', offer_terms: L.str(a.terms, 600) || c.offer_terms || null, offer_drafted: null, last_activity: ctx.now() });
        later(() => o.runAgent('writer', true));
        return `drafting ${c.company || c.name}'s offer now; it'll be in Approve for your OK`;
      }
      case 'make_video': {
        if (!ctx.mod.studio) return 'the studio is off';
        later(() => ctx.mod.studio.writePosts(1, L.str(a.idea, 300) || null, a.engine || null));
        return `writing a video${a.idea ? ' about ' + L.str(a.idea, 80) : ''}; it renders next and comes to Approve before it posts`;
      }
      case 'remember': {
        if (!a.text) return 'nothing to remember';
        await ctx.officeRemember(a.rule ? 'rule' : 'preference', a.text, { source: from + '_chat', pinned: !!a.rule });
        return `saved${a.rule ? ' as a rule' : ''}`;
      }
      case 'set_budget': {
        const c = Math.round(L.num(a.dollars_per_day, 0) * 100); if (c <= 0 || c > 5000) return 'budget must be between $0.01 and $50 a day';
        await ctx.officeSaveSettings({ budget: { daily_cents: c } });
        return `AI budget is now $${(c / 100).toFixed(2)} a day`;
      }
      case 'add_target': {
        const t = { ...st.targets };
        if (a.niche) t.niches = [...new Set([...t.niches, L.str(a.niche, 60)])].slice(0, 20);
        if (a.city) t.cities = [...new Set([...t.cities, L.str(a.city, 60)])].slice(0, 20);
        await ctx.officeSaveSettings({ targets: t });
        return `targets: ${t.niches.join(', ') || 'none'} in ${t.cities.join(', ')}`;
      }
      case 'setup_calcom': {
        const res = await calcomSetup();
        return `Cal.com: event ${res.event}, webhook ${res.webhook}${res.booking_link ? ', booking link ' + res.booking_link : ''}`;
      }
      default: return null;
    }
  }
  const ACTIONS = `Actions you can take (only these, only when the message asks for it):
{"do":"find_prospects","niche":"dentists","city":"Kanata","count":10}
{"do":"run_agent","agent":"scout|qualifier|writer|onboarding|manager|billing|briefing|creator|renderer|analyst|health|backup|reflect"}
{"do":"pause","what":"emails|prospecting|content|all"}   {"do":"resume","what":"emails|prospecting|content|all"}
{"do":"set_stage","prospect":"company name","stage":"New|Contacted|Demo booked|Offer sent|Won|Lost"}
{"do":"draft_offer","prospect":"company name","terms":"e.g. first month free then $297/month"}
{"do":"make_video","idea":"what the video is about","engine":"heygen|hero_veo (optional)"}
{"do":"remember","text":"...","rule":true}
{"do":"set_budget","dollars_per_day":5}
{"do":"add_target","niche":"...","city":"..."}
{"do":"setup_calcom"}   (sets up the free consultation booking in Cal.com)`;
  ctx.officeChatAct = async (msg, from = 'owner') => {
    if (/cal\.?com/i.test(msg) && /set ?up|connect|hook/i.test(msg)) {
      try { const res = await calcomSetup(); return { reply: `Done. Cal.com event ${res.event}, webhook ${res.webhook}.${res.booking_link ? ' Booking link: ' + res.booking_link : ''}`, actions: [{ do: 'setup_calcom', result: 'ok' }] }; }
      catch (e) { return { reply: 'Cal.com setup failed: ' + e.message, actions: [] }; }
    }
    const hist = (await store.find(OFFICE, 'office_chat', {}, { order: 'seq', limit: 12 })).reverse().map(x => `${x.role === 'donna' ? 'Donna' : x.role === 'jarvis' ? 'Jarvis' : 'Owner'}: ${x.text}`).join('\n');
    const prospects = (await store.find(OFFICE, 'contacts', { tags: { has: 'prospect' } }, { order: 'last_activity', limit: 40 })).map(c => `${c.company || c.name} (${c.stage}${c.replied ? ', replied' : ''})`).join('; ');
    const res = await ctx.officeThink('chat', `You are Donna, the AI that runs the Donna.AI office for the owner (Moe). Jarvis, Moe's chief of staff, may also give you orders. Be brief and direct, short bullets. Use only the data and memory below; say so when you don't know. You cannot send emails or post anything without the owner's approval: drafts go to the Approve tab.
${ACTIONS}
Memory:
${await ctx.officeRecall(msg, 30)}
Office now: ${JSON.stringify(await office().overview())}
Recent prospects: ${prospects || 'none'}
Return ONLY JSON: {"reply":"what you say back","actions":[...]} (actions may be empty).`, `${hist}\n${from === 'jarvis' ? 'Jarvis' : 'Owner'}: ${msg}`, 900);
    if (!res.ok) return { reply: res.over_budget ? "I've hit today's AI budget. Raise it in Settings or I'll be back tomorrow." : res.not_connected ? 'My AI key is not connected yet, so I can only take notes ("remember: ...") for now.' : 'I could not think that through just now: ' + res.error, actions: [] };
    const out = ctx.officeJson(res.text);
    if (!out || typeof out !== 'object' || Array.isArray(out)) return { reply: res.text, actions: [] };
    const done = [];
    for (const a of (Array.isArray(out.actions) ? out.actions : []).slice(0, 5)) {
      if (!a || typeof a.do !== 'string') continue;
      let result; try { result = await act(a, from); } catch (e) { result = 'failed: ' + e.message; }
      if (result) done.push({ do: a.do, result });
    }
    const reply = [L.str(out.reply, 3000) || 'Done.', ...done.map(d => `→ ${d.result}`)].join('\n');
    return { reply, actions: done };
  };

  // ---- replies to her emails ------------------------------------------------------------------------------------------
  const addrOf = v => { const s = String((v && (v.email || v.address)) || v || ''); const m = s.match(/[^\s<>"']+@[^\s<>"']+\.[a-z]{2,}/i); return m ? m[0].toLowerCase() : null; };
  const stripHtml = h => String(h || '').replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, ' ').replace(/<br\s*\/?>|<\/p>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/[ \t]+/g, ' ').trim();
  function parseInbound(b) {
    const d = b && b.type === 'email.received' && b.data ? b.data : b || {};   // Resend inbound webhook, or a plain JSON {from, subject, text}
    const from = addrOf(d.from || d.From || d.sender || d.FromFull);
    const subject = L.str(d.subject || d.Subject, 300) || '';
    const text = String(d.StrippedTextReply || d['stripped-text'] || d.text || d.TextBody || d['body-plain'] || stripHtml(d.html || d.HtmlBody) || '').split(/\n\s*On .{5,120}wrote:|\n-{2,}\s*Original Message|\n>/i)[0].trim().slice(0, 6000);
    return { from, subject, text };
  }
  function quickIntent(t) {
    const s = t.toLowerCase();
    if (/unsubscribe|remove me|stop (emailing|contacting)|take me off/.test(s)) return 'unsubscribe';
    if (/out of (the )?office|auto.?reply|on vacation|away until/.test(s)) return 'out_of_office';
    if (/not interested|no thanks|no thank you/.test(s)) return 'not_interested';
    return 'other';
  }
  async function cancelPending(c, why, kinds) {
    for (const a of await store.find(OFFICE, 'approvals', { contact_id: c.id, status: 'pending' })) if (!kinds || kinds.includes(a.kind)) await store.update(OFFICE, 'approvals', a.id, { status: 'cancelled', error: why });
  }
  async function handleReply(mail) {
    const all = await store.find(OFFICE, 'contacts', { tags: { has: 'prospect' } }, { limit: 10000 });
    const dom = mail.from.split('@')[1];
    const free = /^(gmail|yahoo|hotmail|outlook|live|icloud|aol|proton|protonmail|me|msn|rogers|bell|sympatico|shaw|telus)\./.test(dom);
    const c = all.find(x => x.email && x.email.toLowerCase() === mail.from) || (!free && all.find(x => x.website_host && x.website_host === dom)) || null;
    const rec = await store.insert(OFFICE, 'inbound_emails', { from: mail.from, subject: mail.subject, text: mail.text, contact_id: c ? c.id : null, at: ctx.now() });
    const st = await ctx.officeSettings();
    const booking = st.booking && st.booking.link ? `${st.booking.label}: ${st.booking.link}` : null;
    let intent = quickIntent(mail.text), summary = L.str(mail.text, 200), draft = null;
    if (!['unsubscribe', 'out_of_office'].includes(intent)) {
      const res = await ctx.officeThink('replies', `You are Donna, writing for ${st.sender.company}. A prospect replied to our email. Classify it and, if they are interested or asked something, draft a short, warm, human reply (no fake facts, no pressure). Sell the result, not the technology: calls answered, jobs booked, money kept, hours back. Never mention AI, bots or automation unless they ask; if they ask, answer honestly. ${booking ? 'Offer the ' + booking + ' so they pick a time that suits them.' : 'Offer a short call and ask which times suit them.'} What we sell: ${st.offer.summary}\nMemory:\n${await ctx.officeRecall('reply ' + mail.text, 15)}`,
        `From: ${mail.from}${c ? ` (${c.company || c.name}, stage ${c.stage})` : ''}\nSubject: ${mail.subject}\n\n${mail.text}\n\nReturn ONLY JSON: {"intent":"interested|question|not_now|not_interested|unsubscribe|out_of_office|other","summary":"one line","reply":"the email body, or empty"}`, 900);
      const o = res.ok ? ctx.officeJson(res.text) : null;
      if (o && o.intent) { intent = String(o.intent); summary = L.str(o.summary, 300) || summary; draft = L.str(o.reply, 4000) || null; }
    }
    await store.update(OFFICE, 'inbound_emails', rec.id, { intent, summary });
    if (intent === 'out_of_office') return { intent, contact: c && c.id };
    if (!c) {
      if (intent === 'unsubscribe') await store.insert(OFFICE, 'suppressions', { email: mail.from, at: ctx.now() });
      else await notify(intent === 'interested' || intent === 'question' ? 'hot_reply' : 'email', `Email from ${mail.from}: ${mail.subject || '(no subject)'}`, summary, { ref: rec.id });
      return { intent, contact: null };
    }
    await store.insert(OFFICE, 'messages', { contact_id: c.id, channel: 'email', direction: 'in', body: `${mail.subject}\n\n${mail.text}`, by: mail.from, status: 'received', kind: 'reply' });
    const patch = { replied: ctx.now(), last_activity: ctx.now(), last_reply_intent: intent };
    if (intent === 'unsubscribe') {
      Object.assign(patch, { unsubscribed: ctx.now(), consent: { ...(c.consent || {}), opted_out: true, opted_out_at: ctx.now() } });
      await store.insert(OFFICE, 'suppressions', { email: mail.from, at: ctx.now() });
      await cancelPending(c, 'unsubscribed');
    } else {
      await cancelPending(c, 'they replied', ['followup_email', 'outreach_email']);
      if (intent === 'not_interested') { patch.stage = 'Lost'; await ctx.officeRemember('fact', `${c.company || c.name} said not interested on ${today()}: ${summary}`, { topic: 'prospect', source: 'reply' }); }
      if (intent === 'not_now') await ctx.officeRemember('fact', `${c.company || c.name} said not now on ${today()}: ${summary}`, { topic: 'prospect', source: 'reply' });
    }
    await store.update(OFFICE, 'contacts', c.id, patch);
    if (patch.stage && patch.stage !== c.stage) await ctx.event(OFFICE, 'contact.stage', { contact_id: c.id, from: c.stage, to: patch.stage });
    if (['interested', 'question', 'other', 'not_now'].includes(intent)) {
      let a = null;
      if (draft && ['interested', 'question'].includes(intent)) a = await ctx.officeQueue('reply_email', { to: c.email || mail.from, subject: /^re:/i.test(mail.subject) ? mail.subject : `Re: ${mail.subject || 'Donna'}`, body: draft, contact_id: c.id, meta: { inbound_id: rec.id } });
      await notify(['interested', 'question'].includes(intent) ? 'hot_reply' : 'email', `${c.company || c.name} replied (${intent.replace('_', ' ')})`, `${summary}${a ? '\nA draft answer is waiting in Approve.' : ''}`, { ref: c.id });
    }
    return { intent, contact: c.id };
  }
  ctx.officeHandleReply = handleReply;
  r.post('/hooks/inbound-email/:secret', async ({ params, body }) => {
    const want = ctx.env.INBOUND_EMAIL_SECRET;
    if (!want || !L.eq(want, String(params.secret || ''))) throw L.notFound();
    const mail = parseInbound(body);
    if (!mail.from) return { ok: true, ignored: 'no sender' };
    return { ok: true, ...(await handleReply(mail)) };
  }, 'hook');

  // ---- Cal.com bookings ------------------------------------------------------------------------------------------------
  r.post('/hooks/calcom', async ({ raw, req, body }) => {
    const secret = ctx.env.CALCOM_WEBHOOK_SECRET; if (!secret) throw L.notFound();
    const sig = String(req.headers['x-cal-signature-256'] || '');
    const want = crypto.createHmac('sha256', secret).update(raw || '').digest('hex');
    if (!L.eq(want, sig)) throw new L.HttpError(401, 'bad signature');
    const ev = body.triggerEvent, p = body.payload || {};
    const att = (p.attendees || [])[0] || {};
    const email = addrOf(att.email); if (!email) return { ok: true, ignored: 'no attendee' };
    let c = (await store.find(OFFICE, 'contacts', { tags: { has: 'prospect' } }, { limit: 10000 })).find(x => x.email && x.email.toLowerCase() === email);
    if (!c && ev !== 'BOOKING_CANCELLED') c = await store.insert(OFFICE, 'contacts', { company: L.str(p.responses && p.responses.company && p.responses.company.value, 120) || null, name: L.str(att.name, 120), email, source: 'calcom', stage: 'New', tags: ['prospect'], consent: { sms: 'none', email: 'inquiry', source: 'calcom', at: ctx.now() }, memory: [], last_activity: ctx.now() });
    if (!c) return { ok: true };
    const when = p.startTime ? L.fmtWhen ? L.fmtWhen(p.startTime) : p.startTime : 'soon';
    await store.insert(OFFICE, 'office_bookings', { contact_id: c.id, event: ev, start: p.startTime || null, end: p.endTime || null, uid: p.uid || null, title: L.str(p.title, 200) });
    if (ev === 'BOOKING_CANCELLED') {
      if (c.stage === 'Demo booked') await store.update(OFFICE, 'contacts', c.id, { stage: 'Contacted', last_activity: ctx.now() });
      await notify('booking', `${c.company || c.name || email} cancelled the consultation`, `Was ${when}.`, { ref: c.id });
      return { ok: true };
    }
    await store.update(OFFICE, 'contacts', c.id, { stage: 'Demo booked', replied: c.replied || ctx.now(), booked_at: p.startTime || ctx.now(), last_activity: ctx.now() });
    if (c.stage !== 'Demo booked') await ctx.event(OFFICE, 'contact.stage', { contact_id: c.id, from: c.stage, to: 'Demo booked' });
    await cancelPending(c, 'they booked', ['followup_email', 'outreach_email']);
    await notify('booking', `${ev === 'BOOKING_RESCHEDULED' ? 'Rescheduled' : 'Booked'}: ${c.company || c.name || email}, ${when}`, L.str(p.title, 200) || '', { ref: c.id });
    return { ok: true };
  }, 'hook');

  // ---- health ------------------------------------------------------------------------------------------------------
  async function health() {
    const now = Date.parse(ctx.now()), dayAgo = new Date(now - 864e5).toISOString();
    const issues = [], info = [];
    const posts = await store.find(OFFICE, 'posts', { status: { in: ['rendering', 'failed'] } }, { limit: 500 });
    for (const p of posts.filter(x => x.status === 'rendering' && x.submitted_at && now - Date.parse(x.submitted_at) > 3 * 3600e3)) {
      const tries = (p.tries || 0) + 1;
      await store.update(OFFICE, 'posts', p.id, tries < 4 ? { status: 'queued_render', tries, error: 'stuck for 3h+, retried' } : { status: 'failed', tries, error: 'stuck for 3h+ several times' });
      info.push(`retried a stuck video ("${L.str(p.hook, 50)}")`);
    }
    const failedPosts = posts.filter(x => x.status === 'failed' && x.updated_at > dayAgo);
    if (failedPosts.length) issues.push({ key: 'videos_failed', text: `${failedPosts.length} video(s) failed today: ${L.str(failedPosts[0].error, 160)}` });
    const failedMail = (await store.find(OFFICE, 'approvals', { status: 'failed' }, { limit: 200 })).filter(a => a.updated_at > dayAgo);
    if (failedMail.length) issues.push({ key: 'sends_failed', text: `${failedMail.length} approved item(s) didn't go out: ${L.str(failedMail[0].error, 160)}` });
    const errs = (await store.find(OFFICE, 'office_runs', { status: 'error' }, { limit: 200 })).filter(x => x.created_at > dayAgo);
    const byAgent = {}; for (const e of errs) byAgent[e.agent] = (byAgent[e.agent] || 0) + 1;
    for (const [a, n] of Object.entries(byAgent)) if (n >= 2) issues.push({ key: 'agent_' + a, text: `${a} crashed ${n} times today` });
    const old = (await store.find(OFFICE, 'approvals', { status: 'pending' }, { limit: 500 })).filter(a => now - Date.parse(a.created_at) > 48 * 3600e3);
    if (old.length) info.push(`${old.length} item(s) waiting for your OK for 2+ days`);
    const [bk] = await store.find(OFFICE, 'backups', {}, { limit: 1 });
    if (!bk || now - Date.parse(bk.created_at) > 2 * 864e5) issues.push({ key: 'backup', text: 'no backup in the last 2 days' });
    if (store.kind !== 'supabase') info.push('data is in temporary storage until the database is connected');
    if (!(await ctx.integrations.connected(OFFICE, 'anthropic'))) info.push('AI key not connected');
    const rec = await store.insert(OFFICE, 'health_checks', { at: ctx.now(), ok: !issues.length, issues, info });
    for (const i of issues) await notify('alert', 'Problem: ' + i.text, 'Found by the hourly health check.', { key: `health:${i.key}:${today()}` });
    return { ok: !issues.length, issues: issues.length, info: info.length, id: rec.id };
  }
  ctx.officeHealthLines = async () => {
    const [h] = await store.find(OFFICE, 'health_checks', {}, { limit: 1 });
    const [bk] = await store.find(OFFICE, 'backups', {}, { limit: 1 });
    if (!h) return [];
    return [h.ok ? 'Health: all good.' : `Health: ${h.issues.length} problem(s): ${h.issues.map(i => i.text).join('; ')}`, ...(h.info || []).map(x => 'Note: ' + x), bk ? `Backup: ${bk.day} (${Math.round(bk.bytes / 1024)} KB).` : 'Backup: none yet.'];
  };

  // ---- backup ------------------------------------------------------------------------------------------------------
  const BACKUP = { [OFFICE]: ['settings', 'contacts', 'approvals', 'decisions', 'brain', 'office_settings', 'office_state', 'office_inbox', 'office_chat', 'briefs', 'messages', 'suppressions', 'posts', 'post_metrics', 'content_insights', 'studio_settings', 'inbound_emails', 'office_bookings', 'ig_engaged', 'ig_dm_handled', 'glitch_log'], [S.SYSTEM]: ['businesses', 'invoices', 'plans'] };
  async function backup() {
    const data = {}, counts = {};
    for (const [t, cols] of Object.entries(BACKUP)) for (const c of cols) { const rows = await store.find(t, c, {}, { limit: 50000 }); data[`${t}/${c}`] = rows; counts[`${t}/${c}`] = rows.length; }
    const buf = zlib.gzipSync(Buffer.from(JSON.stringify({ at: ctx.now(), store: store.kind, data })));
    const media_id = await ctx.media.put(buf, 'application/gzip', 'backup ' + today());
    await store.insert(OFFICE, 'backups', { day: today(), media_id, bytes: buf.length, counts });
    const all = await store.find(OFFICE, 'backups', {}, { limit: 200 });
    for (const old of all.slice(14)) await store.remove(OFFICE, 'backups', old.id);
    return { bytes: buf.length, rows: Object.values(counts).reduce((s, n) => s + n, 0) };
  }
  r.get('/admin/office/backups', async () => store.find(OFFICE, 'backups', {}, { limit: 14 }), 'admin');
  r.get('/admin/office/backups/:id', async ({ params }) => {
    const b = await store.get(OFFICE, 'backups', params.id); if (!b) throw L.notFound();
    const m = await ctx.media.get(b.media_id);
    return { __raw: true, headers: { 'content-type': 'application/gzip', 'content-disposition': `attachment; filename="donna-backup-${b.day}.json.gz"` }, body: m.buf };
  }, 'admin');

  // ---- weekly reflection + proposals -------------------------------------------------------------------------------
  const SETTABLE = {
    'targets.per_day': v => Math.max(1, Math.min(50, L.num(v, 10))), 'targets.min_score': v => Math.max(0, Math.min(100, L.num(v, 60))),
    'targets.add_niche': v => L.str(v, 60), 'targets.add_city': v => L.str(v, 60), 'sending.daily_limit': v => Math.max(1, Math.min(100, L.num(v, 25))),
    'content.add_pillar': v => L.str(v, 120), 'content.tone': v => L.str(v, 200), 'content.seconds': v => Math.max(6, Math.min(30, L.num(v, 15))),
  };
  async function reflect() {
    const weekAgo = new Date(Date.parse(ctx.now()) - 7 * 864e5).toISOString();
    const since = rows => rows.filter(x => (x.created_at || '') > weekAgo);
    const decisions = since(await store.find(OFFICE, 'decisions', {}, { limit: 500 }));
    const contacts = await store.find(OFFICE, 'contacts', { tags: { has: 'prospect' } }, { limit: 10000 });
    const replies = since(await store.find(OFFICE, 'inbound_emails', {}, { limit: 500 }));
    const [insight] = await store.find(OFFICE, 'content_insights', {}, { limit: 1 });
    const runs = since(await store.find(OFFICE, 'office_runs', {}, { limit: 3000 }));
    const facts = {
      prospects: { found: since(contacts).length, contacted: contacts.filter(c => c.stage !== 'New').length, replied: contacts.filter(c => c.replied && c.replied > weekAgo).length, booked: contacts.filter(c => c.stage === 'Demo booked').length, won: contacts.filter(c => c.stage === 'Won').length },
      reply_intents: replies.reduce((m, x) => ({ ...m, [x.intent || 'other']: (m[x.intent || 'other'] || 0) + 1 }), {}),
      approvals: { approved: decisions.filter(d => d.approved && !d.edited).length, edited: decisions.filter(d => d.edited).length, rejected: decisions.filter(d => !d.approved).length, feedback: decisions.map(d => d.feedback).filter(Boolean).slice(0, 10) },
      ai_spend_cents: runs.filter(x => !['premium_video', 'scene_image'].includes(x.agent)).reduce((s, x) => s + (x.cost_cents || 0), 0),
      video_spend_cents: runs.filter(x => ['premium_video', 'scene_image'].includes(x.agent)).reduce((s, x) => s + (x.cost_cents || 0), 0),
      agent_errors: runs.filter(x => x.status === 'error').length,
      content: insight ? { lessons: insight.lessons, engine_mix: insight.engine_mix, measured: insight.measured } : null,
    };
    const st = await ctx.officeSettings();
    const res = await ctx.officeThink('reflect', `You are Donna reviewing your own week running the Donna.AI office. Be honest and concrete; use only the numbers given. Propose at most 3 changes that would most improve results next week. Each change must be either a rule for yourself or one of these settings: ${Object.keys(SETTABLE).join(', ')}. Never propose spending more, sending without approval, or anything illegal (CASL: consent, address, unsubscribe).\nCurrent targets: ${JSON.stringify(st.targets)}\nMemory:\n${await ctx.officeRecall('weekly results lessons', 20)}`,
      `This week: ${JSON.stringify(facts)}\nReturn ONLY JSON: {"summary":"3-5 lines on the week","proposals":[{"title":"short","why":"one line, citing the numbers","change":{"type":"rule","text":"..."} or {"type":"setting","path":"targets.per_day","value":15}}]}`, 1200);
    if (!res.ok) return { skipped: res.over_budget ? 'daily AI budget reached' : res.not_connected ? 'AI not connected' : res.error };
    const o = ctx.officeJson(res.text) || {};
    if (o.summary) await ctx.officeRemember('summary', `Week to ${today()}: ${L.str(o.summary, 900)}`, { topic: 'weekly', source: 'reflect' });
    let n = 0;
    for (const p of (Array.isArray(o.proposals) ? o.proposals : []).slice(0, 3)) {
      const ch = p && p.change; if (!ch) continue;
      if (ch.type === 'rule' && ch.text) ch.text = L.str(ch.text, 500);
      else if (!(ch.type === 'setting' && SETTABLE[ch.path])) continue;
      await notify('proposal', 'Idea: ' + L.str(p.title, 120), `${L.str(p.why, 300)}\n${ch.type === 'rule' ? 'New rule: ' + ch.text : `Change ${ch.path} to ${ch.value}`}`, { change: ch, key: `proposal:${today()}:${n}` });
      n++;
    }
    return { summary: !!o.summary, proposals: n };
  }
  r.post('/admin/office/inbox/:id/apply', async ({ params }) => {
    const x = await store.get(OFFICE, 'office_inbox', params.id); if (!x || x.kind !== 'proposal' || !x.change) throw L.notFound('no proposal with that id');
    if (x.status !== 'open') throw L.bad('already handled');
    const ch = x.change;
    if (ch.type === 'rule') await ctx.officeRemember('rule', ch.text, { source: 'proposal', pinned: true });
    else {
      const fn = SETTABLE[ch.path]; if (!fn) throw L.bad('that setting cannot be changed this way');
      const v = fn(ch.value); if (v === null || v === '' || v === undefined) throw L.bad('bad value');
      const [grp, key] = ch.path.split('.');
      if (grp === 'content') {
        const ss = await ctx.mod.studio.settings(); const c = { ...ss.content };
        if (key === 'add_pillar') c.pillars = [...new Set([...(c.pillars || []), v])].slice(0, 12); else c[key] = v;
        await ctx.mod.studio.saveSettings({ content: c });
      } else {
        const st = await ctx.officeSettings(); const g = { ...st[grp] };
        if (key === 'add_niche') g.niches = [...new Set([...g.niches, v])].slice(0, 20);
        else if (key === 'add_city') g.cities = [...new Set([...g.cities, v])].slice(0, 20);
        else g[key] = v;
        await ctx.officeSaveSettings({ [grp]: g });
      }
      await ctx.officeRemember('fact', `Owner approved: ${x.title.replace(/^Idea: /, '')} (${ch.path} -> ${v}) on ${today()}.`, { source: 'proposal' });
    }
    return store.update(OFFICE, 'office_inbox', x.id, { status: 'done', applied: ctx.now() });
  }, 'admin');

  // ---- daily report (Jarvis reads it, acts, and forwards it to the owner) ----------------------------------------------
  async function report() {
    const o = await office().overview();
    const inbox = await store.find(OFFICE, 'office_inbox', { status: 'open' }, { limit: 50 });
    const yday = new Date(Date.parse(ctx.now()) - 864e5).toISOString();
    const posts = await store.find(OFFICE, 'posts', {}, { limit: 500 });
    const published = posts.filter(p => p.status === 'published' && (p.published_at || '') > yday).length;
    const [weekly] = (await store.find(OFFICE, 'brain', { kind: 'summary', archived: false }, { limit: 5 }));
    const studio = ctx.mod.studio ? await ctx.mod.studio.settings() : null;
    const lines = [
      `Waiting for your OK: ${o.approvals_waiting}.`,
      `Prospects: ${o.prospects.total} (${o.prospects.new} new, ${o.prospects.contacted} contacted, ${o.prospects.replied} replied, ${o.prospects.won} won).`,
      `Clients: ${o.clients}. Videos posted in the last day: ${published}; ${posts.filter(p => p.status === 'waiting_approval').length} waiting for your OK.`,
      `AI today: $${(o.spent_today_cents / 100).toFixed(2)} of $${(o.budget_cents / 100).toFixed(2)}.${studio ? ` Content this month: budget $${(studio.content.monthly_cents / 100).toFixed(0)}.` : ''}`,
      ...(await ctx.officeHealthLines()),
      ...(await (async () => { const g = await ctx.officeEmailStats(); return g.claude.sent + g.free.sent ? [`Cold emails: Claude ${g.claude.sent} sent (${(g.claude.reply_rate * 100).toFixed(1)}% replies), free AI ${g.free.sent} sent (${(g.free.reply_rate * 100).toFixed(1)}% replies).`] : []; })()),
      ...(ctx.mod.studio && ctx.mod.studio.engineLines ? await ctx.mod.studio.engineLines().catch(() => []) : []),
      ...(inbox.length ? ['', 'Open items:', ...inbox.slice(0, 8).map(x => `• ${x.title}`)] : []),
      ...(weekly ? ['', weekly.text] : []),
    ];
    return { day: today(), text: lines.join('\n'), overview: o, open_items: inbox.length };
  }
  r.get('/admin/office/report', async () => report(), 'admin');
  // Jarvis calls this once a day; `first` is true only for the first claim of the day, so the owner gets one report.
  r.post('/admin/office/report/claim', async () => {
    const s = await ctx.officeState(); const first = (s.flags || {}).report_claimed !== today();
    if (first) await ctx.officeSetState({ flags: { ...(s.flags || {}), report_claimed: today() } });
    return { first, ...(await report()) };
  }, 'admin');
  // Launch: the owner's on/off switch for the whole office (HQ > Today).
  r.post('/admin/office/launch', async ({ body }) => {
    const on = body.on !== false; const s = await ctx.officeState();
    await ctx.officeSetState({ flags: { ...(s.flags || {}), launched: on, launched_at: on ? ctx.now() : (s.flags || {}).launched_at || null } });
    await ctx.officeRemember('fact', `Owner ${on ? 'launched' : 'stopped'} the office on ${today()}.`, { source: 'launch' });
    if (on) await telegram('Donna here: the office is live. I\'ll ping you when something needs you.');
    return { launched: on };
  }, 'admin');

  // Cal.com in one click: with CALCOM_API_KEY she creates the consultation event + the webhook, and saves the booking link.
  async function calcomSetup() {
    const c = await ctx.integrations.connected(OFFICE, 'calcom'); if (!c || !c.api_key) throw L.bad('Cal.com API key missing (Jarvis: /setkey CALCOM_API_KEY ...)');
    if (!ctx.env.CALCOM_WEBHOOK_SECRET) throw L.bad('CALCOM_WEBHOOK_SECRET missing (Jarvis makes it on /railway)');
    const H = v => ({ authorization: 'Bearer ' + c.api_key, 'content-type': 'application/json', ...(v ? { 'cal-api-version': v } : {}) });
    const call = async (method, p, body, v) => { const res = await ctx.integrations.fetch('https://api.cal.com/v2' + p, { method, headers: H(v), body: body ? JSON.stringify(body) : undefined }); const t = await res.text(); let b; try { b = JSON.parse(t); } catch { b = {}; } return { ok: res.ok, status: res.status, b }; };
    const me = await call('GET', '/me'); const username = me.b && me.b.data && me.b.data.username;
    if (!me.ok || !username) throw L.bad(`Cal.com refused the key (${me.status})`);
    const st = await ctx.officeSettings(); const slug = 'free-ai-consultation';
    const ev = await call('POST', '/event-types', { title: 'Free Revenue Leak Audit', slug, lengthInMinutes: 20, description: `A free 20-minute call: we show you where your business is losing calls, leads and money, and how to stop it.` }, '2024-06-14');
    const evNote = ev.ok ? 'created' : /exist|unique|taken/i.test(JSON.stringify(ev.b)) ? 'already there' : `not created (${ev.status})`;
    const url = `${(ctx.env.PUBLIC_URL || '').replace(/\/+$/, '')}/api/hooks/calcom`;
    const list = await call('GET', '/webhooks');
    const have = ((list.b && list.b.data) || []).find(w => w.subscriberUrl === url);
    const wh = have ? { ok: true } : await call('POST', '/webhooks', { active: true, subscriberUrl: url, triggers: ['BOOKING_CREATED', 'BOOKING_RESCHEDULED', 'BOOKING_CANCELLED'], secret: ctx.env.CALCOM_WEBHOOK_SECRET });
    if (!wh.ok) throw L.bad(`Cal.com would not add the webhook (${wh.status})`);
    const link = `https://cal.com/${username}/${slug}`;
    if (ev.ok || evNote === 'already there') await ctx.officeSaveSettings({ booking: { ...st.booking, link } });
    return { event: evNote, webhook: have ? 'already there' : 'added', booking_link: ev.ok || evNote === 'already there' ? link : null };
  }
  r.post('/admin/office/calcom/setup', async () => calcomSetup(), 'admin');
  r.post('/admin/notify/test', async () => telegram('Donna here: messages to you are working.'), 'admin');

  // ---- agents + tick -------------------------------------------------------------------------------------------------
  // ---- strategist: Donna keeps herself expert (owner, Dec 8: "Donna should be automatically doing them and an expert in every field") ----
  // Once a week she researches one field on the live web (rotating), writes what she learned into her memory as lessons the writer, the
  // video writer and the reply drafter follow, and turns anything that would change how the office works into a proposal for the owner.
  const FIELDS = [
    'short-form video hooks, retention and posting for business accounts on Instagram Reels, TikTok and YouTube Shorts',
    'cold email to small local businesses: subject lines, length, personalization, follow-up timing, deliverability, Canadian CASL rules',
    'selling outcomes (more booked jobs, no missed calls, money kept) to small business owners: objections (trust, cost, "we already have a receptionist"), what convinces them, how to run a 20-minute discovery call',
    'landing page conversion for local service and B2B offers: copy, calls to action, speed, trust signals without fake reviews',
    'consumer and buyer psychology that is ethical: loss aversion, specificity, social proof done honestly, real deadlines, reciprocity',
    'premium brand aesthetics and personal-brand content for a sophisticated female founder persona',
  ];
  async function strategist() {
    const s0 = await ctx.officeState(); const i = ((s0.flags || {}).strategist_i || 0) % FIELDS.length;
    const field = FIELDS[i];
    const res = await ctx.officeThink('strategist', `You are Donna's research desk. Donna sells outcomes to small local businesses in Ottawa: every call answered, every lead followed up, money that was leaking kept. Buyers care about results, not the technology behind them, so lessons must be about selling the result. Donna is its face on social media. Research the field below on the live web (recent, credible sources). Keep only findings that would change what Donna does this week. Never invent numbers; cite the source name for any number. Nothing illegal or deceptive (no fake reviews, fake urgency, spam).\nWhat she already knows:\n${await ctx.officeRecall(field, 15)}`,
      `Field: ${field}\nReturn ONLY JSON: {"lessons":["one concrete instruction per line, max 25 words, with source name if it uses a number"],"proposals":[{"title":"short","why":"one line","change":{"type":"rule","text":"..."}}]}  (3-6 lessons, at most 2 proposals)`, 1500, { web: { search: 4 } });
    await ctx.officeSetState({ flags: { ...(s0.flags || {}), strategist_i: i + 1 } });
    if (!res.ok) return { skipped: res.over_budget ? 'daily AI budget reached' : res.not_connected ? 'AI not connected' : res.error };
    const o = ctx.officeJson(res.text) || {};
    let n = 0, p = 0;
    for (const l of (Array.isArray(o.lessons) ? o.lessons : []).slice(0, 6)) { if (l) { await ctx.officeRemember('lesson', L.str(l, 300), { topic: field.split(':')[0].slice(0, 60), source: 'strategist' }); n++; } }
    for (const pr of (Array.isArray(o.proposals) ? o.proposals : []).slice(0, 2)) {
      if (!pr || !pr.change || pr.change.type !== 'rule' || !pr.change.text) continue;
      await notify('proposal', 'Idea: ' + L.str(pr.title, 120), `${L.str(pr.why, 300)}\nNew rule: ${L.str(pr.change.text, 400)}`, { change: { type: 'rule', text: L.str(pr.change.text, 500) }, key: `strat:${today()}:${p}` }); p++;
    }
    return { field: field.split(':')[0], lessons: n, proposals: p };
  }
  Object.assign(office().RUN, { health, backup, reflect, strategist });
  async function tickAll() { const a = await pushPending(); const b = await pushApprovals().catch(e => ({ error: e.message })); return { ...a, approvals: b }; }
  return { tick: tickAll, pushApprovals, notify, health, backup, reflect, report, handleReply, act };
};
