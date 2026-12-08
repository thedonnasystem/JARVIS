'use strict';
// Appointments: open slots from the business's hours, booking (internal calendar, Cal.com, Setmore, or texting the
// business's own booking link), confirmations, 24h and 2h reminders, completed / no-show / cancel.
module.exports = (r, ctx) => {
  const { store, L } = ctx;
  const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

  async function slots(tenant, { from, days = 7, duration } = {}) {
    const b = await ctx.settings(tenant), tz = b.timezone || 'America/Toronto', bk = b.booking || {};
    const dur = +duration || +bk.duration_min || 30, buf = +bk.buffer_min || 0, cap = +bk.max_per_slot || 1;
    const earliest = Date.parse(ctx.now()) + (+bk.lead_time_min || 60) * 60000;
    const start = from ? new Date(from) : new Date(ctx.now());
    const taken = await store.find(tenant, 'appointments', { status: { in: ['booked', 'confirmed'] } }, { limit: 2000 });
    const out = [];
    for (let d = 0; d < Math.min(+days || 7, 31); d++) {
      const day = new Date(start.getTime() + d * 864e5);
      const lp = L.localParts(day.toISOString(), tz);
      const dow = DAYS[new Date(lp.date + 'T12:00:00Z').getUTCDay()];
      for (const [open, close] of (b.hours && b.hours[dow]) || []) {
        let t = Date.parse(L.zoned(lp.date, open, tz)); const end = Date.parse(L.zoned(lp.date, close, tz));
        for (; t + dur * 60000 <= end; t += (dur + buf) * 60000) {
          if (t < earliest) continue;
          const s = t, e = t + dur * 60000;
          const overlap = taken.filter(a => Date.parse(a.start) < e + buf * 60000 && Date.parse(a.end) + buf * 60000 > s).length;
          if (overlap < cap) out.push({ start: new Date(s).toISOString(), end: new Date(e).toISOString(), label: L.fmtWhen(new Date(s).toISOString(), tz) });
        }
      }
    }
    return out;
  }
  ctx.slots = slots;

  ctx.bookAppointment = async (tenant, { contact, start, service, notes, source = 'app', duration } = {}) => {
    const b = await ctx.settings(tenant), bk = b.booking || {}, tz = b.timezone || 'America/Toronto';
    if (!contact) throw L.bad('contact required');
    if (bk.mode === 'link') {
      // The business books in its own system: send the caller the link and log it as a booking request.
      if (!bk.link) throw L.bad('booking link not set for this business');
      const sent = await ctx.sendSms(tenant, contact, `Here's the link to book with ${b.name}: ${bk.link}`);
      const req = await store.insert(tenant, 'appointments', { contact_id: contact.id, status: 'link_sent', service: L.str(service, 120), source, start: null, end: null });
      await ctx.event(tenant, 'appointment.link_sent', { contact_id: contact.id, appointment_id: req.id });
      return { appointment: req, link_sent: sent.ok, not_connected: sent.not_connected };
    }
    if (!start || isNaN(Date.parse(start))) throw L.bad('start time required');
    const dur = +duration || +bk.duration_min || 30;
    const s = new Date(start).toISOString(), e = L.addMin(s, dur);
    const open = await slots(tenant, { from: L.addMin(s, -1), days: 1, duration: dur });
    if (!open.some(x => x.start === s)) throw new L.HttpError(409, 'that time is not available', { alternatives: (await slots(tenant, { from: s, days: 3, duration: dur })).slice(0, 5) });
    let external = null;
    if (bk.mode === 'calcom') external = await ctx.integrations.calcomBook(tenant, { start: s, name: contact.name, email: contact.email, phone: contact.phone, tz });
    if (bk.mode === 'setmore') external = await ctx.integrations.setmoreBook(tenant, { start: s, end: e, name: contact.name, email: contact.email, phone: contact.phone, notes });
    if (external && !external.ok && !external.not_connected) throw new L.HttpError(502, 'the booking system refused: ' + external.error);
    const appt = await store.insert(tenant, 'appointments', {
      contact_id: contact.id, contact_name: contact.name || null, start: s, end: e, service: L.str(service, 120), notes: L.str(notes, 1000), source,
      status: 'booked', synced_to: external && external.ok ? bk.mode : null, external_id: external && external.provider_id || null, reminders: {},
    });
    await store.update(tenant, 'contacts', contact.id, { stage: (b.pipeline || []).includes('Booked') ? 'Booked' : contact.stage, last_activity: ctx.now() });
    await ctx.event(tenant, 'appointment.booked', { contact_id: contact.id, appointment_id: appt.id, start: s });
    await ctx.sendSms(tenant, contact, `You're booked with ${b.name} for ${L.fmtWhen(s, tz)}${service ? ' (' + service + ')' : ''}. Reply here if you need to change it.`);
    return { appointment: appt };
  };

  // ---- app endpoints ------------------------------------------------------------------------
  r.get('/b/:biz/slots', async ({ params, query }) => slots(params.biz, { from: query.from, days: query.days, duration: query.duration }));
  r.get('/b/:biz/appointments', async ({ params, query }) => {
    const f = {}; if (query.status) f.status = query.status;
    if (query.from) f.start = { gte: new Date(query.from).toISOString() };
    return store.find(params.biz, 'appointments', f, { order: 'start', asc: true, limit: 500 });
  });
  r.post('/b/:biz/appointments', async ({ params, body }) => {
    let contact = body.contact_id ? await store.get(params.biz, 'contacts', body.contact_id) : null;
    if (!contact) contact = (await ctx.upsertContact(params.biz, { name: body.name, phone: body.phone, email: body.email, source: 'booking' })).contact;
    return ctx.bookAppointment(params.biz, { contact, start: body.start, service: body.service, notes: body.notes, source: body.source || 'app', duration: body.duration });
  });
  r.patch('/b/:biz/appointments/:id', async ({ params, body }) => {
    const a = await store.get(params.biz, 'appointments', params.id); if (!a) throw L.notFound('appointment not found');
    const status = body.status;
    if (status && !['booked', 'confirmed', 'completed', 'no_show', 'cancelled'].includes(status)) throw L.bad('bad status');
    const patch = L.pick(body, ['notes', 'service', 'value_cents']);
    if (body.start && body.start !== a.start) {
      const b = await ctx.settings(params.biz), dur = (Date.parse(a.end) - Date.parse(a.start)) / 60000 || 30;
      const open = await slots(params.biz, { from: L.addMin(new Date(body.start).toISOString(), -1), days: 1, duration: dur });
      if (!open.some(x => x.start === new Date(body.start).toISOString())) throw new L.HttpError(409, 'that time is not available');
      patch.start = new Date(body.start).toISOString(); patch.end = L.addMin(patch.start, dur); patch.reminders = {};
      const c = await store.get(params.biz, 'contacts', a.contact_id);
      if (c) await ctx.sendSms(params.biz, c, `Your ${b.name} appointment moved to ${L.fmtWhen(patch.start, b.timezone)}.`);
    }
    if (status) patch.status = status;
    const out = await store.update(params.biz, 'appointments', a.id, patch);
    if (status && status !== a.status) {
      if (status === 'completed') await store.update(params.biz, 'contacts', a.contact_id, { customer: true, stage: 'Won' });
      await ctx.event(params.biz, 'appointment.' + status, { contact_id: a.contact_id, appointment_id: a.id });
    }
    return out;
  });

  // ---- reminders ----------------------------------------------------------------------------
  async function tick() {
    let sent = 0;
    for (const t of await store.tenants()) {
      const b = await ctx.settings(t); if (!b) continue;
      const now = Date.parse(ctx.now());
      const upcoming = await store.find(t, 'appointments', { status: { in: ['booked', 'confirmed'] }, start: { gte: new Date(now).toISOString(), lte: new Date(now + 25 * 3600e3).toISOString() } });
      for (const a of upcoming) {
        const mins = (Date.parse(a.start) - now) / 60000, rem = a.reminders || {};
        const which = mins <= 125 && !rem.h2 ? 'h2' : mins <= 24 * 60 + 5 && mins > 125 && !rem.h24 ? 'h24' : null;
        if (!which) continue;
        const c = await store.get(t, 'contacts', a.contact_id);
        if (c) await ctx.sendSms(t, c, which === 'h24' ? `Reminder: you're booked with ${b.name} ${L.fmtWhen(a.start, b.timezone)}. Reply C to confirm.` : `See you soon at ${b.name}, ${L.fmtWhen(a.start, b.timezone)}.`);
        await store.update(t, 'appointments', a.id, { reminders: { ...rem, [which]: ctx.now() } }); sent++;
      }
    }
    return { reminders: sent };
  }

  // "C" reply confirms the next appointment
  ctx.on('message.in', async (tenant, ev) => {
    if (!/^\s*c(onfirm)?\s*$/i.test(ev.text || '')) return;
    const [a] = await store.find(tenant, 'appointments', { contact_id: ev.contact_id, status: 'booked', start: { gte: ctx.now() } }, { order: 'start', asc: true, limit: 1 });
    if (a) { await store.update(tenant, 'appointments', a.id, { status: 'confirmed' }); await ctx.event(tenant, 'appointment.confirmed', { contact_id: ev.contact_id, appointment_id: a.id }); }
  });

  return { tick, slots };
};
