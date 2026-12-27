'use strict';
// Billing (Donna billing her clients): plan per business (monthly fee + per-minute, free first month, minimum term,
// price deadline), usage metering, monthly invoices, Stripe payment links and card-on-file setup, overdue flags.
// Nothing charges a card on its own: invoices are created, a payment link is attached, Stripe confirms payment.
module.exports = (r, ctx) => {
  const { store, L, S } = ctx;
  const costPerMin = () => L.num(ctx.env.DONNA_COST_PER_MIN_CENTS, 14);

  ctx.recordUsage = async (tenant, { kind, qty, ref }) => store.insert(tenant, 'usage', { kind, qty: L.num(qty), ref: ref || null, at: ctx.now(), period: ctx.now().slice(0, 7) });

  async function plan(biz) { const [p] = await store.find(S.SYSTEM, 'plans', { business: biz }); return p || null; }

  r.get('/admin/businesses/:biz/plan', async ({ params }) => (await plan(params.biz)) || {}, 'admin');
  r.put('/admin/businesses/:biz/plan', async ({ params, body }) => {
    if (!(await ctx.settings(params.biz))) throw L.notFound('no such business');
    const p = {
      business: params.biz, monthly_cents: L.money(body.monthly_cents), per_minute_cents: L.money(body.per_minute_cents), included_minutes: L.num(body.included_minutes),
      setup_cents: L.money(body.setup_cents), free_months: L.num(body.free_months, 1), min_months: L.num(body.min_months, 6),
      start_date: body.start_date || ctx.now().slice(0, 10), currency: (body.currency || 'cad').toLowerCase(), status: body.status || 'active',
      offer_expires: body.offer_expires || null,
    };
    if (p.per_minute_cents && p.per_minute_cents <= costPerMin()) throw L.bad(`per-minute price must be above Donna's cost (${costPerMin()} cents/min)`);
    const cur = await plan(params.biz);
    const out = cur ? await store.update(S.SYSTEM, 'plans', cur.id, p) : await store.insert(S.SYSTEM, 'plans', p);
    await ctx.event(params.biz, 'plan.set', { monthly_cents: p.monthly_cents, per_minute_cents: p.per_minute_cents });
    return out;
  }, 'admin');

  async function usageFor(biz, period) { return (await store.find(biz, 'usage', { period, kind: 'call_minutes' }, { limit: 100000 })).reduce((s, u) => s + u.qty, 0); }
  function monthsBetween(a, b) { const x = new Date(a + 'T00:00:00Z'), y = new Date(b + '-01T00:00:00Z'); return (y.getUTCFullYear() - x.getUTCFullYear()) * 12 + y.getUTCMonth() - x.getUTCMonth(); }

  async function buildInvoice(biz, period) {
    const p = await plan(biz); if (!p || p.status !== 'active') return null;
    const [dup] = await store.find(S.SYSTEM, 'invoices', { business: biz, period }); if (dup) return dup;
    const n = monthsBetween(p.start_date, period);
    if (n < 0) return null;
    const free = n < (p.free_months || 0);
    const minutes = await usageFor(biz, period);
    const billable = Math.max(0, minutes - (p.included_minutes || 0));
    const lines = [];
    if (n === 0 && p.setup_cents) lines.push({ label: 'Setup', cents: p.setup_cents });
    lines.push({ label: free ? 'Monthly plan (free month)' : 'Monthly plan', cents: free ? 0 : p.monthly_cents });
    if (p.per_minute_cents) lines.push({ label: `Call minutes: ${minutes} used, ${billable} billable at ${(p.per_minute_cents / 100).toFixed(2)}/min`, cents: free ? 0 : billable * p.per_minute_cents });
    const total = lines.reduce((s, l) => s + l.cents, 0);
    const b = await ctx.settings(biz);
    const inv = await store.insert(S.SYSTEM, 'invoices', { business: biz, business_name: b && b.name, period, lines, total_cents: total, currency: p.currency, status: total ? 'open' : 'zero', due_date: new Date(Date.parse(period + '-01') + 31 * 864e5 + 7 * 864e5).toISOString().slice(0, 10), minutes, cost_cents: minutes * costPerMin() });
    await ctx.event(biz, 'invoice.created', { invoice_id: inv.id, total_cents: total });
    return inv;
  }

  async function payLink(inv) {
    const price = await ctx.integrations.stripe(S.SYSTEM, 'prices', { unit_amount: String(inv.total_cents), currency: inv.currency || 'cad', 'product_data[name]': `Donna ${inv.period} - ${inv.business_name || inv.business}` });
    if (!price.ok) return price;
    const link = await ctx.integrations.stripe(S.SYSTEM, 'payment_links', { 'line_items[0][price]': price.body.id, 'line_items[0][quantity]': '1', 'metadata[invoice_id]': inv.id, 'metadata[business]': inv.business });
    if (!link.ok) return link;
    await store.update(S.SYSTEM, 'invoices', inv.id, { pay_url: link.body.url, stripe_link: link.body.id });
    return { ok: true, url: link.body.url };
  }

  // First money from a new client. Nothing is charged: the client opens the link.
  async function startPayment(biz) {
    const p = await plan(biz); if (!p) return { error: 'no plan' };
    const inv = await buildInvoice(biz, p.start_date.slice(0, 7));
    if (inv && inv.total_cents) { if (inv.pay_url) return { url: inv.pay_url, kind: 'invoice' }; const l = await payLink(inv); return l.ok ? { url: l.url, kind: 'invoice' } : { error: l.not_connected ? 'not connected' : l.error }; }
    const c = await cardSetup(biz); return c.ok ? { url: c.url, kind: 'card' } : { error: c.error };
  }
  r.get('/admin/invoices', async ({ query }) => store.find(S.SYSTEM, 'invoices', query.status ? { status: query.status } : {}, { limit: 500 }), 'admin');
  r.post('/admin/businesses/:biz/invoices', async ({ params, body }) => {
    const period = body.period || ctx.now().slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(period)) throw L.bad('period must be YYYY-MM');
    const inv = await buildInvoice(params.biz, period); if (!inv) throw L.bad('no active plan for this business (or before its start)');
    if (inv.total_cents && !inv.pay_url) { const l = await payLink(inv); return { ...inv, pay_url: l.url || null, payment_link: l.ok ? 'created' : l.not_connected ? 'stripe not connected' : l.error }; }
    return inv;
  }, 'admin');
  r.patch('/admin/invoices/:id', async ({ params, body }) => {
    if (!['open', 'paid', 'void'].includes(body.status)) throw L.bad('status must be open, paid or void');
    const inv = await store.update(S.SYSTEM, 'invoices', params.id, { status: body.status, ...(body.status === 'paid' ? { paid_at: ctx.now(), paid_via: body.via || 'manual' } : {}) });
    if (!inv) throw L.notFound(); return inv;
  }, 'admin');
  // Card on file: Stripe Checkout in setup mode. The client opens the URL and saves a card; nothing is charged.
  r.post('/admin/businesses/:biz/card-setup', async ({ params }) => cardSetup(params.biz), 'admin');
  async function cardSetup(biz) {
    const b = await ctx.settings(biz); if (!b) throw L.notFound();
    const p = await plan(biz) || {};
    let cust = p.stripe_customer;
    if (!cust) {
      const c = await ctx.integrations.stripe(S.SYSTEM, 'customers', { name: b.name, ...(b.email ? { email: b.email } : {}), 'metadata[business]': b.id });
      if (!c.ok) return { ok: false, error: c.not_connected ? 'stripe not connected' : c.error };
      cust = c.body.id; if (p.id) await store.update(S.SYSTEM, 'plans', p.id, { stripe_customer: cust });
    }
    const base = (ctx.env.PUBLIC_URL || '').replace(/\/+$/, '') || 'https://donna-hq-production.up.railway.app';
    const s = await ctx.integrations.stripe(S.SYSTEM, 'checkout/sessions', { mode: 'setup', customer: cust, currency: p.currency || 'cad', 'payment_method_types[0]': 'card', success_url: base + '/?card=saved', cancel_url: base + '/?card=cancelled' });
    return s.ok ? { ok: true, url: s.body.url } : { ok: false, error: s.not_connected ? 'stripe not connected' : s.error };
  }
  r.get('/b/:biz/billing', async ({ params }) => {
    const p = await plan(params.biz);
    const invoices = (await store.find(S.SYSTEM, 'invoices', { business: params.biz }, { limit: 24 })).map(i => L.pick(i, ['id', 'period', 'lines', 'total_cents', 'currency', 'status', 'due_date', 'pay_url']));
    return { plan: p && L.pick(p, ['monthly_cents', 'per_minute_cents', 'included_minutes', 'free_months', 'min_months', 'start_date', 'currency']), minutes_this_month: await usageFor(params.biz, ctx.now().slice(0, 7)), invoices };
  });

  // Stripe webhook: payment link paid -> invoice paid; card saved -> plan has card on file.
  r.post('/hooks/stripe', async ({ raw, req, body }) => {
    const c = await ctx.integrations.creds(S.SYSTEM, 'stripe');
    if (!c.webhook_secret) throw new L.HttpError(503, 'stripe not connected');
    if (!L.stripeSigOk(c.webhook_secret, raw, req.headers['stripe-signature'], Math.floor(Date.parse(ctx.now()) / 1000))) throw new L.HttpError(400, 'bad signature');
    const o = (body.data || {}).object || {};
    if (body.type === 'checkout.session.completed' && o.mode === 'payment') {
      const invId = (o.metadata || {}).invoice_id;
      let inv = invId ? await store.get(S.SYSTEM, 'invoices', invId) : null;
      if (!inv && o.payment_link) [inv] = await store.find(S.SYSTEM, 'invoices', { stripe_link: o.payment_link });
      if (inv && inv.status !== 'paid') { await store.update(S.SYSTEM, 'invoices', inv.id, { status: 'paid', paid_at: ctx.now(), paid_via: 'stripe' }); await ctx.event(inv.business, 'invoice.paid', { invoice_id: inv.id, total_cents: inv.total_cents }); }
    }
    if (body.type === 'checkout.session.completed' && o.mode === 'setup' && o.customer) {
      const [p] = await store.find(S.SYSTEM, 'plans', { stripe_customer: o.customer });
      if (p) { await store.update(S.SYSTEM, 'plans', p.id, { card_on_file: true, card_saved_at: ctx.now() }); await ctx.event(p.business, 'billing.card_saved', {}); }
    }
    return { received: true };
  }, 'hook');

  async function tick() {
    // On the 1st (or first tick after), invoice last month; flag invoices 7+ days overdue.
    const now = ctx.now(), thisMonth = now.slice(0, 7);
    const last = new Date(Date.UTC(+thisMonth.slice(0, 4), +thisMonth.slice(5, 7) - 2, 1)).toISOString().slice(0, 7);
    let created = 0, overdue = 0;
    for (const p of await store.find(S.SYSTEM, 'plans', { status: 'active' })) {
      const [has] = await store.find(S.SYSTEM, 'invoices', { business: p.business, period: last });
      if (!has) { const inv = await buildInvoice(p.business, last); if (inv) { created++; if (inv.total_cents) await payLink(inv); } }
    }
    for (const inv of await store.find(S.SYSTEM, 'invoices', { status: 'open' })) {
      if (inv.due_date && inv.due_date < now.slice(0, 10) && !inv.overdue_flagged) { await store.update(S.SYSTEM, 'invoices', inv.id, { overdue_flagged: now }); await ctx.event(inv.business, 'invoice.overdue', { invoice_id: inv.id }); overdue++; }
    }
    return { invoices: created, overdue };
  }
  return { tick, buildInvoice, plan, startPayment };
};
