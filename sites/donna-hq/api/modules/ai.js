'use strict';
// Donna's brain inside the app: "Ask Donna" (owner questions answered from the business's own data),
// drafted replies for texts and DMs, optional automatic text replies. Without an AI key it falls back to
// plain, honest template answers instead of failing.
module.exports = (r, ctx) => {
  const { store, L } = ctx;

  async function snapshot(t) {
    const b = await ctx.settings(t);
    const since7 = new Date(Date.parse(ctx.now()) - 7 * 864e5).toISOString();
    const [calls, appts, contacts, orders, tasks] = await Promise.all([
      store.find(t, 'calls', { created_at: { gte: since7 } }, { limit: 300 }),
      store.find(t, 'appointments', { start: { gte: ctx.now() } }, { order: 'start', asc: true, limit: 20 }),
      store.find(t, 'contacts', {}, { order: 'last_activity', limit: 300 }),
      store.find(t, 'orders', { created_at: { gte: since7 } }, { limit: 300 }),
      store.find(t, 'tasks', { done: false }, { limit: 30 }),
    ]);
    const stageCounts = contacts.reduce((m, c) => { m[c.stage] = (m[c.stage] || 0) + 1; return m; }, {});
    return {
      business: L.pick(b, ['name', 'industry', 'timezone', 'hours', 'services', 'about']),
      last_7_days: { calls: calls.length, missed: calls.filter(c => c.outcome === 'missed').length, booked_on_calls: calls.filter(c => c.outcome === 'booked').length, orders: orders.length, order_revenue_cents: orders.reduce((s, o) => s + (o.total_cents || 0), 0), new_contacts: contacts.filter(c => c.created_at >= since7).length },
      upcoming_appointments: appts.map(a => ({ when: L.fmtWhen(a.start, b.timezone), who: a.contact_name, service: a.service, status: a.status })),
      pipeline: stageCounts, open_tasks: tasks.map(x => x.title),
      recent_calls: calls.slice(0, 10).map(c => ({ at: c.created_at, outcome: c.outcome, summary: (c.summary || '').slice(0, 200) })),
    };
  }

  r.post('/b/:biz/ask', async ({ params, body }) => {
    L.need(body, 'question');
    const snap = await snapshot(params.biz);
    const res = await ctx.integrations.ai(params.biz,
      'You are Donna, the AI assistant inside this business owner\'s app. Answer only from the data given. Be short and plain. If the data does not say, say you don\'t know. Never invent numbers.',
      `Business data (JSON):\n${JSON.stringify(snap)}\n\nOwner's question: ${L.str(body.question, 1000)}`, 500);
    if (res.ok) { await ctx.recordUsage(params.biz, { kind: 'ai_tokens', qty: ((res.usage || {}).input_tokens || 0) + ((res.usage || {}).output_tokens || 0) }); return { answer: res.text }; }
    const d = snap.last_7_days;
    return { answer: `Last 7 days: ${d.calls} calls (${d.missed} missed, ${d.booked_on_calls} booked), ${d.new_contacts} new contacts, ${d.orders} orders. ${snap.upcoming_appointments.length} upcoming appointments.`, ai: res.not_connected ? 'not connected: showing the numbers only' : 'unavailable' };
  });

  // Reply to a customer's text/DM in the business's voice, from its own knowledge. Returns null if nothing safe to say.
  ctx.draftReply = async (t, contact, text, channel = 'sms') => {
    const b = await ctx.settings(t); const rs = await ctx.receptionistSettings(t);
    const link = (b.booking && b.booking.link) || b.booking_link || '';
    const history = (await store.find(t, 'messages', { contact_id: contact.id }, { limit: 10 })).reverse().map(m => `${m.direction === 'in' ? 'Customer' : 'Business'}: ${m.body}`).join('\n');
    const res = await ctx.integrations.ai(t,
      `You reply to customer messages for ${b.name} (${b.industry || 'local business'}) on ${channel}. Be warm, brief (max 2 sentences), and move toward booking or answering. Use only these facts; if unsure, offer to have someone follow up. Never make up prices or promises.\nFacts: ${(rs.knowledge || b.about || '').slice(0, 3000)}\nServices: ${JSON.stringify(b.services || [])}\nBooking link: ${link || 'none'}`,
      `${history}\nCustomer: ${text}\nReply:`, 200);
    if (res.ok && res.text) return res.text.slice(0, 600);
    if (res.not_connected) return `Thanks for reaching out to ${b.name}! ${link ? 'You can book here: ' + link + ' or ' : ''}reply with what you need and we'll get right back to you.`;
    return null;
  };

  r.post('/b/:biz/contacts/:id/draft-reply', async ({ params, body }) => {
    const c = await store.get(params.biz, 'contacts', params.id); if (!c) throw L.notFound('contact not found');
    const [last] = await store.find(params.biz, 'messages', { contact_id: c.id, direction: 'in' }, { limit: 1 });
    return { draft: await ctx.draftReply(params.biz, c, L.str(body.text, 1000) || (last && last.body) || '', last ? last.channel : 'sms') };
  });

  // Automatic replies to inbound texts: off by default (owners often text customers personally).
  r.get('/b/:biz/ai-settings', async ({ params }) => { const [s] = await store.find(params.biz, 'ai_settings', {}); return s || { sms_auto_reply: false }; });
  r.patch('/b/:biz/ai-settings', async ({ params, body }) => {
    const [s] = await store.find(params.biz, 'ai_settings', {}); const p = { sms_auto_reply: !!body.sms_auto_reply };
    return s ? store.update(params.biz, 'ai_settings', s.id, p) : store.insert(params.biz, 'ai_settings', p);
  });
  ctx.on('message.in', async (t, ev) => {
    if (ev.channel !== 'sms' || /^\s*c(onfirm)?\s*$/i.test(ev.text || '')) return;
    const [s] = await store.find(t, 'ai_settings', {}); if (!s || !s.sms_auto_reply) return;
    const c = await store.get(t, 'contacts', ev.contact_id); if (!c) return;
    const reply = await ctx.draftReply(t, c, ev.text || '', 'sms');
    if (reply) await ctx.sendSms(t, c, reply, { by: 'donna' });
  });

  return { snapshot };
};
