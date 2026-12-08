'use strict';
// Facebook Messenger + Instagram DMs: webhook verification, inbound messages -> contact + conversation,
// Donna's automatic reply (when the AI is connected and auto-reply is on), owner replies from the app.
module.exports = (r, ctx) => {
  const { store, L } = ctx;

  r.get('/hooks/meta/:biz', async ({ params, query }) => {
    const c = await ctx.integrations.creds(params.biz, 'meta');
    if (query['hub.mode'] === 'subscribe' && c.verify_token && L.eq(query['hub.verify_token'] || '', c.verify_token)) return { __raw: true, body: String(query['hub.challenge'] || '') };
    throw new L.HttpError(403, 'verification failed');
  }, 'hook');

  r.post('/hooks/meta/:biz', async ({ params, body, raw, req }) => {
    const biz = params.biz; if (!(await ctx.settings(biz))) throw L.notFound();
    const c = await ctx.integrations.creds(biz, 'meta');
    if (!c.app_secret) throw new L.HttpError(503, 'meta not connected');
    if (!L.metaSigOk(c.app_secret, raw, req.headers['x-hub-signature-256'])) throw new L.HttpError(403, 'bad signature');
    if (!(await ctx.featureOn(biz, 'social'))) return { ok: true, ignored: 'social inbox is off' };
    const channel = body.object === 'instagram' ? 'instagram' : 'messenger';
    for (const entry of body.entry || []) for (const m of entry.messaging || []) {
      if (!m.message || m.message.is_echo || !m.sender) continue;
      const text = L.str(m.message.text, 2000) || '[attachment]';
      const { contact } = await ctx.upsertContact(biz, { social_id: `${channel}:${m.sender.id}`, source: 'social', tags: [channel] });
      const [dup] = m.message.mid ? await store.find(biz, 'messages', { provider_id: m.message.mid }) : [];
      if (dup) continue;
      await store.insert(biz, 'messages', { contact_id: contact.id, channel, direction: 'in', body: text, provider_id: m.message.mid || null, read: false });
      await ctx.event(biz, 'message.in', { contact_id: contact.id, channel, text: text.slice(0, 300) });
      await autoReply(biz, contact, channel, m.sender.id, text);
    }
    return { ok: true };
  }, 'hook');

  // One webhook for Donna's Meta app: route each entry to the business whose connected page/IG id matches.
  r.get('/hooks/meta', async ({ query }) => {
    const v = ctx.env.META_VERIFY_TOKEN;
    if (query['hub.mode'] === 'subscribe' && v && L.eq(query['hub.verify_token'] || '', v)) return { __raw: true, body: String(query['hub.challenge'] || '') };
    throw new L.HttpError(403, 'verification failed');
  }, 'hook');
  r.post('/hooks/meta', async ({ body, raw, req }) => {
    const secret = ctx.env.META_APP_SECRET; if (!secret) throw new L.HttpError(503, 'meta app not configured');
    if (!L.metaSigOk(secret, raw, req.headers['x-hub-signature-256'])) throw new L.HttpError(403, 'bad signature');
    const owners = {};
    for (const t of await store.tenants()) { const [i] = await store.find(t, 'integrations', { name: 'meta' }); if (i && i.config && i.config.page_id) owners[String(i.config.page_id)] = t; }
    let routed = 0;
    for (const entry of body.entry || []) {
      const biz = owners[String(entry.id)]; if (!biz || !(await ctx.featureOn(biz, 'social'))) continue;
      const channel = body.object === 'instagram' ? 'instagram' : 'messenger';
      for (const m of entry.messaging || []) {
        if (!m.message || m.message.is_echo || !m.sender) continue;
        const text = L.str(m.message.text, 2000) || '[attachment]';
        const { contact } = await ctx.upsertContact(biz, { social_id: `${channel}:${m.sender.id}`, source: 'social', tags: [channel] });
        const [dup] = m.message.mid ? await store.find(biz, 'messages', { provider_id: m.message.mid }) : [];
        if (dup) continue;
        await store.insert(biz, 'messages', { contact_id: contact.id, channel, direction: 'in', body: text, provider_id: m.message.mid || null, read: false });
        await ctx.event(biz, 'message.in', { contact_id: contact.id, channel, text: text.slice(0, 300) });
        await autoReply(biz, contact, channel, m.sender.id, text); routed++;
      }
    }
    return { ok: true, routed };
  }, 'hook');

  async function autoReply(biz, contact, channel, recipient, text) {
    const [s] = await store.find(biz, 'social_settings', {});
    if (s && s.auto_reply === false) return;
    const answer = await ctx.draftReply(biz, contact, text, channel);
    if (!answer) return;
    const res = await ctx.integrations.metaReply(biz, recipient, answer);
    await store.insert(biz, 'messages', { contact_id: contact.id, channel, direction: 'out', body: answer, by: 'donna', status: res.ok ? 'sent' : res.not_connected ? 'not_connected' : 'failed', error: res.ok ? null : res.error || null });
  }

  r.get('/b/:biz/social', async ({ params }) => { const [s] = await store.find(params.biz, 'social_settings', {}); return s || { auto_reply: true }; });
  r.patch('/b/:biz/social', async ({ params, body }) => {
    const [s] = await store.find(params.biz, 'social_settings', {}); const p = { auto_reply: body.auto_reply !== false };
    return s ? store.update(params.biz, 'social_settings', s.id, p) : store.insert(params.biz, 'social_settings', p);
  });
  r.post('/b/:biz/social/:contactId/reply', async ({ params, body }) => {
    L.need(body, 'text');
    const c = await store.get(params.biz, 'contacts', params.contactId); if (!c || !c.social_id) throw L.notFound('no social conversation');
    const [channel, id] = c.social_id.split(':');
    const res = await ctx.integrations.metaReply(params.biz, id, L.str(body.text, 2000));
    return store.insert(params.biz, 'messages', { contact_id: c.id, channel, direction: 'out', body: L.str(body.text, 2000), by: 'owner', status: res.ok ? 'sent' : res.not_connected ? 'not_connected' : 'failed', error: res.ok ? null : res.error || null });
  });
};
