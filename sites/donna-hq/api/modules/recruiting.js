'use strict';
// Recruiting funnel: job posts, a public application form endpoint, applicant pipeline, interview booking text, stats.
module.exports = (r, ctx) => {
  const { store, L } = ctx;
  const STAGES = ['Applied', 'Screened', 'Interview', 'Offer', 'Hired', 'Rejected'];

  r.get('/b/:biz/jobs-posts', async ({ params }) => store.find(params.biz, 'job_posts', {}));
  r.post('/b/:biz/jobs-posts', async ({ params, body }) => {
    await ctx.requireFeature(params.biz, 'recruiting');
    L.need(body, 'title');
    return store.insert(params.biz, 'job_posts', { title: L.str(body.title, 120), description: L.str(body.description, 5000), location: L.str(body.location, 120), pay: L.str(body.pay, 120), questions: (body.questions || []).slice(0, 10).map(q => L.str(q, 200)), status: 'open' });
  });
  r.patch('/b/:biz/jobs-posts/:id', async ({ params, body }) => { const j = await store.update(params.biz, 'job_posts', params.id, L.pick(body, ['title', 'description', 'location', 'pay', 'status'])); if (!j) throw L.notFound(); return j; });

  // Public: the application form on the website / ad landing page posts here.
  r.post('/public/:biz/apply/:jobId', async ({ params, body }) => {
    const b = await ctx.settings(params.biz); if (!b || !b.features || !b.features.recruiting) throw L.notFound();
    const job = await store.get(params.biz, 'job_posts', params.jobId); if (!job || job.status !== 'open') throw L.notFound('this job is closed');
    if (body.website_url) return { ok: true };            // honeypot: bots fill hidden fields
    L.need(body, 'name'); if (!L.phone(body.phone) && !L.email(body.email)) throw L.bad('phone or email required');
    const { contact } = await ctx.upsertContact(params.biz, { name: body.name, phone: body.phone, email: body.email, source: 'apply', tags: ['applicant'], no_lead_event: true });
    const app = await store.insert(params.biz, 'applicants', { contact_id: contact.id, job_id: job.id, job_title: job.title, name: L.str(body.name, 120), answers: (body.answers || []).slice(0, 10).map(a => L.str(a, 1000)), stage: 'Applied', utm_source: L.str(body.utm_source, 60) || null, utm_campaign: L.str(body.utm_campaign, 120) || null });
    await ctx.event(params.biz, 'applicant.new', { contact_id: contact.id, applicant_id: app.id, job_id: job.id });
    const link = (b.booking && b.booking.link) || b.booking_link;
    if (link) await ctx.sendSms(params.biz, contact, `Thanks for applying to ${job.title} at ${b.name}! Book a quick intro call here: ${link}`);
    return { ok: true };
  }, 'public');

  r.get('/b/:biz/applicants', async ({ params, query }) => {
    const f = {}; if (query.job_id) f.job_id = query.job_id; if (query.stage) f.stage = query.stage;
    return store.find(params.biz, 'applicants', f, { limit: 500 });
  });
  r.patch('/b/:biz/applicants/:id', async ({ params, body }) => {
    const a = await store.get(params.biz, 'applicants', params.id); if (!a) throw L.notFound('applicant not found');
    if (body.stage && !STAGES.includes(body.stage)) throw L.bad('stage must be one of ' + STAGES.join(', '));
    const out = await store.update(params.biz, 'applicants', a.id, L.pick(body, ['stage', 'rating', 'notes']));
    if (body.stage && body.stage !== a.stage) await ctx.event(params.biz, 'applicant.stage', { contact_id: a.contact_id, applicant_id: a.id, to: body.stage });
    return out;
  });
  r.get('/b/:biz/recruiting/stats', async ({ params }) => {
    await ctx.requireFeature(params.biz, 'recruiting');
    const apps = await store.find(params.biz, 'applicants', {}, { limit: 5000 });
    const by = (k) => apps.reduce((m, a) => { const v = a[k] || 'unknown'; m[v] = (m[v] || 0) + 1; return m; }, {});
    const since7 = new Date(Date.parse(ctx.now()) - 7 * 864e5).toISOString();
    return { total: apps.length, last_7_days: apps.filter(a => a.created_at >= since7).length, by_stage: Object.fromEntries(STAGES.map(s => [s, apps.filter(a => a.stage === s).length])), by_job: by('job_title'), by_source: by('utm_source'),
      hire_rate: apps.length ? +(apps.filter(a => a.stage === 'Hired').length / apps.length).toFixed(3) : 0 };
  });
};
