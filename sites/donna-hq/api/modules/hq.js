'use strict';
// Donna HQ (admin): every client business at a glance (plan, monthly revenue, minutes, cost, margin, alerts),
// upsell requests, overdue invoices. Plus the public website lead form, and Donna's own business as tenant #1.
module.exports = (r, ctx) => {
  const { store, L, S } = ctx;

  r.get('/admin/hq', async () => {
    const period = ctx.now().slice(0, 7);
    const businesses = await store.find(S.SYSTEM, 'businesses', {}, { order: 'name', asc: true });
    const plans = await store.find(S.SYSTEM, 'plans', {});
    const invoices = await store.find(S.SYSTEM, 'invoices', {}, { limit: 2000 });
    const costPer = L.num(ctx.env.DONNA_COST_PER_MIN_CENTS, 14);
    const rows = [];
    for (const b of businesses) {
      const p = plans.find(x => x.business === b.id);
      const minutes = (await store.find(b.id, 'usage', { period, kind: 'call_minutes' }, { limit: 100000 })).reduce((s, u) => s + u.qty, 0);
      const inFree = p && ((y => (y.getUTCFullYear() - +p.start_date.slice(0, 4)) * 12 + y.getUTCMonth() + 1 - +p.start_date.slice(5, 7))(new Date(ctx.now()))) < (p.free_months || 0);
      const monthly = p && p.status === 'active' && !inFree ? p.monthly_cents + Math.max(0, minutes - (p.included_minutes || 0)) * (p.per_minute_cents || 0) : 0;
      const rs = await ctx.receptionistSettings(b.id);
      const integ = await ctx.integrations.status(b.id);
      const alerts = [];
      if (b.features && b.features.receptionist && rs.on === false) alerts.push('receptionist switched off');
      if (b.features && b.features.receptionist && !integ.find(i => i.name === 'retell').connected) alerts.push('phone line not connected');
      if (!integ.find(i => i.name === 'twilio').connected) alerts.push('texting not connected');
      if (!b.address) alerts.push('mailing address missing');
      const overdue = invoices.filter(i => i.business === b.id && i.status === 'open' && i.overdue_flagged);
      if (overdue.length) alerts.push(`${overdue.length} overdue invoice(s)`);
      const contacts = await store.find(b.id, 'contacts', {}, { limit: 100000 });
      rows.push({ id: b.id, name: b.name, status: b.status, plan: p ? L.pick(p, ['monthly_cents', 'per_minute_cents', 'free_months', 'min_months', 'start_date', 'card_on_file']) : null,
        in_free_month: !!inFree, minutes_this_month: minutes, revenue_this_month_cents: monthly, cost_this_month_cents: minutes * costPer, margin_cents: monthly - minutes * costPer,
        contacts: contacts.length, features_on: Object.entries(b.features || {}).filter(([, v]) => v).map(([k]) => k), alerts });
    }
    const paying = rows.filter(x => x.revenue_this_month_cents > 0);
    return {
      period, businesses: rows.length, paying: paying.length,
      mrr_cents: rows.reduce((s, x) => s + x.revenue_this_month_cents, 0), cost_cents: rows.reduce((s, x) => s + x.cost_this_month_cents, 0),
      open_invoices_cents: invoices.filter(i => i.status === 'open').reduce((s, i) => s + i.total_cents, 0),
      overdue: invoices.filter(i => i.status === 'open' && i.overdue_flagged).map(i => L.pick(i, ['id', 'business', 'period', 'total_cents', 'due_date'])),
      upsell_requests: await store.find(S.SYSTEM, 'upsell_requests', { status: 'new' }),
      clients: rows,
    };
  }, 'admin');
  r.patch('/admin/upsell-requests/:id', async ({ params, body }) => { const x = await store.update(S.SYSTEM, 'upsell_requests', params.id, { status: L.str(body.status, 20) || 'done' }); if (!x) throw L.notFound(); return x; }, 'admin');
  // Launch checklist: everything Donna needs to run for real, in order, with where each thing is set.
  r.get('/admin/launch', async () => {
    const I = n => ctx.integrations.connected('donna', n).then(Boolean);
    const o = ctx.officeSettings ? await ctx.officeSettings() : { sender: {}, targets: { niches: [] } };
    const st = ctx.mod.studio ? await ctx.mod.studio.settings() : { persona: {} };
    const items = [
      ['Database (keeps all data)', store.kind === 'supabase', 'Merge PR #68 + run the DB release, then Railway: DONNA_SUPABASE_URL + DONNA_SUPABASE_KEY'],
      ['App key (locks client keys)', !!L.appKey(ctx.env), 'Railway: DONNA_APP_KEY = any 40+ random characters'],
      ['Donna\'s brain (AI)', await I('anthropic'), 'Railway: ANTHROPIC_API_KEY'],
      ['Email sending', await I('resend'), 'Railway: RESEND_API_KEY + MAIL_FROM'],
      ['Mailing address (P.O. box)', !!o.sender.address, 'HQ > Donna > Settings'],
      ['Target niches', (o.targets.niches || []).length > 0, 'HQ > Donna > Settings'],
      ['Website form -> leads', await I('netlify'), 'Netlify: Forms > notifications > outgoing webhook to /api/hooks/netlify/donna with a secret; Railway: NETLIFY_FORM_SECRET'],
      ['Donna\'s base photos (3-6)', (st.persona.base_media_ids || []).length >= 3, 'HQ > Content > Donna\'s look'],
      ['Donna\'s voice', st.persona.voice && st.persona.voice.provider === 'elevenlabs' ? await I('elevenlabs') : !!st.persona.voice, 'HQ > Content (ElevenLabs: ELEVENLABS_API_KEY)'],
      ['Everyday videos (HeyGen)', await I('heygen'), 'HeyGen API key -> Railway: HEYGEN_API_KEY'],
      ['Hero videos (fal.ai: Veo 3.1 + Sync)', await I('fal'), 'fal.ai API key -> Railway: FAL_KEY'],
      ['New scene per video (Seedream, Dreamina\'s model)', await I('byteplus'), 'BytePlus ModelArk API key -> Railway: ARK_API_KEY (and ARK_IMAGE_MODEL if not Seedream 4.5)'],
      ['Backup video studio (GPU worker, optional)', await I('studio'), 'Start the Kaggle worker; Railway: COMFYUI_SELFHOST_URL + COMFYUI_SELFHOST_TOKEN'],
      ['Facebook + Instagram', await I('meta'), 'Railway: META_PAGE_TOKEN + META_PAGE_ID + META_IG_USER_ID'],
      ['YouTube', await I('youtube'), 'Railway: YOUTUBE_CLIENT_ID / SECRET / REFRESH_TOKEN'],
      ['TikTok', await I('tiktok'), 'Railway: TIKTOK_ACCESS_TOKEN'],
      ['Admin token (Jarvis access)', !!ctx.env.DONNA_ADMIN_TOKEN, 'Railway: DONNA_ADMIN_TOKEN = any 40+ random characters'],
      ['Donna can message you (Telegram)', !!(ctx.env.TELEGRAM_BOT_TOKEN && ctx.env.DONNA_OWNER_CHAT_ID), 'Send Jarvis /railway again: he copies his bot token + your chat id to Donna'],
      ['Booking link (free AI consultation)', !!(o.booking && o.booking.link), 'Cal.com: make a 20-min event, paste its link in HQ > Donna > Settings'],
      ['Bookings land in HQ (Cal.com webhook)', !!ctx.env.CALCOM_WEBHOOK_SECRET, 'Cal.com: Settings > Developer > Webhooks > /api/hooks/calcom with a secret; Jarvis: /setkey CALCOM_WEBHOOK_SECRET'],
      ['Reads replies to her emails', !!ctx.env.INBOUND_EMAIL_SECRET, 'Jarvis: /setkey INBOUND_EMAIL_SECRET <any long random text>; then forward replies to /api/hooks/inbound-email/<that text> (Resend inbound, Make or Zapier)'],
    ].map(([label, done, how]) => ({ label, done: !!done, how }));
    return { ready: items.filter(i => i.done).length, total: items.length, items };
  }, 'admin');
  r.get('/admin/health', async () => ({ store: store.kind, app_key: !!L.appKey(ctx.env), admin_token: !!ctx.env.DONNA_ADMIN_TOKEN, platform: Object.fromEntries((await ctx.integrations.status(S.SYSTEM)).map(i => [i.name, i.connected])) }), 'admin');
  r.post('/admin/tick', async () => ctx.runTick(), 'admin');

  // Public website form (any business with the CRM on): name + phone/email + message -> contact + lead + speed-to-lead.
  r.post('/public/:biz/lead', async ({ params, body }) => {
    const b = await ctx.settings(params.biz); if (!b || !b.features || !b.features.crm) throw L.notFound();
    if (body.website_url) return { ok: true };            // honeypot
    if (!L.phone(body.phone) && !L.email(body.email)) throw L.bad('phone or email required');
    if (body.consent !== true && body.consent !== 'true' && body.consent !== 'on') throw L.bad('consent to be contacted is required');
    const tags = ['website']; if (body.utm_source && /facebook|instagram|meta|fb|ig/i.test(body.utm_source)) tags.push('ads');
    const { contact } = await ctx.upsertContact(params.biz, { name: body.name, phone: body.phone, email: body.email, source: 'form', tags });
    if (body.message) await store.insert(params.biz, 'notes', { contact_id: contact.id, text: L.str(body.message, 2000), by: 'website form' });
    return { ok: true };
  }, 'public');

  // Netlify website form -> lead. Netlify "Outgoing webhook" notification, signed with a JWS secret (HS256 JWT whose
  // sha256 claim is the body hash). Inquiry = implied consent; the unticked marketing box = express consent.
  function jwsOk(secret, raw, token) {
    const [h, p, s] = String(token || '').split('.'); if (!h || !p || !s) return false;
    const want = require('crypto').createHmac('sha256', secret).update(h + '.' + p).digest('base64url');
    if (!L.eq(want, s)) return false;
    try { const claims = JSON.parse(Buffer.from(p, 'base64url').toString()); return claims.iss === 'netlify' && claims.sha256 === require('crypto').createHash('sha256').update(raw).digest('hex'); } catch { return false; }
  }
  r.post('/hooks/netlify/:biz', async ({ params, body, raw, req }) => {
    const b = await ctx.settings(params.biz); if (!b) throw L.notFound();
    const c = await ctx.integrations.creds(params.biz, 'netlify');
    if (!c.webhook_secret) throw new L.HttpError(503, 'netlify not connected');
    if (!jwsOk(c.webhook_secret, raw, req.headers['x-webhook-signature'])) throw new L.HttpError(403, 'bad signature');
    const d = body.data || {};
    if (d['bot-field']) return { ok: true };
    if (!L.phone(d.phone) && !L.email(d.email)) return { ok: true, ignored: 'no phone or email' };
    const express = String(d.marketing_consent || '').toLowerCase() === 'yes';
    const { contact } = await ctx.upsertContact(params.biz, { name: d.name, phone: d.phone, email: d.email, source: 'form', tags: ['website'] });
    const patch = { company: L.str(d.business, 160) || contact.company || null, inquiry: L.str(d.message, 2000) || null,
      consent: { ...(contact.consent || {}), sms: express ? 'express' : 'implied', email: express ? 'express' : 'inquiry', source: 'website form' + (d.consent_version ? ' v' + d.consent_version : ''), at: ctx.now() } };
    if (params.biz === 'donna') Object.assign(patch, { tags: [...new Set([...(contact.tags || []), 'prospect', 'inbound'])], inbound: true, qualified_at: ctx.now(), score: 90, fit_reason: 'They contacted us through the website', stage: contact.stage || 'New' });
    await store.update(params.biz, 'contacts', contact.id, patch);
    if (d.message) await store.insert(params.biz, 'notes', { contact_id: contact.id, text: L.str(d.message, 2000), by: 'website form' });
    if (params.biz === 'donna') await store.insert('donna', 'office_inbox', { kind: 'inquiry', title: `New website inquiry: ${d.name || d.business || d.email || d.phone}`, detail: L.str(d.message, 300) || '', ref: contact.id, status: 'open', urgent: true });
    return { ok: true };
  }, 'hook');

  // Donna's own business is the first tenant: her own leads, calls and bookings run on the same system she sells.
  ctx.ensureDonna = async () => {
    if (await ctx.settings('donna')) return false;
    await ctx.createBusiness({ id: 'donna', name: 'Donna.AI', industry: 'AI receptionist and automation agency', email: 'thedonnasystem@gmail.com', timezone: 'America/Toronto',
      features: { receptionist: true, crm: true, followups: true, campaigns: true, reviews: false, orders: false, social: true, ads: true, recruiting: true, outbound: true },
      pipeline: ['New', 'Contacted', 'Demo booked', 'Offer sent', 'Won', 'Lost'], status: 'internal',
      about: 'Donna answers every call, books appointments and follows up with every lead, 24/7, for local service businesses.' });
    return true;
  };
};
