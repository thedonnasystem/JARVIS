'use strict';
// CRM: customers/leads (one record per person), pipeline stage, notes, tasks, AI memory facts, full timeline.
// Calls, texts, forms, DMs and bookings all land here through ctx.upsertContact.
module.exports = (r, ctx) => {
  const { store, L } = ctx;
  const FIELDS = ['name', 'company', 'notes_short', 'source', 'value_cents', 'address', 'birthday'];

  // CASL consent: express (they opted in), implied (inquiry or purchase; expires), none. STOP always wins.
  function consentFrom(source) {
    if (['form', 'website', 'apply'].includes(source)) return { sms: 'express', source, at: ctx.now() };
    if (['call', 'sms', 'social', 'booking', 'order'].includes(source)) return { sms: 'implied', source, at: ctx.now() };
    return { sms: 'none', source: source || 'manual', at: ctx.now() };
  }
  // implied consent from an inquiry lasts 6 months, from a purchase/booking 2 years (CASL)
  ctx.canMarket = (c) => {
    const k = c && c.consent; if (!k || k.opted_out) return false;
    if (k.sms === 'express') return true;
    if (k.sms !== 'implied') return false;
    const months = ['booking', 'order'].includes(k.source) || c.customer ? 24 : 6;
    return (Date.parse(ctx.now()) - Date.parse(k.at)) < months * 30.4 * 864e5;
  };
  // transactional messages (confirmations, "your order is ready", replies) only need the person not to have opted out
  ctx.canMessage = (c) => !!(c && c.phone && !(c.consent && c.consent.opted_out));

  async function findBy(tenant, { phone, email, social_id }) {
    if (phone) { const [c] = await store.find(tenant, 'contacts', { phone }); if (c) return c; }
    if (email) { const [c] = await store.find(tenant, 'contacts', { email }); if (c) return c; }
    if (social_id) { const [c] = await store.find(tenant, 'contacts', { social_id }); if (c) return c; }
    return null;
  }
  ctx.findContact = findBy;

  // Create or enrich a contact. Never overwrites a name the owner typed with a guess.
  ctx.upsertContact = async (tenant, input = {}) => {
    const phone = L.phone(input.phone), email = L.email(input.email), social_id = L.str(input.social_id, 120);
    if (!phone && !email && !social_id) throw L.bad('a contact needs a phone, email or social id');
    let c = await findBy(tenant, { phone, email, social_id });
    if (c) {
      const patch = {};
      if (!c.name && input.name) patch.name = L.str(input.name, 120);
      if (!c.phone && phone) patch.phone = phone;
      if (!c.email && email) patch.email = email;
      if (!c.social_id && social_id) patch.social_id = social_id;
      if (input.tags) patch.tags = [...new Set([...(c.tags || []), ...input.tags])];
      if (input.customer && !c.customer) patch.customer = true;
      if (input.source && (!c.consent || c.consent.sms === 'none') && !(c.consent && c.consent.opted_out)) patch.consent = consentFrom(input.source);
      patch.last_activity = ctx.now();
      return { contact: Object.keys(patch).length ? await store.update(tenant, 'contacts', c.id, patch) : c, created: false };
    }
    const b = await ctx.settings(tenant);
    c = await store.insert(tenant, 'contacts', {
      name: L.str(input.name, 120), phone, email, social_id, source: input.source || 'manual',
      stage: input.stage || (b && b.pipeline && b.pipeline[0]) || 'New', tags: input.tags || [], customer: !!input.customer,
      consent: consentFrom(input.source), value_cents: L.money(input.value_cents), last_activity: ctx.now(), memory: [],
    });
    await ctx.event(tenant, 'contact.created', { contact_id: c.id, source: c.source });
    if (!input.no_lead_event) await ctx.event(tenant, 'lead.new', { contact_id: c.id, source: c.source });
    return { contact: c, created: true };
  };

  ctx.remember = async (tenant, contactId, fact) => {
    const c = await store.get(tenant, 'contacts', contactId); if (!c || !fact) return;
    const memory = [...(c.memory || []), { fact: L.str(fact, 300), at: ctx.now() }].slice(-50);
    await store.update(tenant, 'contacts', contactId, { memory });
  };

  // ---- contacts ------------------------------------------------------------------------------
  r.get('/b/:biz/contacts', async ({ params, query }) => {
    const filter = {}; if (query.stage) filter.stage = query.stage; if (query.tag) filter.tags = { has: query.tag }; if (query.customer) filter.customer = query.customer === 'true';
    let rows = await store.find(params.biz, 'contacts', filter, { order: 'last_activity', limit: Math.min(+query.limit || 200, 500) });
    if (query.q) { const q = query.q.toLowerCase(); rows = rows.filter(c => [c.name, c.phone, c.email, c.company].some(v => v && String(v).toLowerCase().includes(q))); }
    return rows;
  });
  r.post('/b/:biz/contacts', async ({ params, body }) => {
    await ctx.requireFeature(params.biz, 'crm');
    const { contact, created } = await ctx.upsertContact(params.biz, { ...body, source: body.source || 'manual' });
    const extra = L.pick(body, FIELDS); if (extra.value_cents !== undefined) extra.value_cents = L.money(extra.value_cents);
    const c = Object.keys(extra).length ? await store.update(params.biz, 'contacts', contact.id, extra) : contact;
    return { ...c, created };
  });
  r.get('/b/:biz/contacts/:id', async ({ params }) => {
    const c = await store.get(params.biz, 'contacts', params.id); if (!c) throw L.notFound('contact not found');
    const [timeline, notes, tasks] = await Promise.all([
      store.find(params.biz, 'events', { contact_id: c.id }, { limit: 100 }),
      store.find(params.biz, 'notes', { contact_id: c.id }),
      store.find(params.biz, 'tasks', { contact_id: c.id }),
    ]);
    return { ...c, timeline, notes, tasks };
  });
  r.patch('/b/:biz/contacts/:id', async ({ params, body }) => {
    const c = await store.get(params.biz, 'contacts', params.id); if (!c) throw L.notFound('contact not found');
    const patch = L.pick(body, [...FIELDS, 'stage', 'tags', 'customer']);
    if (body.phone !== undefined) patch.phone = L.phone(body.phone);
    if (body.email !== undefined) patch.email = L.email(body.email);
    if (patch.value_cents !== undefined) patch.value_cents = L.money(patch.value_cents);
    if (body.opted_out === true) patch.consent = { ...(c.consent || {}), opted_out: true, opted_out_at: ctx.now() };
    if (body.consent === 'express') patch.consent = { sms: 'express', source: 'owner_recorded', at: ctx.now() };
    const out = await store.update(params.biz, 'contacts', c.id, patch);
    if (patch.stage && patch.stage !== c.stage) await ctx.event(params.biz, 'contact.stage', { contact_id: c.id, from: c.stage, to: patch.stage });
    return out;
  });
  r.del('/b/:biz/contacts/:id', async ({ params }) => {
    // Privacy request: remove the person and their messages/notes (PIPEDA). Keeps an anonymous deletion record.
    const c = await store.get(params.biz, 'contacts', params.id); if (!c) throw L.notFound('contact not found');
    for (const col of ['notes', 'tasks', 'messages', 'events']) for (const x of await store.find(params.biz, col, { contact_id: c.id }, { limit: 5000 })) await store.remove(params.biz, col, x.id);
    await store.remove(params.biz, 'contacts', c.id);
    await store.insert(params.biz, 'deletions', { contact_id: c.id, at: ctx.now() });
    return { deleted: true };
  });
  r.post('/b/:biz/contacts/:id/memory', async ({ params, body }) => { L.need(body, 'fact'); await ctx.remember(params.biz, params.id, body.fact); return store.get(params.biz, 'contacts', params.id); });

  // ---- pipeline board ------------------------------------------------------------------------
  r.get('/b/:biz/pipeline', async ({ params }) => {
    const b = await ctx.settings(params.biz);
    const rows = await store.find(params.biz, 'contacts', { customer: false }, { limit: 500 });
    return (b.pipeline || []).map(stage => {
      const items = rows.filter(c => c.stage === stage);
      return { stage, count: items.length, value_cents: items.reduce((s, c) => s + (c.value_cents || 0), 0), contacts: items.slice(0, 50) };
    });
  });

  // ---- notes and tasks -----------------------------------------------------------------------
  r.post('/b/:biz/notes', async ({ params, body }) => {
    L.need(body, 'text');
    const n = await store.insert(params.biz, 'notes', { contact_id: body.contact_id || null, text: L.str(body.text, 4000), by: body.by || 'owner' });
    if (body.contact_id) await ctx.event(params.biz, 'note.added', { contact_id: body.contact_id, note_id: n.id });
    return n;
  });
  r.get('/b/:biz/tasks', async ({ params, query }) => store.find(params.biz, 'tasks', query.done ? { done: query.done === 'true' } : {}, { order: 'due_at', asc: true }));
  r.post('/b/:biz/tasks', async ({ params, body }) => {
    L.need(body, 'title');
    return store.insert(params.biz, 'tasks', { title: L.str(body.title, 200), contact_id: body.contact_id || null, due_at: body.due_at || null, done: false, by: body.by || 'owner' });
  });
  r.patch('/b/:biz/tasks/:id', async ({ params, body }) => {
    const t = await store.update(params.biz, 'tasks', params.id, L.pick(body, ['title', 'due_at', 'done']));
    if (!t) throw L.notFound('task not found'); return t;
  });

  // ---- activity feed -------------------------------------------------------------------------
  r.get('/b/:biz/activity', async ({ params, query }) => store.find(params.biz, 'events', {}, { limit: Math.min(+query.limit || 50, 200) }));

  // ---- CSV import of past customers (for campaigns: marked implied consent from purchase) -----
  r.post('/b/:biz/contacts/import', async ({ params, body }) => {
    await ctx.requireFeature(params.biz, 'crm');
    const rows = Array.isArray(body.rows) ? body.rows.slice(0, 2000) : [];
    let created = 0, updated = 0, skipped = 0;
    for (const row of rows) {
      try {
        // CASL: implied consent from a purchase runs from the purchase date, so only count it when that date is known
        const bought = row.past_customer && row.last_purchase_at && !isNaN(Date.parse(row.last_purchase_at));
        const res = await ctx.upsertContact(params.biz, { ...row, source: bought ? 'order' : 'import', customer: !!row.past_customer, no_lead_event: true });
        if (res.created && bought) await store.update(params.biz, 'contacts', res.contact.id, { consent: { sms: 'implied', source: 'order', at: new Date(row.last_purchase_at).toISOString() } });
        res.created ? created++ : updated++;
      } catch { skipped++; }
    }
    return { created, updated, skipped };
  });
};
