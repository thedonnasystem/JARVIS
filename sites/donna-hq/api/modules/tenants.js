'use strict';
// Businesses (tenants), their settings, feature switches (each off feature shows as an upsell), app tokens, integrations.
module.exports = (r, ctx) => {
  const { store, L, S } = ctx;

  const FEATURES = {
    receptionist: { label: 'AI receptionist', pitch: 'Donna answers every call 24/7, books, takes orders and transfers to you.' },
    crm:          { label: 'Customer CRM', pitch: 'Every caller, text and form becomes a customer record with full history and AI memory.' },
    followups:    { label: 'Automatic follow-ups', pitch: 'Speed-to-lead texts and calls, missed-call text-back, follow-up sequences.' },
    campaigns:    { label: 'Text campaigns', pitch: 'Send offers to past customers who agreed to hear from you.' },
    reviews:      { label: 'Review requests', pitch: 'A text after every visit that sends happy customers to your review page.' },
    orders:       { label: 'Phone orders', pitch: 'Donna takes orders by phone and texts the customer when it is ready.' },
    social:       { label: 'Facebook + Instagram inbox', pitch: 'Donna answers DMs and turns them into leads and bookings.' },
    ads:          { label: 'Ads report', pitch: 'Your Meta ad results in plain numbers: spend, leads, cost per lead.' },
    recruiting:   { label: 'Recruiting funnel', pitch: 'Job posts, applicants and interview booking in one pipeline.' },
    outbound:     { label: 'Outbound AI calls', pitch: 'Donna calls new leads within a minute to qualify and book them.' },
  };
  const DEFAULT_ON = ['receptionist', 'crm'];
  const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  const slug = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

  function cleanHours(h) {
    if (!h || typeof h !== 'object') return undefined;
    const out = {};
    for (const d of DAYS) {
      const v = h[d]; if (!Array.isArray(v)) { out[d] = []; continue; }
      out[d] = v.filter(x => Array.isArray(x) && /^\d\d:\d\d$/.test(x[0]) && /^\d\d:\d\d$/.test(x[1]) && x[0] < x[1]).slice(0, 4);
    }
    return out;
  }
  const EDITABLE = ['name', 'industry', 'phone', 'owner_name', 'owner_phone', 'email', 'website', 'address', 'timezone', 'review_link', 'booking_link', 'brand', 'about', 'services', 'faq'];

  function shape(b) {
    if (!b) return b;
    const features = b.features || {};
    return { ...b, feature_list: Object.entries(FEATURES).map(([k, f]) => ({ key: k, ...f, on: !!features[k] })), upsells: Object.entries(FEATURES).filter(([k]) => !features[k]).map(([k, f]) => ({ key: k, ...f })) };
  }

  async function create(body) {
    L.need(body, 'name');
    const id = slug(body.id || body.name); if (!id) throw L.bad('name must contain letters or digits');
    if (await store.get(S.SYSTEM, 'businesses', id)) throw new L.HttpError(409, 'a business with that id already exists');
    const b = {
      id, ...L.pick(body, EDITABLE), name: L.str(body.name, 120),
      phone: L.phone(body.phone), owner_phone: L.phone(body.owner_phone), email: L.email(body.email),
      timezone: body.timezone || 'America/Toronto',
      hours: cleanHours(body.hours) || { mon: [['09:00', '17:00']], tue: [['09:00', '17:00']], wed: [['09:00', '17:00']], thu: [['09:00', '17:00']], fri: [['09:00', '17:00']], sat: [], sun: [] },
      booking: { mode: 'internal', duration_min: 30, buffer_min: 0, ...(body.booking || {}) },
      features: Object.fromEntries(Object.keys(FEATURES).map(k => [k, body.features ? !!body.features[k] : DEFAULT_ON.includes(k)])),
      pipeline: body.pipeline || ['New', 'Contacted', 'Qualified', 'Booked', 'Won', 'Lost'],
      status: body.status || 'trial',
    };
    const saved = await store.insert(S.SYSTEM, 'businesses', b);
    await store.insert(id, 'settings', { kind: 'created' });   // marks the tenant as existing for background work
    await ctx.event(id, 'business.created', { name: b.name });
    return saved;
  }
  ctx.createBusiness = create;
  ctx.FEATURES = FEATURES;
  ctx.featureOn = async (tenant, key) => { const b = await ctx.settings(tenant); return !!(b && b.features && b.features[key]); };
  ctx.requireFeature = async (tenant, key) => { if (!(await ctx.featureOn(tenant, key))) throw new L.HttpError(402, `${FEATURES[key].label} is not switched on for this business`, { upsell: { key, ...FEATURES[key] } }); };

  async function issueToken(biz, role = 'owner', label = 'owner app') {
    const t = L.token('dk_');
    await store.insert(S.SYSTEM, 'access_tokens', { business: biz, role, label: L.str(label, 80), hash: L.sha(t), revoked: false });
    return t;
  }

  // ---- admin (Donna HQ) ----------------------------------------------------------------------
  r.get('/admin/businesses', async () => (await store.find(S.SYSTEM, 'businesses', {}, { order: 'name', asc: true })).map(shape), 'admin');
  r.post('/admin/businesses', async ({ body }) => {
    const b = await create(body);
    const token = await issueToken(b.id);
    return { ...shape(b), app_token: token, note: 'Give this token to the business app. It is shown once.' };
  }, 'admin');
  r.post('/admin/businesses/:biz/tokens', async ({ params, body }) => {
    if (!(await ctx.settings(params.biz))) throw L.notFound('no such business');
    return { app_token: await issueToken(params.biz, body.role === 'staff' ? 'staff' : 'owner', body.label), note: 'Shown once.' };
  }, 'admin');
  r.post('/admin/tokens/revoke', async ({ body }) => {
    L.need(body, 'app_token');
    const [t] = await store.find(S.SYSTEM, 'access_tokens', { hash: L.sha(body.app_token) });
    if (!t) throw L.notFound('token not found');
    await store.update(S.SYSTEM, 'access_tokens', t.id, { revoked: true });
    return { revoked: true };
  }, 'admin');
  r.get('/admin/features', async () => FEATURES, 'admin');

  // ---- business ------------------------------------------------------------------------------
  r.get('/me', async ({ who }) => {
    if (who.role === 'admin') return { role: 'admin' };
    return { role: who.role, business: shape(await ctx.settings(who.business)) };
  });
  r.get('/b/:biz', async ({ params }) => shape(await ctx.settings(params.biz)));
  r.patch('/b/:biz', async ({ params, body, who }) => {
    const patch = L.pick(body, EDITABLE);
    if (patch.phone !== undefined) patch.phone = L.phone(patch.phone);
    if (patch.owner_phone !== undefined) patch.owner_phone = L.phone(patch.owner_phone);
    if (patch.email !== undefined) patch.email = L.email(patch.email);
    if (body.hours) patch.hours = cleanHours(body.hours);
    if (body.booking) {
      const cur = (await ctx.settings(params.biz)).booking || {};
      const mode = body.booking.mode || cur.mode;
      if (!['internal', 'calcom', 'setmore', 'link'].includes(mode)) throw L.bad('booking.mode must be internal, calcom, setmore or link');
      patch.booking = { ...cur, ...L.pick(body.booking, ['mode', 'link', 'duration_min', 'buffer_min', 'max_per_slot', 'lead_time_min']), mode };
    }
    if (body.pipeline && Array.isArray(body.pipeline)) patch.pipeline = body.pipeline.map(s => L.str(s, 40)).filter(Boolean).slice(0, 12);
    if (body.features) {
      if (who.role !== 'admin') throw new L.HttpError(403, 'features are switched on by Donna HQ (they are part of the plan)');
      const cur = (await ctx.settings(params.biz)).features || {};
      patch.features = { ...cur, ...Object.fromEntries(Object.entries(body.features).filter(([k]) => FEATURES[k]).map(([k, v]) => [k, !!v])) };
    }
    if (body.status && who.role === 'admin') patch.status = L.str(body.status, 20);
    const out = await store.update(S.SYSTEM, 'businesses', params.biz, patch);
    await ctx.event(params.biz, 'business.updated', { fields: Object.keys(patch) });
    return shape(out);
  });
  // The owner asks for an upsell from inside the app: lands in Donna HQ as a request.
  r.post('/b/:biz/upsell-requests', async ({ params, body }) => {
    L.need(body, 'feature'); if (!FEATURES[body.feature]) throw L.bad('unknown feature');
    const req = await store.insert(S.SYSTEM, 'upsell_requests', { business: params.biz, feature: body.feature, note: L.str(body.note, 500), status: 'new' });
    await ctx.event(params.biz, 'upsell.requested', { feature: body.feature });
    return req;
  });

  // ---- integrations --------------------------------------------------------------------------
  r.get('/b/:biz/integrations', async ({ params }) => ctx.integrations.status(params.biz));
  r.put('/b/:biz/integrations/:name', async ({ params, body }) => {
    const row = await ctx.integrations.save(params.biz, params.name, body.config || {}, body.secrets || {});
    await ctx.event(params.biz, 'integration.connected', { name: params.name });
    return { name: row.name, config: row.config, connected: true, secrets_stored: Object.keys(row.sealed || {}) };
  });

  return { shape, issueToken };
};
