'use strict';
// Automations: ready-made recipes (speed-to-lead, missed-call text-back, review request, no-show rebook),
// custom follow-up sequences that stop when the person replies or books, and text campaigns (consent-checked).
// Everything time-based goes through one job queue ("jobs" collection) that tick() runs.
module.exports = (r, ctx) => {
  const { store, L } = ctx;

  const RECIPES = {
    speed_to_lead:  { feature: 'followups', on: true,  delay_min: 0,  text: 'Hi {first}, thanks for reaching out to {business}! What can we help you with? You can also book here: {link}', call: true },
    missed_call:    { feature: 'followups', on: true,  delay_min: 1,  text: 'Sorry we missed your call at {business}! How can we help? Reply here or book: {link}' },
    review_request: { feature: 'reviews',   on: true,  delay_min: 60, text: 'Thanks for choosing {business}, {first}! Would you leave us a quick review? {review}' },
    no_show:        { feature: 'followups', on: true,  delay_min: 30, text: 'Hi {first}, we missed you today at {business}. Want to pick a new time? {link}' },
  };

  async function settings(tenant) {
    const [s] = await store.find(tenant, 'automation_settings', {});
    const out = {}; for (const [k, v] of Object.entries(RECIPES)) out[k] = { ...v, ...((s && s.recipes && s.recipes[k]) || {}) };
    return { id: s && s.id, recipes: out };
  }
  function fill(text, b, c) {
    const first = ((c && c.name) || '').split(' ')[0] || 'there';
    const link = (b.booking && b.booking.link) || b.booking_link || b.website || '';
    return String(text).replace(/\{first\}/g, first).replace(/\{business\}/g, b.name).replace(/\{link\}/g, link).replace(/\{review\}/g, b.review_link || '').replace(/\s+$/, '');
  }
  const schedule = (tenant, type, payload, delayMin = 0) => store.insert(tenant, 'jobs', { type, payload, run_at: L.addMin(ctx.now(), delayMin), status: 'pending', tries: 0 });
  ctx.schedule = schedule;

  // ---- triggers -----------------------------------------------------------------------------
  ctx.on('lead.new', async (t, ev) => {
    if (!(await ctx.featureOn(t, 'followups'))) return;
    const s = (await settings(t)).recipes.speed_to_lead;
    // a caller is already on the phone with Donna, so no speed-to-lead for them
    if (s.on && ev.source !== 'call') await schedule(t, 'recipe', { recipe: 'speed_to_lead', contact_id: ev.contact_id }, s.delay_min);
    await enrollMatching(t, 'lead.new', ev);
  });
  ctx.on('call.missed', async (t, ev) => { if (!ev.contact_id || !(await ctx.featureOn(t, 'followups'))) return; const s = (await settings(t)).recipes.missed_call; if (s.on) await schedule(t, 'recipe', { recipe: 'missed_call', contact_id: ev.contact_id }, s.delay_min); });
  ctx.on('appointment.completed', async (t, ev) => { if (!(await ctx.featureOn(t, 'reviews'))) return; const s = (await settings(t)).recipes.review_request; if (s.on) await schedule(t, 'recipe', { recipe: 'review_request', contact_id: ev.contact_id }, s.delay_min); });
  ctx.on('order.created', async (t, ev) => { if (!(await ctx.featureOn(t, 'reviews'))) return; const s = (await settings(t)).recipes.review_request; if (s.on) await schedule(t, 'recipe', { recipe: 'review_request', contact_id: ev.contact_id }, s.delay_min); });
  ctx.on('appointment.no_show', async (t, ev) => { if (!(await ctx.featureOn(t, 'followups'))) return; const s = (await settings(t)).recipes.no_show; if (s.on) await schedule(t, 'recipe', { recipe: 'no_show', contact_id: ev.contact_id }, s.delay_min); });
  ctx.on('contact.stage', async (t, ev) => enrollMatching(t, 'contact.stage', ev));
  // replies and bookings stop sequences
  const stopFor = async (t, contactId, why) => { for (const e of await store.find(t, 'enrollments', { contact_id: contactId, status: 'active' })) await store.update(t, 'enrollments', e.id, { status: 'stopped', stopped_because: why }); };
  ctx.on('message.in', (t, ev) => stopFor(t, ev.contact_id, 'replied'));
  ctx.on('appointment.booked', (t, ev) => stopFor(t, ev.contact_id, 'booked'));
  ctx.on('contact.opted_out', (t, ev) => stopFor(t, ev.contact_id, 'opted_out'));

  async function enrollMatching(t, trigger, ev) {
    if (!(await ctx.featureOn(t, 'followups'))) return;
    for (const seq of await store.find(t, 'sequences', { active: true, trigger })) {
      if (trigger === 'contact.stage' && seq.stage && seq.stage !== ev.to) continue;
      if (seq.source && ev.source && seq.source !== ev.source) continue;
      await enroll(t, seq, ev.contact_id);
    }
  }
  async function enroll(t, seq, contactId) {
    const [already] = await store.find(t, 'enrollments', { contact_id: contactId, sequence_id: seq.id, status: 'active' });
    if (already) return already;
    const e = await store.insert(t, 'enrollments', { contact_id: contactId, sequence_id: seq.id, step: 0, status: 'active' });
    if (seq.steps.length) await schedule(t, 'step', { enrollment_id: e.id }, +seq.steps[0].delay_min || 0);
    return e;
  }

  // ---- job runner ---------------------------------------------------------------------------
  async function run(t, job) {
    const b = await ctx.settings(t); if (!b) return 'no business';
    if (job.type === 'recipe') {
      const s = (await settings(t)).recipes[job.payload.recipe]; if (!s || !s.on) return 'recipe off';
      const c = await store.get(t, 'contacts', job.payload.contact_id); if (!c) return 'contact gone';
      if (job.payload.recipe === 'review_request' && !b.review_link) return 'no review link set';
      const res = await ctx.sendSms(t, c, fill(s.text, b, c), { meta: { recipe: job.payload.recipe } });
      if (job.payload.recipe === 'speed_to_lead' && s.call) await ctx.callLead(t, c, 'new_lead');
      return res.ok ? 'sent' : res.not_connected ? 'not_connected' : res.error;
    }
    if (job.type === 'step') {
      const e = await store.get(t, 'enrollments', job.payload.enrollment_id); if (!e || e.status !== 'active') return 'not active';
      const seq = await store.get(t, 'sequences', e.sequence_id); if (!seq || !seq.active) return 'sequence off';
      const step = seq.steps[e.step]; const c = await store.get(t, 'contacts', e.contact_id);
      if (!step || !c) { await store.update(t, 'enrollments', e.id, { status: 'done' }); return 'done'; }
      let res = 'skipped';
      if (step.channel === 'sms') { const x = await ctx.sendSms(t, c, fill(step.text, b, c), { meta: { sequence_id: seq.id } }); res = x.ok ? 'sent' : x.not_connected ? 'not_connected' : x.error; }
      if (step.channel === 'call') { const x = await ctx.callLead(t, c, 'follow_up'); res = x.ok ? 'called' : x.error || 'not_connected'; }
      if (step.channel === 'task') { await store.insert(t, 'tasks', { title: fill(step.text, b, c), contact_id: c.id, done: false, by: 'donna' }); res = 'task'; }
      const next = e.step + 1;
      if (next < seq.steps.length) { await store.update(t, 'enrollments', e.id, { step: next }); await schedule(t, 'step', { enrollment_id: e.id }, +seq.steps[next].delay_min || 0); }
      else await store.update(t, 'enrollments', e.id, { step: next, status: 'done' });
      return res;
    }
    if (job.type === 'campaign') return sendCampaign(t, job.payload.campaign_id);
    return 'unknown job';
  }
  async function tick() {
    let ran = 0;
    for (const t of await store.tenants()) {
      const due = await store.find(t, 'jobs', { status: 'pending', run_at: { lte: ctx.now() } }, { order: 'run_at', asc: true, limit: 50 });
      for (const job of due) {
        // claim first so a slow send can't run twice
        await store.update(t, 'jobs', job.id, { status: 'running', tries: (job.tries || 0) + 1 });
        let result; try { result = await run(t, job); } catch (e) { result = 'error: ' + e.message; }
        const failed = typeof result === 'string' && result.startsWith('error') && (job.tries || 0) < 2;
        await store.update(t, 'jobs', job.id, failed ? { status: 'pending', run_at: L.addMin(ctx.now(), 5), result } : { status: 'done', result, done_at: ctx.now() });
        ran++;
      }
    }
    return { jobs: ran };
  }

  // ---- campaigns ----------------------------------------------------------------------------
  async function audience(t, f = {}) {
    const filter = {}; if (f.tag) filter.tags = { has: f.tag }; if (f.stage) filter.stage = f.stage; if (f.customers_only) filter.customer = true;
    return (await store.find(t, 'contacts', filter, { limit: 5000 })).filter(c => c.phone && ctx.canMarket(c));
  }
  async function sendCampaign(t, id) {
    const cam = await store.get(t, 'campaigns', id); if (!cam || cam.status === 'sent') return 'not pending';
    const b = await ctx.settings(t); const people = await audience(t, cam.audience);
    let sent = 0, notConnected = 0, failed = 0;
    for (const c of people.slice(0, cam.max || 1000)) {
      const res = await ctx.sendSms(t, c, fill(cam.text, b, c), { kind: 'marketing', meta: { campaign_id: id } });
      res.ok ? sent++ : res.not_connected ? notConnected++ : failed++;
    }
    await store.update(t, 'campaigns', id, { status: 'sent', sent_at: ctx.now(), stats: { audience: people.length, sent, not_connected: notConnected, failed } });
    await ctx.event(t, 'campaign.sent', { campaign_id: id, sent });
    return `sent ${sent}`;
  }

  // ---- endpoints ----------------------------------------------------------------------------
  r.get('/b/:biz/automations', async ({ params }) => (await settings(params.biz)).recipes);
  r.patch('/b/:biz/automations/:recipe', async ({ params, body }) => {
    if (!RECIPES[params.recipe]) throw L.notFound('no such automation');
    const s = await settings(params.biz); const [row] = await store.find(params.biz, 'automation_settings', {});
    const cur = (row && row.recipes) || {};
    const upd = { ...(cur[params.recipe] || {}), ...L.pick(body, ['on', 'text', 'delay_min', 'call']) };
    if (upd.text !== undefined) upd.text = L.str(upd.text, 600);
    const recipes = { ...cur, [params.recipe]: upd };
    row ? await store.update(params.biz, 'automation_settings', row.id, { recipes }) : await store.insert(params.biz, 'automation_settings', { recipes });
    return { ...s.recipes[params.recipe], ...upd };
  });
  r.get('/b/:biz/sequences', async ({ params }) => store.find(params.biz, 'sequences', {}));
  r.post('/b/:biz/sequences', async ({ params, body }) => {
    await ctx.requireFeature(params.biz, 'followups');
    L.need(body, 'name', 'steps');
    if (!['lead.new', 'contact.stage', 'manual'].includes(body.trigger || 'manual')) throw L.bad('trigger must be lead.new, contact.stage or manual');
    const steps = (body.steps || []).slice(0, 20).map(s => ({ delay_min: Math.max(0, L.num(s.delay_min)), channel: ['sms', 'call', 'task'].includes(s.channel) ? s.channel : 'sms', text: L.str(s.text, 600) || '' }));
    if (!steps.length) throw L.bad('at least one step');
    return store.insert(params.biz, 'sequences', { name: L.str(body.name, 100), trigger: body.trigger || 'manual', stage: L.str(body.stage, 40) || null, source: L.str(body.source, 40) || null, steps, active: body.active !== false });
  });
  r.patch('/b/:biz/sequences/:id', async ({ params, body }) => { const s = await store.update(params.biz, 'sequences', params.id, L.pick(body, ['name', 'active'])); if (!s) throw L.notFound(); return s; });
  r.post('/b/:biz/sequences/:id/enroll', async ({ params, body }) => {
    const seq = await store.get(params.biz, 'sequences', params.id); if (!seq) throw L.notFound('sequence not found');
    L.need(body, 'contact_id'); if (!(await store.get(params.biz, 'contacts', body.contact_id))) throw L.notFound('contact not found');
    return enroll(params.biz, seq, body.contact_id);
  });
  r.get('/b/:biz/campaigns', async ({ params }) => store.find(params.biz, 'campaigns', {}));
  r.post('/b/:biz/campaigns', async ({ params, body }) => {
    await ctx.requireFeature(params.biz, 'campaigns');
    L.need(body, 'name', 'text');
    const b = await ctx.settings(params.biz);
    if (!b.address) throw L.bad('set the business mailing address first (required on marketing texts)');
    const aud = L.pick(body.audience || {}, ['tag', 'stage', 'customers_only']);
    const cam = await store.insert(params.biz, 'campaigns', { name: L.str(body.name, 100), text: L.str(body.text, 600), audience: aud, status: 'draft', max: Math.min(L.num(body.max, 1000), 5000) });
    return { ...cam, audience_size: (await audience(params.biz, aud)).length };
  });
  r.post('/b/:biz/campaigns/:id/send', async ({ params, body }) => {
    const cam = await store.get(params.biz, 'campaigns', params.id); if (!cam) throw L.notFound('campaign not found');
    if (cam.status !== 'draft') throw L.bad('already ' + cam.status);
    const at = body.at && !isNaN(Date.parse(body.at)) ? new Date(body.at).toISOString() : ctx.now();
    await store.update(params.biz, 'campaigns', cam.id, { status: 'scheduled', scheduled_for: at });
    await store.insert(params.biz, 'jobs', { type: 'campaign', payload: { campaign_id: cam.id }, run_at: at, status: 'pending', tries: 0 });
    return { scheduled_for: at };
  });
  r.get('/b/:biz/jobs', async ({ params, query }) => store.find(params.biz, 'jobs', query.status ? { status: query.status } : {}, { limit: 100 }));

  return { tick, settings, RECIPES };
};
