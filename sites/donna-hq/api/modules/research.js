'use strict';
// Real estate office: the market researcher (owner, Dec 13 2026: "there should never not be enough data ... find a way to get the
// data"). For each deal worth a call, an AI with web search and page reading works down a ladder of sources until it has a value,
// and ALWAYS returns a number (after-repair value with a low-high range), saying which rung it came from and how sure it is:
//   1 recent SOLD prices nearby (public pages)   2 similar active listings nearby, cut to sold level   3 government assessed value
//   x the local market-to-assessment ratio      4 the local real estate board's monthly stats for that area and type, adjusted
//   for size / beds / baths / lot / floors       5 wider: nearest similar towns, then regional numbers
// Only public pages; nothing behind a login; every comp and figure carries its link. The scorecard proves (or disproves) it:
// each estimate is later checked against a real sold value, and the numbers count as proven at 10+ checks with the typical miss <= 8%.
//
//   POST /admin/re/research                 { mode?: 'cheap' (default) | 'deep' (before an offer), address, city, province, type?, beds?, baths?, sqft?, lot?, floors?, asking?, description?, listing_url? }
//   POST /admin/re/research/:id/verify      { sold_value }   the real number (realtor / HouseSigma / sold record)
//   GET  /admin/re/scorecard                 how accurate the estimates have been
const L = require('../lib');

const T = 'realestate';
// Owner (Dec 13 2026): cheap by default (~3-5 cents a lead); deep only right before an offer (~20-30 cents).
const MODES = { cheap: { model: 'claude-haiku-5-5', search: 3, fetch: 2, retry_search: 2, retry_fetch: 1 }, deep: { model: 'claude-sonnet-5-5', search: 8, fetch: 6, retry_search: 6, retry_fetch: 4 } };

const SYSTEM = `You are the market researcher for a real estate wholesaler in Canada. For one property, find what a flipper would resell it for after repairs (ARV), using only public web pages (no logins). You MUST always return a number: never "not enough data". Work down this ladder and stop at the first rung that gives a defensible value, but use lower rungs to cross-check:
1. SOLD prices of similar homes nearby in the last 12 months (public sold pages, "just sold" posts, news, municipal or provincial sale records).
2. Similar ACTIVE listings nearby; asking prices run above sold, so cut them to sold level (typically 2-5% lower) and say so.
3. Government ASSESSED value of this property or its neighbours, times the local market-to-assessment ratio.
4. The local real estate board's latest monthly statistics (average or benchmark price) for the area and home type, adjusted for size, bedrooms, bathrooms, lot size, number of floors and condition.
5. Wider: the nearest comparable towns, then regional or provincial numbers, adjusted.
Rules: compare like with like (type, bedrooms, bathrooms, square footage, lot size, floors). For rural homes weigh lot size and acreage heavily. ARV assumes the home is fixed up, not as-is. Every comp and statistic must carry the URL you read it from; never invent an address, price or link. If a figure is your own adjustment, label it as such. Confidence: HIGH (3+ close sold comps), MEDIUM (sold or active comps with adjustments), LOW (assessment or board stats), ROUGH (wider regional numbers).
Also estimate repairs to bring it to resale condition from the description (light ~15000, medium ~35000, heavy ~60000, structural 90000+), and typical monthly rent if you find it.
Return ONLY JSON: {"arv": number, "arv_low": number, "arv_high": number, "confidence": "HIGH|MEDIUM|LOW|ROUGH", "rung": 1-5, "method": "one sentence", "sold_comps": [{"address": "", "price": 0, "date": "", "beds": null, "sqft": null, "url": ""}], "active_comps": [{"address": "", "price": 0, "url": ""}], "assessed_value": null, "assessed_url": "", "area_stats": {"figure": "", "url": ""}, "repairs_estimate": number, "repairs_why": "", "rent_estimate": null, "days_on_market": "", "trend": "", "notes": ""}`;

