'use strict';
// AI receptionist (Retell): on/off switch, settings, inbound-call context (caller memory), call log + summaries,
// missed-call text-back, usage minutes for billing, and the live functions Donna calls mid-conversation
// (check times, book, send booking link, take an order, take a message, transfer to owner).
module.exports = (r, ctx) => {
  const { store, L } = ctx;
  const SETTINGS = ['on', 'greeting', 'transfer_number', 'transfer_when', 'owner_available', 'availability_note', 'knowledge', 'after_hours', 'max_call_minutes'];

  async function getSettings(tenant) {
    const [s] = await store.find(tenant, 'receptionist', {});
    return s || { on: true, transfer_when: ['asks_for_owner', 'quote', 'emergency'], owner_available: true, after_hours: 'book', max_call_minutes: 2, knowledge: '' };
  }
  ctx.receptionistSettings = getSettings;

  r.get('/b/:biz/receptionist', async ({ params }) => getSettings(params.biz));
  r.patch('/b/:biz/receptionist', async ({ params, body }) => {
    const patch = L.pick(body, SETTINGS);
    if (patch.transfer_number !== undefined) patch.transfer_number = L.phone(patch.transfer_number) || null;
    if (patch.knowledge !== undefined) patch.knowledge = L.str(patch.knowledge, 20000);
    if (patch.greeting !== undefined) patch.greeting = L.str(patch.greeting, 300);
    if (patch.on !== undefined) patch.on = !!patch.on;
    const [s] = await store.find(params.biz, 'receptionist', {});
    const out = s ? await store.update(params.biz, 'receptionist', s.id, patch) : await store.insert(params.biz, 'receptionist', { ...(await getSettings(params.biz)), ...patch });
    if (patch.on !== undefined) await ctx.event(params.biz, patch.on ? 'receptionist.on' : 'receptionist.off', {});
    return out;
  });

  r.get('/b/:biz/calls', async ({ params, query }) => {
    const f = {}; if (query.outcome) f.outcome = query.outcome;
    return store.find(params.biz, 'calls', f, { limit: Math.min(+query.limit || 100, 500) });
  });
  r.get('/b/:biz/calls/:id', async ({ params }) => { const c = await store.get(params.biz, 'calls', params.id); if (!c) throw L.notFound('call not found'); return c; });

  // ---- Retell signature check ---------------------------------------------------------------
  async function verify(biz, raw, req) {
    if (!(await ctx.settings(biz))) throw L.notFound();
    const c = await ctx.integrations.creds(biz, 'retell');
    if (!c.api_key) throw new L.HttpError(503, 'retell not connected');
    if (!L.retellSigOk(c.api_key, raw, req.headers['x-retell-signature'], Date.parse(ctx.now()))) throw new L.HttpError(403, 'bad signature');
  }

  // Inbound call starting: give Donna who's calling and what we know about them, and whether she's switched on.
  r.post('/hooks/retell/:biz/inbound', async ({ params, body, raw, req }) => {
    await verify(params.biz, raw, req);
    const b = await ctx.settings(params.biz), s = await getSettings(params.biz);
    const inbound = body.call_inbound || body;
    const from = L.phone(inbound.from_number);
    const c = from ? await ctx.findContact(params.biz, { phone: from }) : null;
    const next = c ? (await store.find(params.biz, 'appointments', { contact_id: c.id, status: { in: ['booked', 'confirmed'] }, start: { gte: ctx.now() } }, { order: 'start', asc: true, limit: 1 }))[0] : null;
    return { call_inbound: { dynamic_variables: {
      business_name: b.name, donna_on: String(s.on !== false), owner_number: s.on === false ? (s.transfer_number || b.owner_phone || '') : '',
      caller_name: (c && c.name) || '', caller_known: String(!!c), caller_notes: c ? (c.memory || []).slice(-5).map(m => m.fact).join('; ') : '',
      next_appointment: next ? L.fmtWhen(next.start, b.timezone) : '', hours: JSON.stringify(b.hours || {}), knowledge: (s.knowledge || '').slice(0, 4000),
      greeting: s.greeting || '', max_call_minutes: String(s.max_call_minutes || 2),
    } } };
  }, 'hook');

  // Call lifecycle webhook: call_started / call_ended / call_analyzed
  r.post('/hooks/retell/:biz', async ({ params, body, raw, req }) => {
    await verify(params.biz, raw, req);
    const biz = params.biz, ev = body.event, call = body.call || {};
    if (!call.call_id) return { ok: true };
    const [existing] = await store.find(biz, 'calls', { provider_id: call.call_id });
    const direction = call.direction || 'inbound';
    const other = L.phone(direction === 'inbound' ? call.from_number : call.to_number);
    let contact = null;
    if (other) contact = (await ctx.upsertContact(biz, { phone: other, source: 'call' })).contact;
    const secs = call.end_timestamp && call.start_timestamp ? Math.round((call.end_timestamp - call.start_timestamp) / 1000) : (existing && existing.seconds) || 0;
    const an = call.call_analysis || {};
    const data = {
      provider_id: call.call_id, direction, from: L.phone(call.from_number) || null, to: L.phone(call.to_number) || null, contact_id: contact && contact.id,
      status: ev === 'call_started' ? 'live' : 'ended', seconds: secs, recording_url: call.recording_url || (existing && existing.recording_url) || null,
      transcript: call.transcript ? String(call.transcript).slice(0, 20000) : (existing && existing.transcript) || null,
      summary: an.call_summary || (existing && existing.summary) || null, sentiment: an.user_sentiment || null,
      disconnect: call.disconnection_reason || null, outcome: (existing && existing.outcome) || null,
    };
    // Missed: caller hung up before Donna could help (very short), or Donna was off and the owner didn't pick up.
    if (ev === 'call_ended' && !data.outcome) data.outcome = secs < 10 ? 'missed' : 'handled';
    const saved = existing ? await store.update(biz, 'calls', existing.id, data) : await store.insert(biz, 'calls', data);
    if (ev === 'call_ended' && !(existing && existing.status === 'ended')) {
      await ctx.event(biz, 'call.ended', { contact_id: contact && contact.id, call_id: saved.id, seconds: secs, outcome: data.outcome });
      if (data.outcome === 'missed') await ctx.event(biz, 'call.missed', { contact_id: contact && contact.id, call_id: saved.id });
      await ctx.recordUsage(biz, { kind: 'call_minutes', qty: Math.max(1, Math.ceil(secs / 60)), ref: saved.id });
    }
    if (ev === 'call_analyzed' && contact && an.call_summary) await ctx.remember(biz, contact.id, 'Call: ' + an.call_summary.slice(0, 280));
    return { ok: true };
  }, 'hook');

  // Live functions Donna calls during a conversation. Retell sends { name, args, call }.
  r.post('/hooks/retell/:biz/fn/:name', async ({ params, body, raw, req }) => {
    await verify(params.biz, raw, req);
    const biz = params.biz, args = body.args || {}, call = body.call || {};
    const b = await ctx.settings(biz), s = await getSettings(biz), tz = b.timezone || 'America/Toronto';
    const callerPhone = L.phone(args.phone) || L.phone(call.direction === 'outbound' ? call.to_number : call.from_number);
    const contactFor = async () => (await ctx.upsertContact(biz, { phone: callerPhone, name: args.name, source: 'call' })).contact;
    const markCall = async (outcome) => { if (!call.call_id) return; const [c] = await store.find(biz, 'calls', { provider_id: call.call_id }); if (c) await store.update(biz, 'calls', c.id, { outcome }); else await store.insert(biz, 'calls', { provider_id: call.call_id, status: 'live', outcome, from: callerPhone || null }); };
    switch (params.name) {
      case 'check_availability': {
        const open = await ctx.slots(biz, { from: args.date ? L.zoned(String(args.date).slice(0, 10), '00:00', tz) : undefined, days: args.date ? 1 : 3 });
        return { result: open.length ? 'Open times: ' + open.slice(0, 6).map(x => x.label).join(', ') : 'No open times then. Offer another day.' , slots: open.slice(0, 6) };
      }
      case 'book_appointment': {
        if (!callerPhone) return { result: 'I need a phone number to book.' };
        const contact = await contactFor();
        try {
          const out = await ctx.bookAppointment(biz, { contact, start: args.start, service: args.service, notes: args.notes, source: 'call' });
          await markCall(out.appointment.status === 'link_sent' ? 'link_sent' : 'booked');
          return { result: out.appointment.status === 'link_sent' ? 'I texted you the booking link.' : `Booked for ${L.fmtWhen(out.appointment.start, tz)}. A confirmation text is on its way.` };
        } catch (e) {
          if (e.status === 409) return { result: 'That time just got taken. Other times: ' + ((e.extra && e.extra.alternatives) || []).map(x => x.label).join(', ') };
          throw e;
        }
      }
      case 'send_booking_link': {
        const link = (b.booking && b.booking.link) || b.booking_link; if (!link || !callerPhone) return { result: 'No booking link is set up.' };
        const contact = await contactFor(); const sent = await ctx.sendSms(biz, contact, `Book with ${b.name} here: ${link}`);
        await markCall('link_sent');
        return { result: sent.ok ? 'Sent the link by text.' : 'I could not text right now; I will make sure someone follows up.' };
      }
      case 'take_order': {
        if (!ctx.mod.orders) return { result: 'Orders are not set up.' };
        const contact = await contactFor();
        const out = await ctx.createOrder(biz, { contact, items: args.items || [], notes: args.notes, pickup: args.pickup !== false, source: 'call' });
        await markCall('order');
        return { result: `Order placed: ${out.summary}. Total ${(out.order.total_cents / 100).toFixed(2)} dollars. Ready in about ${out.order.ready_in_min} minutes.` };
      }
      case 'take_message': {
        const contact = callerPhone ? await contactFor() : null;
        const task = await store.insert(biz, 'tasks', { title: 'Call back: ' + (L.str(args.message, 180) || 'caller left a message'), contact_id: contact && contact.id, due_at: null, done: false, by: 'donna' });
        await ctx.event(biz, 'message.taken', { contact_id: contact && contact.id, task_id: task.id, text: L.str(args.message, 300) });
        await markCall('message');
        return { result: 'Message taken. The owner will call back.' };
      }
      case 'transfer_check': {
        const reason = args.reason || 'asks_for_owner';
        const number = s.transfer_number || b.owner_phone;
        const allowed = number && s.owner_available !== false && (s.transfer_when || []).includes(reason);
        if (allowed) await markCall('transferred');
        return allowed ? { result: 'transfer', transfer_number: number } : { result: 'Owner is not available right now. Offer to book a time or take a message.', availability: s.availability_note || '' };
      }
      case 'lookup_caller': {
        const c = callerPhone ? await ctx.findContact(biz, { phone: callerPhone }) : null;
        return { result: c ? `Known caller ${c.name || ''}. Notes: ${(c.memory || []).slice(-3).map(m => m.fact).join('; ')}` : 'New caller.' };
      }
      default: throw L.notFound('unknown function');
    }
  }, 'hook');

  // Outbound speed-to-lead call (used by automations). Respects the outbound feature switch.
  ctx.callLead = async (tenant, contact, reason = 'new_lead') => {
    if (!(await ctx.featureOn(tenant, 'outbound'))) return { ok: false, error: 'outbound calls not switched on' };
    if (!contact.phone || (contact.consent && contact.consent.opted_out)) return { ok: false, error: 'cannot call this contact' };
    // Warm leads only: the person reached out (form, call, text, DM, booking) or is a customer. Never cold lists.
    if (!contact.consent || !['express', 'implied'].includes(contact.consent.sms)) return { ok: false, error: 'AI calls only go to people who contacted the business' };
    const b = await ctx.settings(tenant);
    const res = await ctx.integrations.call(tenant, contact.phone, { business_name: b.name, caller_name: contact.name || '', reason });
    const rec = await store.insert(tenant, 'calls', { direction: 'outbound', to: contact.phone, contact_id: contact.id, status: res.ok ? 'dialing' : res.not_connected ? 'not_connected' : 'failed', provider_id: res.provider_id || null, reason, error: res.ok ? null : res.error || null });
    await ctx.event(tenant, 'call.outbound', { contact_id: contact.id, call_id: rec.id, status: rec.status });
    return { ok: !!res.ok, call: rec };
  };
  r.post('/b/:biz/contacts/:id/call', async ({ params }) => {
    const c = await store.get(params.biz, 'contacts', params.id); if (!c) throw L.notFound('contact not found');
    return ctx.callLead(params.biz, c, 'owner_request');
  });
};
