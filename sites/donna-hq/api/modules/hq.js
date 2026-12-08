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
