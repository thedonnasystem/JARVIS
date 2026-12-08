'use strict';
// Ads report: Meta ad results per day and campaign (pulled daily once Meta is connected, or entered by hand),
// matched against the leads and bookings that actually landed in the CRM. Plain numbers: spend, leads, cost per lead.
module.exports = (r, ctx) => {
  const { store, L } = ctx;
  const LEAD_ACTIONS = ['lead', 'onsite_conversion.lead_grouped', 'offsite_conversion.fb_pixel_lead', 'onsite_conversion.messaging_conversation_started_7d'];

  async function upsertDay(t, row) {
    const [cur] = await store.find(t, 'ad_metrics', { date: row.date, campaign: row.campaign });
    return cur ? store.update(t, 'ad_metrics', cur.id, row) : store.insert(t, 'ad_metrics', row);
  }
  async function sync(t, days = 7) {
    const until = new Date(ctx.now()).toISOString().slice(0, 10), since = new Date(Date.parse(ctx.now()) - days * 864e5).toISOString().slice(0, 10);
    const res = await ctx.integrations.metaAdInsights(t, since, until);
    if (!res.ok) return res;
    for (const x of res.rows) {
      const leads = (x.actions || []).filter(a => LEAD_ACTIONS.includes(a.action_type)).reduce((s, a) => s + L.num(a.value), 0);
      await upsertDay(t, { date: x.date_start, campaign: L.str(x.campaign_name, 120) || 'Campaign', spend_cents: Math.round(L.num(x.spend) * 100), impressions: L.num(x.impressions), clicks: L.num(x.clicks), leads, source: 'meta' });
    }
    await store.insert(t, 'ad_syncs', { at: ctx.now(), rows: res.rows.length });
    return { ok: true, rows: res.rows.length };
  }

  async function report(t, from, to) {
    const rows = (await store.find(t, 'ad_metrics', { date: { gte: from, lte: to } }, { order: 'date', asc: true, limit: 5000 }));
    const sum = k => rows.reduce((s, x) => s + (x[k] || 0), 0);
    const spend = sum('spend_cents'), clicks = sum('clicks'), impressions = sum('impressions'), metaLeads = sum('leads');
    const crmLeads = (await store.find(t, 'contacts', { tags: { has: 'ads' } }, { limit: 5000 })).filter(c => c.created_at.slice(0, 10) >= from && c.created_at.slice(0, 10) <= to);
    const booked = crmLeads.filter(c => ['Booked', 'Won'].includes(c.stage) || c.customer).length;
    const leads = Math.max(metaLeads, crmLeads.length);
    const byCampaign = {};
    for (const x of rows) { const c = byCampaign[x.campaign] = byCampaign[x.campaign] || { campaign: x.campaign, spend_cents: 0, leads: 0, clicks: 0 }; c.spend_cents += x.spend_cents || 0; c.leads += x.leads || 0; c.clicks += x.clicks || 0; }
    const cpl = leads ? Math.round(spend / leads) : null;
    const $ = c => '$' + (c / 100).toFixed(2);
    return {
      from, to, spend_cents: spend, impressions, clicks, leads, leads_in_crm: crmLeads.length, booked, cost_per_lead_cents: cpl,
      cost_per_booking_cents: booked ? Math.round(spend / booked) : null,
      campaigns: Object.values(byCampaign).map(c => ({ ...c, cost_per_lead_cents: c.leads ? Math.round(c.spend_cents / c.leads) : null })).sort((a, b) => b.spend_cents - a.spend_cents),
      summary: rows.length ? `You spent ${$(spend)} and got ${leads} lead${leads === 1 ? '' : 's'}${cpl !== null ? ` (${$(cpl)} each)` : ''}; ${booked} booked.` : 'No ad data yet for these dates.',
    };
  }

  r.get('/b/:biz/ads/report', async ({ params, query }) => {
    await ctx.requireFeature(params.biz, 'ads');
    const to = query.to || new Date(ctx.now()).toISOString().slice(0, 10);
    const from = query.from || new Date(Date.parse(to) - 29 * 864e5).toISOString().slice(0, 10);
    return report(params.biz, from, to);
  });
  r.post('/b/:biz/ads/sync', async ({ params, body }) => { await ctx.requireFeature(params.biz, 'ads'); return sync(params.biz, Math.min(L.num(body.days, 7), 90)); });
  r.post('/b/:biz/ads/manual', async ({ params, body }) => {
    await ctx.requireFeature(params.biz, 'ads');
    L.need(body, 'date');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(body.date)) throw L.bad('date must be YYYY-MM-DD');
    return upsertDay(params.biz, { date: body.date, campaign: L.str(body.campaign, 120) || 'Campaign', spend_cents: L.money(body.spend_cents !== undefined ? body.spend_cents : L.num(body.spend) * 100), impressions: L.num(body.impressions), clicks: L.num(body.clicks), leads: L.num(body.leads), source: 'manual' });
  });

  async function tick() {
    // once a day per business with ads switched on and Meta connected
    let synced = 0;
    for (const t of await store.tenants()) {
      if (!(await ctx.featureOn(t, 'ads'))) continue;
      const [last] = await store.find(t, 'ad_syncs', {}, { limit: 1 });
      if (last && Date.parse(ctx.now()) - Date.parse(last.at) < 20 * 3600e3) continue;
      const res = await sync(t, 3);
      if (res.ok) synced++;
      else if (res.not_connected) await store.insert(t, 'ad_syncs', { at: ctx.now(), rows: 0, not_connected: true });
    }
    return { synced };
  }
  return { tick, report, sync };
};