module.exports = (r, ctx) => {
  const { store } = ctx;
  const parse = t => { if (ctx.officeJson) return ctx.officeJson(t); try { return JSON.parse(String(t).slice(String(t).indexOf('{'), String(t).lastIndexOf('}') + 1)); } catch { return null; } };

  async function research(b) {
    const address = L.str(b.address, 200); if (!address) throw L.bad('address is required');
    const m = MODES[b.mode === 'deep' ? 'deep' : 'cheap'];
    const facts = { address, city: L.str(b.city, 80), province: L.str(b.province, 40), type: L.str(b.type, 40), beds: b.beds, baths: b.baths, sqft: b.sqft, lot: L.str(b.lot, 60), floors: b.floors, asking: L.num(b.asking, 0) || null, description: L.str(b.description, 2000), listing_url: L.str(b.listing_url, 500) };
    const user = `Property:\n${Object.entries(facts).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k}: ${v}`).join('\n')}\nToday: ${ctx.now().slice(0, 10)}`;
    let res = await ctx.integrations.ai(T, SYSTEM, user, 2500, { model: m.model, web: { search: m.search, fetch: m.fetch } });
    let j = res.ok ? parse(res.text) : null;
    if (!j || !(L.num(j.arv, 0) > 0)) {   // never blank: one more pass told what was missing
      const again = await ctx.integrations.ai(T, SYSTEM, `${user}\n\nYour last answer had no usable ARV. Go further down the ladder (rungs 4-5: board statistics, nearby towns, regional numbers) and return a number.`, 2500, { model: m.model, web: { search: m.retry_search, fetch: m.retry_fetch } });
      const j2 = again.ok ? parse(again.text) : null; if (j2 && L.num(j2.arv, 0) > 0) { j = j2; res = again; }
    }
    if (!j || !(L.num(j.arv, 0) > 0)) throw new L.HttpError(502, 'the researcher could not reach the web just now; it retries on the next run');
    const n = k => Math.round(L.num(j[k], 0)) || null;
    const arv = n('arv'), low = Math.min(n('arv_low') || arv, arv), high = Math.max(n('arv_high') || arv, arv);
    const keepUrl = list => (Array.isArray(list) ? list : []).filter(c => c && /^https?:\/\//.test(String(c.url || ''))).slice(0, 8);
    const rec = { ...facts, arv, arv_low: low, arv_high: high, confidence: ['HIGH', 'MEDIUM', 'LOW', 'ROUGH'].includes(j.confidence) ? j.confidence : 'ROUGH', rung: Math.min(5, Math.max(1, L.num(j.rung, 5))),
      method: L.str(j.method, 300), sold_comps: keepUrl(j.sold_comps), active_comps: keepUrl(j.active_comps), assessed_value: n('assessed_value'), assessed_url: L.str(j.assessed_url, 500) || null,
      area_stats: j.area_stats && typeof j.area_stats === 'object' ? { figure: L.str(j.area_stats.figure, 300), url: L.str(j.area_stats.url, 500) } : null,
      repairs_estimate: n('repairs_estimate') || 0, repairs_why: L.str(j.repairs_why, 300), rent_estimate: n('rent_estimate'), days_on_market: L.str(j.days_on_market, 100), trend: L.str(j.trend, 200), notes: L.str(j.notes, 600),
      mode: b.mode === 'deep' ? 'deep' : 'cheap', cost_cents: res.cost_cents || 0, at: ctx.now() };
    return store.insert(T, 'deal_research', rec);
  }

  function lines(x) {
    const $ = v => '$' + Math.round(v).toLocaleString('en-CA');
    const out = [`🔎 Market research: ARV ${$(x.arv)} (range ${$(x.arv_low)} to ${$(x.arv_high)}), ${x.confidence} confidence, ${x.method}`];
    for (const c of x.sold_comps.slice(0, 3)) out.push(`• Sold: ${c.address || 'nearby'} ${c.price ? $(c.price) : ''} ${c.date || ''} ${c.url}`);
    if (!x.sold_comps.length) for (const c of x.active_comps.slice(0, 2)) out.push(`• Listed: ${c.address || 'nearby'} ${c.price ? $(c.price) : ''} ${c.url}`);
    if (x.assessed_value) out.push(`• Assessed: ${$(x.assessed_value)}${x.assessed_url ? ' ' + x.assessed_url : ''}`);
    if (x.area_stats && x.area_stats.figure) out.push(`• Area: ${x.area_stats.figure}${x.area_stats.url ? ' ' + x.area_stats.url : ''}`);
    if (x.repairs_estimate) out.push(`• Repairs: ~${$(x.repairs_estimate)}${x.repairs_why ? ` (${x.repairs_why})` : ''}`);
    if (x.rent_estimate) out.push(`• Rent: ~${$(x.rent_estimate)}/month`);
    return out;
  }

  async function scorecard() {
    const checked = (await store.find(T, 'deal_research', {}, { limit: 2000 })).filter(x => x.sold_value);
    const errs = checked.map(x => Math.abs(x.arv - x.sold_value) / x.sold_value).sort((a, b) => a - b);
    const median = errs.length ? errs[Math.floor(errs.length / 2)] : null;
    return { checked: checked.length, typical_miss_pct: median == null ? null : +(median * 100).toFixed(1), within_8pct: errs.filter(e => e <= 0.08).length,
      proven: checked.length >= 10 && median <= 0.08, needed: Math.max(0, 10 - checked.length) };
  }

  r.post('/admin/re/research', async ({ body }) => research(body || {}), 'admin');
  r.post('/admin/re/research/:id/verify', async ({ params, body }) => {
    const v = Math.round(L.num(body.sold_value, 0)); if (!(v > 0)) throw L.bad('sold_value');
    const x = await store.get(T, 'deal_research', params.id); if (!x) throw L.notFound('no research with that id');
    await store.update(T, 'deal_research', x.id, { sold_value: v, miss_pct: +((x.arv - v) / v * 100).toFixed(1), verified_at: ctx.now() });
    return scorecard();
  }, 'admin');
  r.get('/admin/re/scorecard', async () => scorecard(), 'admin');

  ctx.reResearch = research; ctx.reResearchLines = lines;
  return { research, lines, scorecard };
};
