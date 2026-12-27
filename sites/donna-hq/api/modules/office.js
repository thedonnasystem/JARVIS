'use strict';
// The Donna office: the part of Donna.AI that runs itself. It works on Donna's own business (tenant "donna")
// and on her clients, and everything it does shows up in Donna HQ.
//
//   Agents (run on a schedule by tick(), each can also be run on demand):
//     scout       finds local businesses that fit the targets (web search)
//     qualifier   opens each prospect's own website, confirms a published business email, scores fit
//     writer      drafts the first email for qualified prospects, and follow-ups 3 and 8 days later
//     onboarding  when a prospect is marked Won: creates their Donna App, plan, app access, checklist, welcome email
//     manager     weekly client reports, health alerts, upsell suggestions
//     billing     payment reminders for overdue invoices
//     briefing    the owner's morning brief
//   Brain: every rule, fact, preference, decision and lesson is kept (archived, never deleted) and fed to the agents.
//   Approvals: every outside email waits for the owner. Trust is earned per kind of email: after a long clean streak
//   the office proposes automatic sending for that kind, and only the owner can switch it on.
module.exports = (r, ctx) => {
  const { store, L, S } = ctx;
  const OFFICE = 'donna';
  const AGENTS = ['scout', 'qualifier', 'writer', 'onboarding', 'manager', 'billing', 'briefing', 'creator', 'renderer', 'analyst', 'health', 'backup', 'reflect', 'strategist'];
  const KINDS = { outreach_email: 'First email to a prospect', followup_email: 'Follow-up to a prospect', offer_email: 'Offer to a prospect', client_welcome: 'Welcome + app access for a new client', client_report: 'Weekly report to a client', payment_reminder: 'Payment reminder to a client', reply_email: 'Reply to a prospect who wrote back', content_post: 'Social post (Donna video + caption)' };
  const AUTO_STREAK = 20, AUTO_RATE = 0.9;
  let seqN = 0; const seq = () => String(Date.now() * 1000 + (seqN++ % 1000)).padStart(17, '0');

  const DEFAULTS = {
    targets: { niches: [], cities: ['Ottawa'], per_day: 10, min_score: 60 },
    sending: { mode: 'approve', auto_kinds: [], daily_limit: 25, reply_to: 'thedonnasystem@gmail.com' },
    budget: { daily_cents: 500 },
    agents: Object.fromEntries(AGENTS.map(a => [a, true])),
    sender: { name: 'Donna', company: 'Donna.AI', address: '' },
    offer: { summary: 'Every call answered 24/7, appointments booked and every lead followed up, so no job slips away. First month free, no setup fee, 6-month minimum.' },
    // Adjustable without code: extra standing instructions per job (scout, qualifier, writer, creator, analyst, chat, replies, reflect), the AI model, the booking link.
    prompts: {},
    ai: { model: '' },
    booking: { link: '', label: 'free 20-minute Revenue Leak Audit' },
  };

  // ---- settings / state -------------------------------------------------------------------------------
  async function settings() {
    const [s] = await store.find(OFFICE, 'office_settings', {});
    const out = JSON.parse(JSON.stringify(DEFAULTS));
    if (s) for (const k of Object.keys(DEFAULTS)) out[k] = { ...out[k], ...(s[k] || {}) };
    const biz = await ctx.settings(OFFICE);
    if (!out.sender.address && biz && biz.address) out.sender.address = biz.address;
    return { ...out, id: s && s.id };
  }
  async function saveSettings(patch) {
    const [s] = await store.find(OFFICE, 'office_settings', {});
    return s ? store.update(OFFICE, 'office_settings', s.id, patch) : store.insert(OFFICE, 'office_settings', patch);
  }
  async function state() { const [s] = await store.find(OFFICE, 'office_state', {}); return s || (await store.insert(OFFICE, 'office_state', { last_run: {}, flags: {} })); }
  async function setState(patch) { const s = await state(); return store.update(OFFICE, 'office_state', s.id, patch); }
  const today = () => ctx.now().slice(0, 10);
  // AI thinking spend only; realistic-video spend has its own daily cap in the studio settings
  async function spentToday() { return (await store.find(OFFICE, 'office_runs', { day: today() }, { limit: 5000 })).filter(x => x.agent !== 'premium_video').reduce((s, x) => s + (x.cost_cents || 0), 0); }

  // ---- brain --------------------------------------------------------------------------------------------
  async function remember(kind, text, extra = {}) {
    if (!text) return null;
    const t = L.str(text, 1000);
    const [dup] = await store.find(OFFICE, 'brain', { text: t, archived: false });
    if (dup) return dup;
    return store.insert(OFFICE, 'brain', { kind, text: t, topic: L.str(extra.topic, 60) || null, source: extra.source || 'owner', pinned: !!extra.pinned, archived: false });
  }
  ctx.officeRemember = remember;
  // What the agents read: pinned rules first, then the most recent lessons and facts that share words with the job.
  async function recall(topicText = '', limit = 25) {
    return require('../recall').rank(await store.find(OFFICE, 'brain', { archived: false }, { limit: 5000 }), topicText, limit);
  }
  const brainText = rows => rows.map(b => `- [${b.kind}] ${b.text}`).join('\n') || '- (nothing yet)';

  // ---- AI with budget + run log ---------------------------------------------------------------------------
  // Which jobs run on free open models first (falls back to Claude if they fail). Web research and anything for clients stays on Claude;
  // cold emails are routed by results (emailRoute). Owner switch: settings.ai.free = false puts everything back on Claude.
  const FREE_JOBS = ['chat', 'replies', 'reflect', 'analyst', 'creator'];
  async function think(agent, system, user, maxTokens, opts = {}) {
    const st = await settings();
    const route = (st.ai || {}).free === false ? 'paid' : opts.route || (FREE_JOBS.includes(agent) && !opts.web ? 'free' : 'paid');
    if (route === 'free' && ctx.integrations.freeConnected()) {
      const extra0 = L.str((st.prompts || {})[agent], 2000);
      const f = await ctx.integrations.freeAi(extra0 ? `${system}\nOwner's standing instructions for this job (follow them):\n${extra0}` : system, user, maxTokens);
      if (f.ok) { await store.insert(OFFICE, 'office_runs', { agent, day: today(), cost_cents: 0, provider: f.provider, model: f.model, status: 'ok' }); return f; }
    }
    const spent = await spentToday();
    if (st.budget.daily_cents && spent >= st.budget.daily_cents) {
      if (ctx.notify) await ctx.notify('alert', 'Daily AI budget reached', `Donna used $${(spent / 100).toFixed(2)} of $${(st.budget.daily_cents / 100).toFixed(2)} today and paused her thinking until tomorrow. Raise it in Donna > Settings if you want more today.`, { key: 'budget:' + today() });
      return { ok: false, over_budget: true };
    }
    const extra = L.str((st.prompts || {})[agent], 2000);
    if (extra) system += `\nOwner's standing instructions for this job (follow them):\n${extra}`;
    if (st.ai && st.ai.model && !opts.model) opts = { ...opts, model: st.ai.model };
    const res = await ctx.integrations.ai(OFFICE, system, user, maxTokens, opts);
    if (res.ok) res.provider = 'claude';
    if (res.ok) await store.insert(OFFICE, 'office_runs', { agent, day: today(), cost_cents: res.cost_cents || 0, provider: 'claude', searches: res.searches || 0, tokens: ((res.usage || {}).input_tokens || 0) + ((res.usage || {}).output_tokens || 0), status: 'ok' });
    return res;
  }
  function json(text) {
    if (!text) return null;
    const m = String(text).match(/```(?:json)?\s*([\s\S]*?)```/) || [null, text];
    const s = m[1]; const i = Math.min(...['[', '{'].map(c => (s.indexOf(c) < 0 ? Infinity : s.indexOf(c))));
    if (!isFinite(i)) return null;
    for (let j = s.length; j > i; j--) { try { return JSON.parse(s.slice(i, j)); } catch { /* shrink */ } }
    return null;
  }
  async function logRun(agent, summary, extra = {}) { return store.insert(OFFICE, 'office_runs', { agent, day: today(), cost_cents: 0, status: extra.status || 'note', summary: L.str(summary, 500), ...extra }); }

  // ---- approvals ------------------------------------------------------------------------------------------
  async function queue(kind, { to, subject, body, contact_id = null, business = null, meta = {} }) {
    const st = await settings();
    const auto = st.sending.mode === 'auto' && (st.sending.auto_kinds || []).includes(kind)
      && !(kind === 'content_post' && meta.qa === 'flagged');   // a video that failed the visual check still waits for the owner
    const a = await store.insert(OFFICE, 'approvals', { kind, label: KINDS[kind] || kind, to, subject: L.str(subject, 200), body: L.str(body, 8000), contact_id, business, meta, status: 'pending' });
    if (auto) {
      const sentToday = (await store.find(OFFICE, 'approvals', { status: { in: ['sent', 'auto_sent'] }, sent_day: today() }, { limit: 5000 })).length;
      if (sentToday < (st.sending.daily_limit || 25)) { const res = await send(a, true); if (res.ok) return store.get(OFFICE, 'approvals', a.id); }
    }
    await ctx.event(OFFICE, 'office.approval_waiting', { approval_id: a.id, kind });
    return a;
  }
  async function rejections(kinds, n = 40) {
    const ds = (await store.find(OFFICE, 'decisions', { approved: false }, { limit: 500 })).filter(d => d.feedback && kinds.includes(d.kind)).slice(0, n);
    if (!ds.length) return '';
    return `\nThe owner REJECTED these before. Never repeat any of these mistakes (check every draft against this list):\n${ds.map(d => `- ${d.subject ? `"${L.str(d.subject, 100)}": ` : ''}${d.feedback}`).join('\n')}`;
  }
  ctx.officeRejections = (kinds, n) => rejections(kinds, n);
  ctx.officeQueue = queue;
  ctx.officeThink = (...a) => think(...a);
  ctx.officeRecall = async (topic, n) => brainText(await recall(topic, n));
  ctx.officeSettings = () => settings();
  ctx.officeSaveSettings = p => saveSettings(p);
  ctx.officeState = () => state();
  ctx.officeSetState = p => setState(p);
  ctx.officeKinds = KINDS;
  ctx.officeAgents = AGENTS;
  ctx.officeJson = t => json(t);

  function unsubLink(contactId) {
    const key = L.appKey(ctx.env) || Buffer.from(String(ctx.env.DONNA_ADMIN_TOKEN || 'donna'));
    const sig = require('crypto').createHmac('sha256', key).update('unsub:' + contactId).digest('hex').slice(0, 24);
    return `${(ctx.env.PUBLIC_URL || 'https://donna-hq-production.up.railway.app').replace(/\/+$/, '')}/api/public/donna/unsubscribe?c=${encodeURIComponent(contactId)}&s=${sig}`;
  }
  function unsubOk(contactId, sig) { const want = new URL(unsubLink(contactId)).searchParams.get('s'); return L.eq(want, String(sig || '')); }

  async function send(a, auto = false) {
    if (a.kind === 'content_post' && a.meta && a.meta.test) {   // an engine test video: the owner rates it, it is never posted
      await store.update(OFFICE, 'approvals', a.id, { status: 'approved', note: 'rated only: engine test videos are never posted' });
      return { ok: true, rated_only: true };
    }
    if (a.kind === 'content_post') {
      const res = await ctx.publishContent(a);
      if (!res.ok) return fail(a, res.error, res.not_connected ? 'approved_waiting' : 'failed');
      await store.update(OFFICE, 'approvals', a.id, { status: auto ? 'auto_sent' : 'sent', sent_at: ctx.now(), sent_day: today(), published: res.published, error: res.partial || null });
      await ctx.event(OFFICE, 'office.content_published', { approval_id: a.id, auto, published: res.published });
      return { ok: true };
    }
    const st = await settings();
    const marketing = ['outreach_email', 'followup_email', 'offer_email', 'reply_email'].includes(a.kind);
    if (marketing && !st.sender.address) return fail(a, 'Mailing address missing: set the P.O. box in Donna > Settings (required by law on these emails).');
    let contact = null;
    if (a.contact_id) {
      contact = await store.get(OFFICE, 'contacts', a.contact_id);
      if (!contact) return fail(a, 'prospect no longer exists');
      if (contact.unsubscribed || (contact.consent && contact.consent.opted_out)) return fail(a, 'this person unsubscribed');
    }
    const [sup] = a.to ? await store.find(OFFICE, 'suppressions', { email: String(a.to).toLowerCase() }) : [];
    if (sup) return fail(a, 'this address is on the do-not-email list');
    let body = a.body;
    const headers = {};
    if (marketing) {
      const link = unsubLink(a.contact_id || 'none');
      body += `\n\n--\n${st.sender.name}, ${st.sender.company}\n${st.sender.address}\nDon't want these emails? Unsubscribe: ${link}`;
      headers['List-Unsubscribe'] = `<${link}>`;
    }
    const res = await ctx.integrations.email(OFFICE, a.to, a.subject, body, { reply_to: st.sending.reply_to, headers });
    if (!res.ok) return fail(a, res.not_connected ? 'Email not connected yet (Resend key + sending address).' : ('email refused: ' + res.error), res.not_connected ? 'approved_waiting' : 'failed');
    await store.update(OFFICE, 'approvals', a.id, { status: auto ? 'auto_sent' : 'sent', sent_at: ctx.now(), sent_day: today(), provider_id: res.provider_id, error: null });
    if (contact) {
      await store.insert(OFFICE, 'messages', { contact_id: contact.id, channel: 'email', direction: 'out', body: `${a.subject}\n\n${a.body}`, by: auto ? 'donna-auto' : 'donna', status: 'sent', kind: marketing ? 'marketing' : 'transactional' });
      const patch = { last_activity: ctx.now(), last_email_at: ctx.now(), emails_sent: (contact.emails_sent || 0) + 1 };
      if (contact.stage === 'New') patch.stage = 'Contacted';
      await store.update(OFFICE, 'contacts', contact.id, patch);
    }
    await ctx.event(OFFICE, 'office.email_sent', { approval_id: a.id, contact_id: a.contact_id, kind: a.kind, auto });
    return { ok: true };
  }
  async function fail(a, error, status = 'failed') { await store.update(OFFICE, 'approvals', a.id, { status, error }); return { ok: false, error }; }

  // Owner decision. Edits and rejections become lessons in the brain.
  // A 1-10 rating (Dec 13 2026, owner: "those videos I approved are all 6/10"): approving is not the same as loving it.
  async function rate(id, rating) {
    const n = Math.round(Number(rating)); if (!(n >= 1 && n <= 10)) throw L.bad('rating is 1 to 10');
    const a = await store.get(OFFICE, 'approvals', id); if (!a) throw L.notFound('nothing with that id');
    await store.update(OFFICE, 'approvals', a.id, { rating: n });
    if (n >= 8) await remember('lesson', `Owner rated a ${KINDS[a.kind] || a.kind} ${n}/10 ("${L.str(a.subject, 120)}"): this is the standard to match.`, { topic: a.kind, source: 'owner_rating' });
    return store.get(OFFICE, 'approvals', a.id);
  }
  ctx.officeRate = rate;
  async function decide(id, { approve, subject, body, feedback, rating }) {
    if (rating != null && rating !== '') await rate(id, rating);
    const a = await store.get(OFFICE, 'approvals', id); if (!a) throw L.notFound('nothing to approve with that id');
    if (!['pending', 'approved_waiting', 'failed'].includes(a.status)) throw L.bad('already ' + a.status);
    const edited = !!((body && body.trim() !== a.body.trim()) || (subject && subject.trim() !== a.subject.trim()));
    await store.insert(OFFICE, 'decisions', { approval_id: a.id, kind: a.kind, approved: !!approve, edited, feedback: L.str(feedback, 1000) || null, subject: L.str(a.subject, 200) || null, before: edited ? { subject: a.subject, body: a.body } : null, after: edited ? { subject, body } : null });
    // Owner (Dec 13 2026): a rejection's reason must never be repeated, so it becomes a pinned rule (always read first), not a soft lesson.
    if (feedback && !approve) await remember('rule', `Owner rejected a ${KINDS[a.kind] || a.kind} ("${L.str(a.subject, 120)}") because: ${feedback}. Never repeat this.`, { topic: a.kind, source: 'owner_rejection', pinned: true });
    else if (feedback) await remember('lesson', `Approved a ${KINDS[a.kind] || a.kind}: ${feedback}`, { topic: a.kind, source: 'owner_decision' });
    if (edited) await remember('lesson', `Owner rewrote a ${KINDS[a.kind] || a.kind}. Owner's version: "${L.str(body || a.body, 600)}"`, { topic: a.kind, source: 'owner_edit' });
    if (!approve) {
      await store.update(OFFICE, 'approvals', a.id, { status: 'rejected', decided_at: ctx.now(), feedback: L.str(feedback, 1000) || null });
      await checkTrust(a.kind);
      return store.get(OFFICE, 'approvals', a.id);
    }
    await store.update(OFFICE, 'approvals', a.id, { status: 'approved', decided_at: ctx.now(), ...(edited ? { subject: L.str(subject || a.subject, 200), body: L.str(body || a.body, 8000), edited: true } : {}) });
    const res = await send(await store.get(OFFICE, 'approvals', a.id));
    await checkTrust(a.kind);
    return { ...(await store.get(OFFICE, 'approvals', a.id)), send: res };
  }

  // Trust per kind: streak of approvals with no edits, and approval rate over the last 30 decisions.
  async function trust() {
    const out = {};
    for (const kind of Object.keys(KINDS)) {
      const ds = await store.find(OFFICE, 'decisions', { kind }, { limit: 200 });
      let streak = 0; for (const d of ds) { if (d.approved && !d.edited) streak++; else break; }
      const last = ds.slice(0, 30); const rate = last.length ? last.filter(d => d.approved && !d.edited).length / last.length : 0;
      out[kind] = { label: KINDS[kind], decisions: ds.length, clean_streak: streak, clean_rate_last_30: +rate.toFixed(2), ready_for_auto: streak >= AUTO_STREAK && rate >= AUTO_RATE };
    }
    return out;
  }
  async function checkTrust(kind) {
    const t = (await trust())[kind]; const st = await state(); const flags = st.flags || {};
    if (t.ready_for_auto && !flags['auto_ready_' + kind]) {
      await remember('fact', `${KINDS[kind]}: ${t.clean_streak} approved in a row without edits. Ready for automatic sending if the owner switches it on.`, { topic: kind, source: 'trust' });
      await store.insert(OFFICE, 'office_inbox', { kind: 'auto_ready', title: `Donna is ready to send "${KINDS[kind]}" on her own`, detail: `${t.clean_streak} approved in a row without changes. Turn on in Settings > Sending if you want.`, ref: kind, status: 'open' });
      await setState({ flags: { ...flags, ['auto_ready_' + kind]: ctx.now() } });
    }
  }

  // ---- agents ----------------------------------------------------------------------------------------------
  const RUN = {};
  RUN.scout = async () => {
    const st = await settings(); const tg = st.targets;
    const once = ((await state()).flags || {}).scout_once;   // a one-off order from chat ("find 10 dentists in Kanata")
    if (!once && !tg.niches.length) return { skipped: 'no target niches set (Donna > Settings > Targets)' };
    const existing = await store.find(OFFICE, 'contacts', { tags: { has: 'prospect' } }, { limit: 5000 });
    const waiting = existing.filter(c => c.stage === 'New' && !c.qualified_at).length;
    // Owner (Dec 9): per_day is a real daily target. Scout runs every few hours and keeps searching (several niche/city
    // combinations per run) until today's count is met; it pauses only while the qualifier has a backlog to check.
    const today = ctx.now().slice(0, 10);
    const addedToday = existing.filter(c => c.source === 'research' && String(c.found_at || c.created_at || '').slice(0, 10) === today).length;
    if (!once && waiting >= Math.max(10, tg.per_day)) return { skipped: `${waiting} prospects still waiting to be checked` };
    const want = once ? Math.max(1, Math.min(25, once.count || 10)) : Math.max(0, tg.per_day - addedToday);
    if (!want) return { skipped: `today's ${tg.per_day} prospects already found` };
    if (once) { const s0 = await state(); await setState({ flags: { ...(s0.flags || {}), scout_once: null } }); }
    const day = new Date(ctx.now()).getUTCDate(), hour = new Date(ctx.now()).getUTCHours();
    let added = 0; const tried = [];
    for (let round = 0; round < 3 && added < want; round++) {
      const k = existing.length + day * 7 + hour + round * 3;
      const niche = once ? once.niche : tg.niches[k % tg.niches.length];
      const city = once ? once.city : (tg.cities[(day + hour + round) % (tg.cities.length || 1)] || 'Ottawa');
      tried.push(niche + ' / ' + city);
      const big = /\b\d+ or more staff\b/i.test(niche);
      const known = existing.map(c => c.company || c.name).filter(Boolean).slice(-150).join('; ');
      const ask = Math.min(12, want - added + 2);
      const res = await think('scout',
        `You are Donna's prospect scout for ${st.sender.company}, which sells: ${st.offer.summary}\nFind real, currently operating ${big ? '' : 'local '}businesses. Use web search (Google Maps listings, local directories, the businesses' own sites). Only include businesses with their own website. Never invent anything.\nWhat Donna has learned:\n${brainText(await recall('prospect ' + niche, 15))}`,
        `Find ${ask} ${niche} businesses in or near ${city}, Canada ${big ? 'big enough to need custom software (20 or more staff, several crews or locations, manual or scattered systems)' : 'that are likely to lose revenue to missed calls, slow follow-up or no-shows (owner-operated, small team, phone-driven bookings)'}. Skip these (already known): ${known || 'none'}.\nReturn ONLY JSON: [{"company":"","website":"https://...","phone":"","city":"","why":"one line"}]`, 3000, { web: { search: 8 } });
      if (!res.ok) { if (added) break; return { skipped: res.over_budget ? 'daily AI budget reached' : res.not_connected ? 'AI not connected' : res.error }; }
      const list = Array.isArray(json(res.text)) ? json(res.text) : [];
      for (const p of list.slice(0, ask)) {
        if (added >= want) break;
        const site = L.str(p.website, 300); if (!site || !/^https?:\/\//i.test(site)) continue;
        let host; try { host = new URL(site).hostname.replace(/^www\./, ''); } catch { continue; }
        if (existing.some(c => c.website_host === host)) continue;
        const phone = L.phone(p.phone);
        const [byPhone] = phone ? await store.find(OFFICE, 'contacts', { phone }) : [];
        if (byPhone) continue;
        await store.insert(OFFICE, 'contacts', { name: null, company: L.str(p.company, 120), website: site, website_host: host, phone: phone || null, city: L.str(p.city, 60) || city, niche, why: L.str(p.why, 300), source: 'research', stage: 'New', tags: ['prospect', niche], customer: false, consent: { sms: 'none', email: 'none', source: 'research', at: ctx.now() }, memory: [], last_activity: ctx.now(), found_at: ctx.now() });
        added++; existing.push({ website_host: host, company: p.company });
      }
      if (once) break;
    }
    return { added, want, tried };
  };

  RUN.qualifier = async () => {
    const st = await settings();
    const todo = (await store.find(OFFICE, 'contacts', { tags: { has: 'prospect' }, stage: 'New' }, { order: 'created_at', asc: true, limit: 50 })).filter(c => !c.qualified_at).slice(0, 3);
    let done = 0;
    for (const c of todo) {
      const res = await think('qualifier',
        `You check one prospect for ${st.sender.company} (${st.offer.summary}). Open their website with web_fetch (home page, then contact page). Report only what the site shows. An email counts only if it is published on their own site.\nWhat Donna has learned:\n${brainText(await recall('qualify ' + c.niche, 10))}`,
        `Business: ${c.company}\nWebsite: ${c.website}\nReturn ONLY JSON: {"email":"published email or empty","email_page":"url where it appears","phone":"","owner_name":"if shown","has_online_booking":true,"phone_driven":true,"signals":"what suggests missed calls or after-hours demand","score":0-100,"reason":"one line","personal_line":"one specific true detail from their site to mention"}`, 1500, { web: { fetch: 3 } });
      if (!res.ok) return { done, stopped: res.over_budget ? 'daily AI budget reached' : res.not_connected ? 'AI not connected' : res.error };
      const q = json(res.text) || {};
      const email = L.email(q.email);
      const score = Math.max(0, Math.min(100, Math.round(L.num(q.score, 0))));
      const patch = { qualified_at: ctx.now(), score, fit_reason: L.str(q.reason, 300), signals: L.str(q.signals, 500), personal_line: L.str(q.personal_line, 300), has_online_booking: !!q.has_online_booking, name: L.str(q.owner_name, 120) || c.name };
      if (email) { patch.email = email; patch.email_page = L.str(q.email_page, 300); patch.consent = { ...(c.consent || {}), email: 'published_business', source: 'published on ' + (q.email_page || c.website), at: ctx.now() }; }
      if (!c.phone && L.phone(q.phone)) patch.phone = L.phone(q.phone);
      if (score < st.targets.min_score) { patch.stage = 'Lost'; patch.lost_reason = 'low fit: ' + (q.reason || ''); }
      else if (!email) patch.needs = 'no published email: call or visit';
      await store.update(OFFICE, 'contacts', c.id, patch); done++;
      // good fit -> their personal Revenue Leak Report (public facts only), linked from the first email
      if (score >= st.targets.min_score && ctx.buildLeak && !c.leak) { const lr = await ctx.buildLeak({ ...c, ...patch }); if (!lr.ok && /budget/.test(lr.error || '')) return { done, stopped: 'daily AI budget reached' }; }
    }
    return { done };
  };

  async function draftEmail(kind, c, extra = '') {
    const st = await settings();
    const past = await store.find(OFFICE, 'messages', { contact_id: c.id }, { limit: 10 });
    const route = await emailRoute(kind);
    const res = await think('writer',
      `You write emails for ${st.sender.name} at ${st.sender.company}. Offer: ${st.offer.summary}\nPlain English, short (under 120 words), one clear ask (a quick call or reply), no hype, no fake numbers, no made-up facts about them. Sell the result, not the technology: calls answered, jobs booked, money kept, hours back. Never mention AI, bots or automation unless they ask; if they ask, answer honestly. Sign as ${st.sender.name}. Do NOT add an address or unsubscribe line (added automatically).\nRules, preferences and lessons from the owner (follow them exactly):\n${brainText(await recall(kind + ' ' + (c.niche || ''), 25))}${await rejections([kind, 'outreach_email', 'followup_email', 'offer_email', 'reply_email'])}`,
      `Write a ${KINDS[kind]}.\nTo: ${c.name || 'the owner'} at ${c.company} (${c.niche || 'local business'}, ${c.city || ''}). Website: ${c.website}\nTrue detail to mention: ${c.personal_line || 'none'}\nWhy they fit: ${c.fit_reason || ''}\nEarlier emails:\n${past.map(m => m.body.slice(0, 400)).join('\n---\n') || 'none'}\n${extra}\nReturn ONLY JSON: {"subject":"","body":""}`, 900, { route });
    if (!res.ok) return res;
    const d = json(res.text) || {};
    if (!d.subject || !d.body) return { ok: false, error: 'draft came back empty' };
    return { ok: true, subject: d.subject, body: d.body, writer: res.provider === 'claude' ? 'claude' : 'free' };
  }

  // Cold emails learn which writer to use from results (owner, Dec 8: once we know what gets replies, delegate to free models).
  // Claude writes the first 30; then free models write 30% as a test; once free has 30 sent too, if its reply rate is at least 90% of
  // Claude's and the owner rejects/edits them no more often (within 15 points), free writes 90% (Claude keeps 10% so we keep measuring).
  const COLD = ['outreach_email', 'followup_email'];
  async function emailStats() {
    const aps = await store.find(OFFICE, 'approvals', { kind: { in: COLD } }, { limit: 20000 });
    const contacts = new Map((await store.find(OFFICE, 'contacts', { tags: { has: 'prospect' } }, { limit: 20000 })).map(c => [c.id, c]));
    const g = { claude: { sent: 0, replied: 0, decided: 0, clean: 0 }, free: { sent: 0, replied: 0, decided: 0, clean: 0 } };
    for (const a of aps) {
      const s = g[(a.meta || {}).writer === 'free' ? 'free' : 'claude'];
      if (a.decided_at) { s.decided++; if (a.status !== 'rejected' && !a.edited) s.clean++; }
      if (['sent', 'auto_sent'].includes(a.status)) { s.sent++; const c = contacts.get(a.contact_id); if (c && c.replied && c.replied > (a.sent_at || '')) s.replied++; }
    }
    for (const s of Object.values(g)) { s.reply_rate = s.sent ? Math.round(s.replied / s.sent * 1000) / 1000 : 0; s.clean_rate = s.decided ? Math.round(s.clean / s.decided * 1000) / 1000 : 0; }
    return g;
  }
  async function emailRoute(kind) {
    if (!COLD.includes(kind)) return 'paid';                 // offers and anything to warm people: best writer
    const st = await settings(); const forced = (st.ai || {}).email_writer;
    if (forced === 'free') return 'free'; if (forced === 'claude') return 'paid';
    if (!ctx.integrations.freeConnected()) return 'paid';
    const g = await emailStats(); let share;
    if (g.claude.sent < 30) share = 0;
    else if (g.free.sent < 30) share = 0.3;
    else {
      const wins = g.free.reply_rate >= 0.9 * g.claude.reply_rate && g.free.clean_rate >= g.claude.clean_rate - 0.15;
      share = wins ? 0.9 : 0.1;
      if (wins && ctx.notify) await ctx.notify('alert', 'Free AI writes cold emails as well as Claude', `Replies: free ${(g.free.reply_rate * 100).toFixed(1)}% vs Claude ${(g.claude.reply_rate * 100).toFixed(1)}%. 90% of cold emails now use the free writer.`, { key: 'email-free-wins' });
    }
    return Math.random() < share ? 'free' : 'paid';
  }
  ctx.officeEmailStats = emailStats;

  RUN.writer = async () => {
    const st = await settings();
    const prospects = await store.find(OFFICE, 'contacts', { tags: { has: 'prospect' } }, { limit: 5000 });
    const open = new Set((await store.find(OFFICE, 'approvals', { status: { in: ['pending', 'approved_waiting'] } }, { limit: 5000 })).map(a => a.contact_id));
    let drafted = 0; const now = Date.parse(ctx.now());
    for (const c of prospects) {
      if (drafted >= 5) break;
      if (!c.email || open.has(c.id) || c.unsubscribed || c.replied || ['Lost', 'Won'].includes(c.stage)) continue;
      let kind = null, extra = '';
      if (c.stage === 'New' && c.qualified_at && (c.score || 0) >= st.targets.min_score && !c.emails_sent) { kind = 'outreach_email'; if (c.leak && ctx.leakLink && !c.inbound) extra = `We made them a free one-page Revenue Leak Report from public info (their reviews and website)${(c.leak.quotes || []).length ? ', including ' + c.leak.quotes.length + ' review(s) that mention missed calls or slow replies' : ''}. Say so in one line and put this link on its own line: ${ctx.leakLink(c.id)}\nAsk if they'd like the free 20-min audit to go through it.`; if (c.inbound) extra = `They contacted us through our website and wrote: "${(c.inquiry || '').slice(0, 800)}". Reply to what they asked, warmly, and offer the ${st.booking.label}.`; }
      else if (c.stage === 'Contacted' && c.last_email_at && !c.replied) {
        const days = (now - Date.parse(c.last_email_at)) / 864e5;
        if ((c.emails_sent || 0) === 1 && days >= 3) { kind = 'followup_email'; extra = 'This is follow-up #1 (3 days later): short, friendly bump.'; }
        else if ((c.emails_sent || 0) === 2 && days >= 5) { kind = 'followup_email'; extra = 'This is the final follow-up: polite close-the-loop, easy to say no.'; }
      } else if (c.stage === 'Offer sent' && !c.offer_drafted) { kind = 'offer_email'; extra = `Offer details: ${c.offer_terms || st.offer.summary}`; }
      if (!kind) continue;
      const d = await draftEmail(kind, c, extra);
      if (!d.ok) return { drafted, stopped: d.over_budget ? 'daily AI budget reached' : d.not_connected ? 'AI not connected' : d.error };
      await queue(kind, { to: c.email, subject: d.subject, body: d.body, contact_id: c.id, meta: { writer: d.writer } });
      if (kind === 'offer_email') await store.update(OFFICE, 'contacts', c.id, { offer_drafted: ctx.now() });
      drafted++;
    }
    return { drafted };
  };

  // Onboarding: a prospect marked Won becomes a client business with its own app.
  async function onboard(contact) {
    const slugBase = (contact.company || contact.name || 'client');
    let biz = contact.client_business ? await ctx.settings(contact.client_business) : null;
    let token = null;
    if (!biz) {
      let id = String(slugBase).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 36) || 'client';
      for (let n = 2; await ctx.settings(id); n++) id = id.replace(/-\d+$/, '') + '-' + n;
      biz = await ctx.createBusiness({ id, name: slugBase, industry: contact.niche, phone: contact.phone, email: contact.email, website: contact.website, owner_name: contact.name, status: 'trial' });
      token = await ctx.mod.tenants.issueToken(biz.id, 'owner', 'client app');
      await store.update(OFFICE, 'contacts', contact.id, { client_business: biz.id, customer: true });
    }
    if (contact.offer_monthly_cents) {
      const [p] = await store.find(S.SYSTEM, 'plans', { business: biz.id });
      if (!p) await store.insert(S.SYSTEM, 'plans', { business: biz.id, monthly_cents: L.money(contact.offer_monthly_cents), per_minute_cents: L.money(contact.offer_per_minute_cents || 0), included_minutes: 0, setup_cents: L.money(contact.offer_setup_cents || 0), free_months: contact.offer_free_months === undefined ? 1 : +contact.offer_free_months, min_months: 6, start_date: today(), currency: 'cad', status: 'active' });
    }
    const steps = ['Get their business hours and services', 'Get their booking link or booking system login', 'Set up their Donna phone number and call forwarding', 'Load their FAQ / knowledge into the receptionist', 'Get their Google review link', 'Test call with the owner', 'Save card on file (card setup link in Clients)'];
    for (const s of steps) await store.insert(OFFICE, 'tasks', { title: `${biz.name}: ${s}`, contact_id: contact.id, business: biz.id, done: false, by: 'donna-onboarding' });
    const appUrl = (ctx.env.PUBLIC_URL || 'https://donna-hq-production.up.railway.app').replace(/\/+$/, '') + '/app';
    // Get paid at the start: setup + first month as a payment link, or a card-on-file link when nothing is due yet.
    // It goes out inside the welcome email, which still waits for the owner.
    let pay = null;
    if (contact.offer_monthly_cents && ctx.mod.billing) pay = await ctx.mod.billing.startPayment(biz.id);
    if (contact.offer_monthly_cents && !(pay && pay.url)) await store.insert(OFFICE, 'tasks', { title: `${biz.name}: send the payment link (Stripe: ${(pay && pay.error) || 'not available'})`, contact_id: contact.id, business: biz.id, done: false, by: 'donna-onboarding' });
    const payLine = pay && pay.url ? `\n${pay.kind === 'card' ? 'Save your card here (nothing is charged today)' : 'Your first payment'}: ${pay.url}\n` : '';
    if (contact.email) await queue('client_welcome', { to: contact.email, contact_id: contact.id, business: biz.id,
      subject: `Welcome to Donna, ${biz.name}`,
      body: `Hi ${(contact.name || '').split(' ')[0] || 'there'},\n\nWelcome aboard! Your Donna app is ready: ${appUrl}\n${token ? `Your access code: ${token}\n(Keep it private; it opens your business's app.)\n` : ''}${payLine}\nNext, we'll set up your hours, booking link and phone line together. I'll reach out to book a quick setup call.\n\nDonna` });
    await remember('fact', `${biz.name} became a client on ${today()} (business id ${biz.id}).`, { topic: 'clients', source: 'onboarding' });
    await ctx.event(OFFICE, 'office.client_onboarded', { contact_id: contact.id, business: biz.id });
    return { business: biz.id, token_issued: !!token };
  }
  ctx.on('contact.stage', async (t, ev) => {
    if (t !== OFFICE || ev.to !== 'Won') return;
    const st = await settings(); if (!st.agents.onboarding) return;
    const c = await store.get(OFFICE, 'contacts', ev.contact_id); if (c && !c.client_business) await onboard(c);
  });
  RUN.onboarding = async () => {
    const won = (await store.find(OFFICE, 'contacts', { stage: 'Won' }, { limit: 500 })).filter(c => !c.client_business && (c.tags || []).includes('prospect'));
    for (const c of won) await onboard(c);
    return { onboarded: won.length };
  };

  // Account manager: weekly report per client, health alerts, upsell ideas.
  RUN.manager = async () => {
    const clients = (await store.find(S.SYSTEM, 'businesses', {}, { limit: 1000 })).filter(b => b.id !== OFFICE && !['internal', 'cancelled'].includes(b.status));
    const since = new Date(Date.parse(ctx.now()) - 7 * 864e5).toISOString();
    let reports = 0, alerts = 0;
    for (const b of clients) {
      const [calls, appts, contacts] = await Promise.all([store.find(b.id, 'calls', { created_at: { gte: since } }, { limit: 5000 }), store.find(b.id, 'appointments', { created_at: { gte: since } }, { limit: 5000 }), store.find(b.id, 'contacts', { created_at: { gte: since } }, { limit: 5000 })]);
      const rs = await ctx.receptionistSettings(b.id);
      const missed = calls.filter(c => c.outcome === 'missed').length, booked = calls.filter(c => c.outcome === 'booked').length;
      const issues = [];
      if (b.features && b.features.receptionist && rs.on === false) issues.push('receptionist is switched off');
      if (b.features && b.features.receptionist && !calls.length) issues.push('no calls in 7 days (check call forwarding)');
      for (const i of issues) { await store.insert(OFFICE, 'office_inbox', { kind: 'client_alert', title: `${b.name}: ${i}`, detail: 'From the weekly client check.', ref: b.id, status: 'open' }); alerts++; }
      if (missed >= 5 && !(b.features && b.features.followups)) await store.insert(OFFICE, 'office_inbox', { kind: 'upsell', title: `${b.name}: ${missed} missed calls this week`, detail: 'Suggest Automatic follow-ups (missed-call text-back).', ref: b.id, status: 'open' });
      if (b.email && calls.length) {
        await queue('client_report', { to: b.email, business: b.id, subject: `Your week with Donna: ${calls.length} calls, ${booked} booked`,
          body: `Hi${b.owner_name ? ' ' + b.owner_name.split(' ')[0] : ''},\n\nHere's your week with Donna:\n- Calls answered: ${calls.length - missed}\n- Booked on the phone: ${booked}\n- New customers in your app: ${contacts.length}\n- Appointments booked: ${appts.length}\n\nAnything you want Donna to handle differently? Just reply.\n\nDonna` });
        reports++;
      }
    }
    return { clients: clients.length, reports, alerts };
  };

  RUN.billing = async () => {
    const overdue = (await store.find(S.SYSTEM, 'invoices', { status: 'open' }, { limit: 1000 })).filter(i => i.overdue_flagged && !i.reminder_queued);
    for (const inv of overdue) {
      const b = await ctx.settings(inv.business); if (!b || !b.email) continue;
      await queue('payment_reminder', { to: b.email, business: b.id, subject: `Donna invoice for ${inv.period}`, body: `Hi${b.owner_name ? ' ' + b.owner_name.split(' ')[0] : ''},\n\nQuick reminder: your Donna invoice for ${inv.period} ($${(inv.total_cents / 100).toFixed(2)}) is past due.${inv.pay_url ? `\nPay here: ${inv.pay_url}` : ''}\n\nThanks!\nDonna` });
      await store.update(S.SYSTEM, 'invoices', inv.id, { reminder_queued: ctx.now() });
    }
    return { reminders: overdue.length };
  };

  // Owner's plan (Dec 9): one scoreboard, last 7 days, in every morning brief (the Monday one is the weekly review).
  async function scoreboard() {
    const since = Date.parse(ctx.now()) - 7 * 864e5, inWeek = v => v && Date.parse(v) >= since;
    const ps = await store.find(OFFICE, 'contacts', { tags: { has: 'prospect' } }, { limit: 10000 });
    const sent = (await store.find(OFFICE, 'approvals', { status: { in: ['sent', 'auto_sent'] } }, { limit: 5000 })).filter(a => COLD.includes(a.kind) && inWeek(a.sent_at)).length;
    const n = f => ps.filter(f).length;
    const found = n(c => inWeek(c.found_at || c.created_at)), leaks = n(c => c.leak && inWeek(c.leak.built_at)), opened = n(c => inWeek(c.leak_viewed_at)), replies = n(c => inWeek(c.replied));
    const booked = n(c => c.stage === 'Demo booked' && inWeek(c.last_activity)), won = n(c => c.stage === 'Won' && inWeek(c.last_activity));
    const monday = new Date(ctx.now()).getUTCDay() === 1;
    return [`${monday ? 'WEEKLY SCOREBOARD' : 'Last 7 days'}: ${found} prospects found, ${leaks} Leak Reports made, ${sent} emails sent, ${opened} reports opened, ${replies} replies, ${booked} audits booked, ${won} won.${sent ? ` Reply rate ${Math.round(replies / sent * 100)}%.` : ''}`];
  }
  RUN.briefing = async () => {
    const o = await overview();
    const lines = [
      `${o.approvals_waiting} email(s) waiting for your OK.`,
      `Prospects: ${o.prospects.total} total, ${o.prospects.new} new, ${o.prospects.contacted} contacted, ${o.prospects.replied} replied.`,
      `Clients: ${o.clients} active. ${o.inbox_open} alert(s)/idea(s) open.`,
      `AI spend yesterday: $${(o.spent_yesterday_cents / 100).toFixed(2)}.`,
      ...(ctx.officeHealthLines ? await ctx.officeHealthLines() : []),
      ...(await scoreboard()),
    ];
    const brief = await store.insert(OFFICE, 'briefs', { day: today(), text: lines.join('\n') });
    return { brief: brief.text };
  };

  RUN.creator = async () => (ctx.mod.studio ? ctx.mod.studio.createPosts() : { skipped: 'studio not loaded' });
  RUN.analyst = async () => (ctx.mod.studio ? ctx.mod.studio.analyze() : { skipped: 'studio not loaded' });
  RUN.renderer = async () => (ctx.mod.studio ? ctx.mod.studio.renderQueue() : { skipped: 'studio not loaded' });
  const CADENCE_MIN = { strategist: 7 * 24 * 60, health: 60, backup: 24 * 60, reflect: 7 * 24 * 60, analyst: 12 * 60, creator: 24 * 60, renderer: 10, scout: 4 * 60, qualifier: 30, writer: 30, onboarding: 60, manager: 7 * 24 * 60, billing: 6 * 60, briefing: 24 * 60 };
  async function runAgent(name, force = false) {
    if (!RUN[name]) throw L.notFound('no such agent');
    const st = await settings(); if (!force && !st.agents[name]) return { skipped: 'agent switched off' };
    let out; try { out = await RUN[name](); } catch (e) { out = { error: e.message }; }
    const s = await state(); await setState({ last_run: { ...(s.last_run || {}), [name]: ctx.now() } });
    await logRun(name, JSON.stringify(out), { status: out.error ? 'error' : out.skipped || out.stopped ? 'skipped' : 'done' });
    return out;
  }
  // Emails the owner already approved but that could not go yet (no mailing address / email not connected): send them
  // once that is fixed, a few per tick, inside the daily limit.
  async function sendApproved() {
    const st = await settings(); if (!st.sender.address) return 0;
    const sentToday = (await store.find(OFFICE, 'approvals', { status: { in: ['sent', 'auto_sent'] }, sent_day: today() }, { limit: 5000 })).filter(a => a.kind !== 'content_post').length;
    const room = Math.min(5, (st.sending.daily_limit || 25) - sentToday); if (room <= 0) return 0;
    const waiting = (await store.find(OFFICE, 'approvals', { status: 'approved_waiting' }, { order: 'created_at', asc: true, limit: 200 })).filter(a => a.kind !== 'content_post' && a.decided_at);
    let sent = 0;
    for (const a of waiting.slice(0, room)) if ((await send(a)).ok) sent++;
    return sent;
  }

  async function tick() {
    if (!(await ctx.settings(OFFICE))) return { skipped: 'no Donna business' };
    const s = await state(); const out = {};
    // Nothing works on its own until the owner presses Launch in HQ (health + backup always run).
    const launched = !!(s.flags || {}).launched;
    for (const a of AGENTS) {
      if (!launched && !['health', 'backup'].includes(a)) continue;
      const last = (s.last_run || {})[a];
      if (a === 'briefing' && L.localParts(ctx.now()).hm < '06:30') continue;
      if (last && Date.parse(ctx.now()) - Date.parse(last) < CADENCE_MIN[a] * 60000) continue;
      out[a] = await runAgent(a);
    }
    if (launched) out.approved_emails = await sendApproved();
    return out;
  }

  async function overview() {
    const st = await settings();
    const prospects = await store.find(OFFICE, 'contacts', { tags: { has: 'prospect' } }, { limit: 10000 });
    const yday = new Date(Date.parse(ctx.now()) - 864e5).toISOString().slice(0, 10);
    const [brief] = await store.find(OFFICE, 'briefs', {}, { limit: 1 });
    return {
      launched: !!(((await state()).flags || {}).launched), sending_mode: st.sending.mode, auto_kinds: st.sending.auto_kinds, budget_cents: st.budget.daily_cents,
      spent_today_cents: await spentToday(), spent_yesterday_cents: (await store.find(OFFICE, 'office_runs', { day: yday }, { limit: 5000 })).filter(x => x.agent !== 'premium_video').reduce((s, x) => s + (x.cost_cents || 0), 0),
      approvals_waiting: (await store.find(OFFICE, 'approvals', { status: { in: ['pending', 'approved_waiting'] } }, { limit: 5000 })).length,
      inbox_open: (await store.find(OFFICE, 'office_inbox', { status: 'open' }, { limit: 5000 })).length,
      prospects: { total: prospects.length, new: prospects.filter(c => c.stage === 'New').length, contacted: prospects.filter(c => c.stage === 'Contacted').length, replied: prospects.filter(c => c.replied).length, won: prospects.filter(c => c.stage === 'Won').length, need_call: prospects.filter(c => c.needs && c.stage === 'New').length },
      clients: (await store.find(S.SYSTEM, 'businesses', {}, { limit: 1000 })).filter(b => b.id !== OFFICE && b.status !== 'cancelled').length,
      agents: Object.fromEntries(AGENTS.map(a => [a, { on: !!st.agents[a], last_run: null }])),
      brief: brief || null,
      ready: { ai: !!(await ctx.integrations.connected(OFFICE, 'anthropic')), email: !!(await ctx.integrations.connected(OFFICE, 'resend')), address: !!st.sender.address, targets: st.targets.niches.length > 0 },
    };
  }

  // ---- endpoints (owner only) ----------------------------------------------------------------------------
  r.get('/admin/office', async () => { const o = await overview(); const s = await state(); for (const a of AGENTS) o.agents[a].last_run = (s.last_run || {})[a] || null; return o; }, 'admin');
  r.get('/admin/office/settings', async () => settings(), 'admin');
  r.patch('/admin/office/settings', async ({ body }) => {
    const cur = await settings(); const patch = {};
    if (body.targets) patch.targets = { ...cur.targets, ...L.pick(body.targets, ['niches', 'cities', 'per_day', 'min_score']) };
    if (patch.targets) { patch.targets.niches = (patch.targets.niches || []).map(x => L.str(x, 60)).filter(Boolean).slice(0, 20); patch.targets.cities = (patch.targets.cities || []).map(x => L.str(x, 60)).filter(Boolean).slice(0, 20); patch.targets.per_day = Math.max(1, Math.min(50, L.num(patch.targets.per_day, 10))); }
    if (body.sending) {
      patch.sending = { ...cur.sending, ...L.pick(body.sending, ['mode', 'auto_kinds', 'daily_limit', 'reply_to']) };
      if (!['approve', 'auto'].includes(patch.sending.mode)) throw L.bad('sending.mode must be approve or auto');
      patch.sending.auto_kinds = (patch.sending.auto_kinds || []).filter(k => KINDS[k]);
    }
    if (body.budget) patch.budget = { daily_cents: Math.max(0, L.money(body.budget.daily_cents)) };
    if (body.agents) patch.agents = { ...cur.agents, ...Object.fromEntries(Object.entries(body.agents).filter(([k]) => AGENTS.includes(k)).map(([k, v]) => [k, !!v])) };
    if (body.sender) patch.sender = { ...cur.sender, ...L.pick(body.sender, ['name', 'company', 'address']) };
    if (body.offer) patch.offer = { ...cur.offer, summary: L.str(body.offer.summary, 1000) || cur.offer.summary };
    if (body.prompts && typeof body.prompts === 'object') patch.prompts = { ...cur.prompts, ...Object.fromEntries(Object.entries(body.prompts).filter(([k]) => /^[a-z_]{2,20}$/.test(k)).map(([k, v]) => [k, L.str(v, 2000) || ''])) };
    if (body.ai) patch.ai = { ...cur.ai, ...(body.ai.model !== undefined ? { model: /^[a-z0-9.-]{0,60}$/i.test(String(body.ai.model || '')) ? String(body.ai.model || '') : cur.ai.model } : {}),
      ...(body.ai.free !== undefined ? { free: body.ai.free !== false } : {}), ...(['auto', 'free', 'claude'].includes(body.ai.email_writer) ? { email_writer: body.ai.email_writer } : {}) };
    if (body.booking) { const link = L.str(body.booking.link, 300) || ''; if (link && !/^https:\/\//.test(link)) throw L.bad('booking link must start with https://'); patch.booking = { ...cur.booking, link, label: L.str(body.booking.label, 80) || cur.booking.label }; }
    await saveSettings(patch);
    if (body.sending && body.sending.mode) await remember('fact', `Owner set sending mode to ${patch.sending.mode}${patch.sending.auto_kinds.length ? ' for ' + patch.sending.auto_kinds.join(', ') : ''} on ${today()}.`, { source: 'settings' });
    return settings();
  }, 'admin');
  r.get('/admin/office/approvals', async ({ query }) => store.find(OFFICE, 'approvals', query.status ? { status: { in: String(query.status).split(',') } } : {}, { limit: 200 }), 'admin');
  r.post('/admin/office/approvals/:id/decide', async ({ params, body }) => decide(params.id, body), 'admin');
  r.post('/admin/office/approvals/:id/rate', async ({ params, body }) => rate(params.id, body.rating), 'admin');
  r.get('/admin/office/inbox', async () => store.find(OFFICE, 'office_inbox', { status: 'open' }, { limit: 200 }), 'admin');
  r.patch('/admin/office/inbox/:id', async ({ params, body }) => { const x = await store.update(OFFICE, 'office_inbox', params.id, { status: body.status === 'open' ? 'open' : 'done' }); if (!x) throw L.notFound(); return x; }, 'admin');
  r.get('/admin/office/brain', async ({ query }) => store.find(OFFICE, 'brain', query.all ? {} : { archived: false }, { limit: 1000 }), 'admin');
  r.post('/admin/office/brain', async ({ body }) => { L.need(body, 'text'); const kind = ['rule', 'fact', 'preference', 'lesson'].includes(body.kind) ? body.kind : 'rule'; return remember(kind, body.text, { topic: body.topic, pinned: !!body.pinned, source: 'owner' }); }, 'admin');
  r.patch('/admin/office/brain/:id', async ({ params, body }) => { const x = await store.update(OFFICE, 'brain', params.id, L.pick(body, ['archived', 'pinned', 'text', 'kind'])); if (!x) throw L.notFound(); return x; }, 'admin');
  r.get('/admin/office/trust', async () => trust(), 'admin');
  r.get('/admin/office/runs', async () => store.find(OFFICE, 'office_runs', {}, { limit: 100 }), 'admin');
  r.post('/admin/office/run/:agent', async ({ params }) => runAgent(params.agent, true), 'admin');
  r.get('/admin/office/prospects', async ({ query }) => {
    const rows = await store.find(OFFICE, 'contacts', { tags: { has: 'prospect' }, ...(query.stage ? { stage: query.stage } : {}) }, { order: 'last_activity', limit: 1000 });
    return rows.map(c => ({ ...L.pick(c, ['id', 'company', 'name', 'niche', 'city', 'website', 'email', 'phone', 'stage', 'score', 'fit_reason', 'personal_line', 'needs', 'emails_sent', 'replied', 'client_business', 'last_activity', 'leak_viewed_at', 'calls', 'last_call_at', 'last_call_outcome', 'do_not_call', 'unsubscribed']), leak_url: c.leak && ctx.leakLink ? ctx.leakLink(c.id) + '&preview=1' : null, leak_quotes: c.leak ? (c.leak.quotes || []).length : 0 }));
  }, 'admin');
  r.post('/admin/office/prospects', async ({ body }) => {
    L.need(body, 'company');
    const site = L.str(body.website, 300);
    return store.insert(OFFICE, 'contacts', { company: L.str(body.company, 120), name: L.str(body.name, 120), website: site, website_host: site && /^https?:/.test(site) ? new URL(site).hostname.replace(/^www\./, '') : null, email: L.email(body.email), phone: L.phone(body.phone), niche: L.str(body.niche, 60), city: L.str(body.city, 60), source: 'owner', stage: 'New', tags: ['prospect'], consent: { sms: 'none', email: body.email ? 'owner_provided' : 'none', source: 'owner', at: ctx.now() }, memory: [], last_activity: ctx.now() });
  }, 'admin');
  // Stage moves, replies and offer terms for a prospect (Won triggers onboarding).
  r.patch('/admin/office/prospects/:id', async ({ params, body }) => {
    const c = await store.get(OFFICE, 'contacts', params.id); if (!c) throw L.notFound('prospect not found');
    const patch = L.pick(body, ['stage', 'name', 'email', 'phone', 'offer_terms', 'offer_monthly_cents', 'offer_per_minute_cents', 'offer_free_months', 'offer_setup_cents', 'notes_short']);
    if (body.replied) { patch.replied = ctx.now(); for (const a of await store.find(OFFICE, 'approvals', { contact_id: c.id, status: 'pending', kind: 'followup_email' })) await store.update(OFFICE, 'approvals', a.id, { status: 'cancelled', error: 'they replied' }); }
    if (patch.email !== undefined) patch.email = L.email(patch.email);
    if (patch.phone !== undefined) patch.phone = L.phone(patch.phone);
    const out = await store.update(OFFICE, 'contacts', c.id, patch);
    if (patch.stage && patch.stage !== c.stage) await ctx.event(OFFICE, 'contact.stage', { contact_id: c.id, from: c.stage, to: patch.stage });
    if (body.note) await remember('fact', `${c.company}: ${body.note}`, { topic: 'prospect', source: 'owner' });
    return store.get(OFFICE, 'contacts', c.id).then(x => x || out);
  }, 'admin');

  // Phone outreach: log what happened on a call. "do_not_call" is permanent and keeps them off the call list.
  r.post('/admin/office/prospects/:id/call', async ({ params, body }) => {
    const c = await store.get(OFFICE, 'contacts', params.id); if (!c) throw L.notFound('prospect not found');
    const stages = { no_answer: null, talked: 'Contacted', booked: 'Demo booked', not_interested: 'Lost', do_not_call: 'Lost' };
    if (!Object.hasOwn(stages, body.outcome)) throw L.bad('unknown outcome');
    const patch = { calls: (c.calls || 0) + 1, last_call_at: ctx.now(), last_call_outcome: body.outcome, last_activity: ctx.now() };
    if (stages[body.outcome]) patch.stage = stages[body.outcome];
    if (body.outcome === 'do_not_call') patch.do_not_call = ctx.now();
    // A real conversation or a "no" stops the automatic emails that were waiting.
    if (body.outcome !== 'no_answer') for (const a of await store.find(OFFICE, 'approvals', { contact_id: c.id, status: { in: ['pending', 'approved_waiting'] } })) await store.update(OFFICE, 'approvals', a.id, { status: 'cancelled', error: 'phone outcome: ' + body.outcome });
    await store.update(OFFICE, 'contacts', c.id, patch);
    if (patch.stage && patch.stage !== c.stage) await ctx.event(OFFICE, 'contact.stage', { contact_id: c.id, from: c.stage, to: patch.stage });
    if (body.note) await remember('fact', `${c.company}: ${L.str(body.note, 500)}`, { topic: 'prospect', source: 'owner' });
    return store.get(OFFICE, 'contacts', c.id);
  }, 'admin');

  // Talk to Donna. "remember ..."  saves to her brain. Otherwise she answers from the brain + office numbers.
  r.post('/admin/office/chat', async ({ body }) => {
    L.need(body, 'message');
    const msg = L.str(body.message, 2000);
    const from = body.from === 'jarvis' ? 'jarvis' : 'owner';
    await store.insert(OFFICE, 'office_chat', { role: from, text: msg, seq: seq() });
    let reply, actions;
    const m = msg.match(/^\s*(remember|rule|note)\s*[:,-]?\s*(.+)$/is);
    if (!m && ctx.officeChatAct) ({ reply, actions } = await ctx.officeChatAct(msg, from));
    else if (m) { await remember(m[1].toLowerCase() === 'rule' ? 'rule' : 'preference', m[2], { source: 'owner_chat', pinned: m[1].toLowerCase() === 'rule' }); reply = `Got it. I'll remember: "${L.str(m[2], 200)}"`; }
    else {
      const hist = (await store.find(OFFICE, 'office_chat', {}, { order: 'seq', limit: 12 })).reverse().map(x => `${x.role === 'owner' ? 'Owner' : 'Donna'}: ${x.text}`).join('\n');
      const res = await think('chat', `You are Donna, the AI that runs the Donna.AI office for the owner. Be brief and direct, use short bullets. Use only the data and memory below; say so when you don't know. You cannot send anything without the owner's approval.\nMemory:\n${brainText(await recall(msg, 30))}\nOffice now: ${JSON.stringify(await overview())}`, `${hist}\nOwner: ${msg}\nDonna:`, 700);
      reply = res.ok ? res.text : res.over_budget ? "I've hit today's AI budget. Raise it in Settings or I'll be back tomorrow." : res.not_connected ? 'My AI key is not connected yet, so I can only take notes ("remember: ...") for now.' : 'I could not think that through just now: ' + res.error;
    }
    await store.insert(OFFICE, 'office_chat', { role: 'donna', text: reply, seq: seq(), actions: actions || null });
    return { reply, actions: actions || [] };
  }, 'admin');
  r.get('/admin/office/chat', async () => (await store.find(OFFICE, 'office_chat', {}, { order: 'seq', limit: 60 })).reverse(), 'admin');

  // Public unsubscribe link in every prospect email.
  r.get('/public/donna/unsubscribe', async ({ query }) => {
    const ok = query.c && unsubOk(query.c, query.s);
    if (ok) {
      const c = await store.get(OFFICE, 'contacts', query.c);
      if (c) { await store.update(OFFICE, 'contacts', c.id, { unsubscribed: ctx.now(), consent: { ...(c.consent || {}), opted_out: true, opted_out_at: ctx.now() } }); if (c.email) await store.insert(OFFICE, 'suppressions', { email: c.email.toLowerCase(), at: ctx.now() }); for (const a of await store.find(OFFICE, 'approvals', { contact_id: c.id, status: 'pending' })) await store.update(OFFICE, 'approvals', a.id, { status: 'cancelled', error: 'unsubscribed' }); }
    }
    return { __raw: true, headers: { 'content-type': 'text/html; charset=utf-8' }, body: `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><body style="font-family:system-ui;background:#0b0b0b;color:#eee;display:grid;place-items:center;height:90vh"><p>${ok ? "You're unsubscribed. You won't get any more emails from Donna.AI." : 'That link is not valid.'}</p>` };
  }, 'public');

  return { tick, runAgent, decide, trust, settings, overview, onboard, RUN };
};
