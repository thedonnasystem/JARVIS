'use strict';
// Texts: one conversation per contact, outbound through Twilio, inbound webhook with STOP/START/HELP handling.
// Marketing texts carry the business name, its mailing address and "Reply STOP" (CASL). Transactional ones don't need to.
module.exports = (r, ctx) => {
  const { store, L } = ctx;
  const STOP = /^\s*(stop|stopall|unsubscribe|cancel|end|quit|arret|arrêt)\s*$/i;
  const START = /^\s*(start|unstop|yes)\s*$/i;
  const HELP = /^\s*(help|info|aide)\s*$/i;

  // kind: 'transactional' (confirmations, replies, ready texts) or 'marketing' (campaigns, promos)
  ctx.sendSms = async (tenant, contact, text, { kind = 'transactional', by = 'donna', meta = {} } = {}) => {
    if (!contact || !contact.phone) return { ok: false, error: 'contact has no phone' };
    if (!ctx.canMessage(contact)) return { ok: false, error: 'contact opted out' };
    const b = await ctx.settings(tenant);
    let body = String(text).slice(0, 1200);
    if (kind === 'marketing') {
      if (!ctx.canMarket(contact)) return { ok: false, error: 'no marketing consent' };
      if (!b.address) return { ok: false, error: 'business mailing address missing (required for marketing texts)' };
      body += `\n${b.name}, ${b.address}. Reply STOP to opt out.`;
    }
    const res = await ctx.integrations.sms(tenant, contact.phone, body);
    const msg = await store.insert(tenant, 'messages', {
      contact_id: contact.id, channel: 'sms', direction: 'out', body, kind, by,
      status: res.ok ? 'sent' : res.not_connected ? 'not_connected' : 'failed', provider_id: res.provider_id || null, error: res.ok ? null : (res.error || null), ...meta,
    });
    await ctx.event(tenant, 'message.out', { contact_id: contact.id, message_id: msg.id, channel: 'sms', status: msg.status });
    return { ok: !!res.ok, not_connected: !!res.not_connected, message: msg };
  };

  // ---- app endpoints ------------------------------------------------------------------------
  r.get('/b/:biz/conversations', async ({ params }) => {
    const msgs = await store.find(params.biz, 'messages', {}, { limit: 500 });
    const by = new Map();
    for (const m of msgs) if (!by.has(m.contact_id)) by.set(m.contact_id, m);
    const out = [];
    for (const [cid, last] of by) { const c = await store.get(params.biz, 'contacts', cid); if (c) out.push({ contact: { id: c.id, name: c.name, phone: c.phone }, last, unread: msgs.filter(m => m.contact_id === cid && m.direction === 'in' && !m.read).length }); }
    return out;
  });
  r.get('/b/:biz/conversations/:contactId', async ({ params }) => {
    const msgs = await store.find(params.biz, 'messages', { contact_id: params.contactId }, { asc: true, limit: 500 });
    for (const m of msgs) if (m.direction === 'in' && !m.read) await store.update(params.biz, 'messages', m.id, { read: true });
    return msgs;
  });
  r.post('/b/:biz/conversations/:contactId', async ({ params, body }) => {
    L.need(body, 'text');
    const c = await store.get(params.biz, 'contacts', params.contactId); if (!c) throw L.notFound('contact not found');
    const res = await ctx.sendSms(params.biz, c, L.str(body.text, 1200), { by: 'owner' });
    if (!res.ok && !res.not_connected) throw L.bad(res.error || 'not sent');
    return res;
  });
  r.get('/b/:biz/templates', async ({ params }) => store.find(params.biz, 'templates', {}, { order: 'name', asc: true }));
  r.post('/b/:biz/templates', async ({ params, body }) => { L.need(body, 'name', 'text'); return store.insert(params.biz, 'templates', { name: L.str(body.name, 80), text: L.str(body.text, 1000) }); });

  // ---- Twilio inbound webhook ---------------------------------------------------------------
  r.post('/hooks/twilio/:biz/sms', async ({ params, body, req, url }) => {
    const biz = params.biz; const b = await ctx.settings(biz); if (!b) throw L.notFound();
    const c = await ctx.integrations.creds(biz, 'twilio');
    if (!c.auth_token) throw new L.HttpError(503, 'twilio not connected');
    const fullUrl = (ctx.env.PUBLIC_URL || ('https://' + req.headers.host)).replace(/\/+$/, '') + url.pathname + url.search;
    if (!L.eq(L.twilioSig(c.auth_token, fullUrl, body), req.headers['x-twilio-signature'] || '')) throw new L.HttpError(403, 'bad signature');
    const from = L.phone(body.From), text = L.str(body.Body, 1600) || '';
    if (!from) return twiml('');
    const { contact } = await ctx.upsertContact(biz, { phone: from, source: 'sms' });
    await store.insert(biz, 'messages', { contact_id: contact.id, channel: 'sms', direction: 'in', body: text, provider_id: body.MessageSid || null, read: false });
    if (STOP.test(text)) {
      await store.update(biz, 'contacts', contact.id, { consent: { ...(contact.consent || {}), opted_out: true, opted_out_at: ctx.now() } });
      await ctx.event(biz, 'contact.opted_out', { contact_id: contact.id });
      return twiml(`You're unsubscribed from ${b.name} texts. Reply START to resubscribe.`);
    }
    if (START.test(text) && contact.consent && contact.consent.opted_out) {
      await store.update(biz, 'contacts', contact.id, { consent: { sms: 'express', source: 'start_reply', at: ctx.now() } });
      return twiml(`You're resubscribed to ${b.name} texts.`);
    }
    if (HELP.test(text)) return twiml(`${b.name}${b.phone ? ' ' + b.phone : ''}. Reply STOP to opt out.`);
    await ctx.event(biz, 'message.in', { contact_id: contact.id, channel: 'sms', text: text.slice(0, 300) });
    return twiml('');
  }, 'hook');

  function twiml(msg) {
    const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return { __raw: true, body: `<?xml version="1.0" encoding="UTF-8"?><Response>${msg ? `<Message>${esc(msg)}</Message>` : ''}</Response>`, headers: { 'content-type': 'text/xml' } };
  }
};
