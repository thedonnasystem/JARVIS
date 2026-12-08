'use strict';
// Phone orders (restaurants): menu, orders taken by Donna or the owner, "ready in X minutes" text, status board.
module.exports = (r, ctx) => {
  const { store, L } = ctx;
  const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();

  async function matchItem(tenant, name) {
    const menu = await store.find(tenant, 'menu', { available: true }, { limit: 1000 });
    const n = norm(name);
    return menu.find(m => norm(m.name) === n) || menu.find(m => norm(m.name).includes(n) || n.includes(norm(m.name))) || null;
  }

  ctx.createOrder = async (tenant, { contact, items, notes, pickup = true, source = 'app' }) => {
    await ctx.requireFeature(tenant, 'orders');
    if (!Array.isArray(items) || !items.length) throw L.bad('order needs at least one item');
    const lines = []; const unknown = [];
    for (const it of items.slice(0, 50)) {
      const m = await matchItem(tenant, it.name || it.item);
      const qty = Math.max(1, Math.min(50, Math.round(L.num(it.qty || it.quantity, 1))));
      if (!m) { unknown.push(it.name || it.item); continue; }
      lines.push({ menu_id: m.id, name: m.name, qty, price_cents: m.price_cents, mods: L.str(it.mods || it.notes, 200) || null });
    }
    if (!lines.length) throw L.bad('none of those items are on the menu', { unknown });
    const subtotal = lines.reduce((s, l) => s + l.qty * l.price_cents, 0);
    const b = await ctx.settings(tenant);
    const taxRate = b.tax_rate === undefined ? 0.13 : +b.tax_rate;      // Ontario HST default
    const tax = Math.round(subtotal * taxRate);
    const open = await store.find(tenant, 'orders', { status: { in: ['new', 'preparing'] } });
    const ready_in_min = (+b.order_prep_min || 20) + Math.min(open.length * 5, 30);
    const order = await store.insert(tenant, 'orders', { contact_id: contact.id, contact_name: contact.name || null, lines, unknown, subtotal_cents: subtotal, tax_cents: tax, total_cents: subtotal + tax, pickup: !!pickup, notes: L.str(notes, 500), status: 'new', source, ready_in_min, ready_at: L.addMin(ctx.now(), ready_in_min) });
    await store.update(tenant, 'contacts', contact.id, { customer: true, last_activity: ctx.now() });
    await ctx.event(tenant, 'order.created', { contact_id: contact.id, order_id: order.id, total_cents: order.total_cents });
    const summary = lines.map(l => `${l.qty} ${l.name}`).join(', ');
    await ctx.sendSms(tenant, contact, `Thanks for ordering from ${b.name}! ${summary}. Total $${(order.total_cents / 100).toFixed(2)}. Your order will be ready in about ${ready_in_min} minutes.`);
    return { order, summary };
  };

  r.get('/b/:biz/menu', async ({ params }) => store.find(params.biz, 'menu', {}, { order: 'category', asc: true, limit: 1000 }));
  r.post('/b/:biz/menu', async ({ params, body }) => {
    await ctx.requireFeature(params.biz, 'orders');
    const items = Array.isArray(body.items) ? body.items : [body];
    const out = [];
    for (const it of items.slice(0, 500)) {
      L.need(it, 'name'); if (it.price_cents === undefined && it.price === undefined) throw L.bad('price required for ' + it.name);
      out.push(await store.insert(params.biz, 'menu', { name: L.str(it.name, 120), category: L.str(it.category, 60) || 'Menu', description: L.str(it.description, 400), price_cents: it.price_cents !== undefined ? L.money(it.price_cents) : Math.round(L.num(it.price) * 100), price_source: L.str(it.price_source, 30) || 'website', available: it.available !== false }));
    }
    return { added: out.length, items: out };
  });
  r.patch('/b/:biz/menu/:id', async ({ params, body }) => {
    const p = L.pick(body, ['name', 'category', 'description', 'price_cents', 'available', 'price_source']);
    if (p.price_cents !== undefined) p.price_cents = L.money(p.price_cents);
    const m = await store.update(params.biz, 'menu', params.id, p); if (!m) throw L.notFound('item not found'); return m;
  });

  r.get('/b/:biz/orders', async ({ params, query }) => store.find(params.biz, 'orders', query.status ? { status: query.status } : {}, { limit: 200 }));
  r.post('/b/:biz/orders', async ({ params, body }) => {
    let contact = body.contact_id ? await store.get(params.biz, 'contacts', body.contact_id) : null;
    if (!contact) contact = (await ctx.upsertContact(params.biz, { name: body.name, phone: body.phone, source: 'order' })).contact;
    return ctx.createOrder(params.biz, { contact, items: body.items, notes: body.notes, pickup: body.pickup, source: 'app' });
  });
  r.patch('/b/:biz/orders/:id', async ({ params, body }) => {
    const o = await store.get(params.biz, 'orders', params.id); if (!o) throw L.notFound('order not found');
    const status = body.status;
    if (!['new', 'preparing', 'ready', 'picked_up', 'cancelled'].includes(status)) throw L.bad('bad status');
    const out = await store.update(params.biz, 'orders', o.id, { status });
    if (status !== o.status) {
      await ctx.event(params.biz, 'order.' + status, { contact_id: o.contact_id, order_id: o.id });
      if (status === 'ready') { const c = await store.get(params.biz, 'contacts', o.contact_id); const b = await ctx.settings(params.biz); if (c) await ctx.sendSms(params.biz, c, `Your ${b.name} order is ready for pickup!`); }
    }
    return out;
  });
};
