'use strict';
// Real estate office: INBOUND sellers (owner, Dec 15 2026: "set up a pipeline system that will generate us inbound leads for
// properties"). Sellers come to us instead of us chasing them:
//   1. a public "sell your house as-is" page with a short form (the link goes in the Kijiji "we buy houses" ad, Meta ads, flyers)
//   2. the form asks for EXPRESS consent to calls and texts (not pre-ticked), so automated follow-up is fully legal (CASL + CRTC)
//   3. every lead: owner alerted in Telegram at once, market research queued first in line, Mike calls back within minutes
//      (in calling hours) once the owner has approved the callback opener, the confirmation text goes out once approved + P.O. box
//   4. inbound leads are handed to the wholesale pipeline (one pipeline) by the daily feed
//   GET  /public/re/sell                 the page          POST /public/re/sell   the form (JSON or form-encoded)
//   GET  /public/re/feed/inbound         Bearer RE_FEED_TOKEN: inbound leads for the pipeline
//   GET/PATCH /admin/re/sellers/settings  { brand, headline, form_opener, form_opener_ok, confirm_text, confirm_text_ok, contact_email }
//   GET  /admin/re/sellers                the leads
const L = require('../lib');

const T = 'realestate';
const DEFAULTS = {
  brand: 'Mo Alafandi',
  headline: 'Sell your house as-is. No repairs, no realtor commission.',
  sub: 'Tell us about the property and we’ll get back to you with an offer. You pick the closing date.',
  // Drafts built from the owner's own opener; held (not used) until he approves the wording (form_opener_ok / confirm_text_ok).
  form_opener: 'Hey this is Mike, calling on behalf of Mo Alafandi, regarding your property at {address}. You asked us for an offer.',
  form_opener_ok: false,
  confirm_text: 'Hey {name}, this is Mike with Mo Alafandi. Got your request about {address}. We’ll call you shortly. Mo Alafandi, {mailing_address}. Reply STOP to opt out.',
  confirm_text_ok: false,
  contact_email: '',
};
const CONDITIONS = ['Move-in ready', 'Needs some updates', 'Needs major repairs', 'Not livable / damaged'];
const TIMELINES = ['ASAP (under 30 days)', '1-3 months', '3-6 months', 'Just exploring'];
const TYPES = ['Detached house', 'Semi / townhouse', 'Duplex / multi-unit', 'Mobile home', 'Cottage / rural', 'Land', 'Other'];
const PROVINCES = ['Ontario', 'Quebec', 'Alberta', 'British Columbia', 'Manitoba', 'Saskatchewan', 'Nova Scotia', 'New Brunswick', 'Newfoundland and Labrador', 'Prince Edward Island'];

module.exports = (r, ctx) => {
  const { store } = ctx;
  const esc = x => String(x == null ? '' : x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  async function settings() { const [s] = await store.find(T, 'seller_settings', {}); return { ...DEFAULTS, ...(s || {}) }; }
  async function saveSettings(p) { const [s] = await store.find(T, 'seller_settings', {}); return s ? store.update(T, 'seller_settings', s.id, p) : store.insert(T, 'seller_settings', p); }
  const e164 = p => { const d = String(p || '').replace(/\D/g, ''); return d.length === 10 ? '+1' + d : d.length === 11 && d[0] === '1' ? '+' + d : null; };
  const opts = (list, name) => `<select name="${name}" id="${name}" required><option value="">Choose</option>${list.map(o => `<option>${esc(o)}</option>`).join('')}</select>`;

  function page(st, done, err) {
    const css = `:root{color-scheme:light;--ink:#14213d;--mut:#5c6474;--line:#d9dde5;--accent:#1f6f50;--bg:#f6f4ef}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:17px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
main{max-width:620px;margin:auto;padding:28px max(18px,env(safe-area-inset-left)) 48px}.brand{font-weight:700;letter-spacing:.01em;color:var(--accent)}h1{font-size:clamp(28px,6vw,40px);line-height:1.1;margin:14px 0 10px}p.sub{color:var(--mut);margin:0 0 22px}
ul.why{list-style:none;padding:0;margin:0 0 24px;display:grid;gap:8px}ul.why li{padding-left:26px;position:relative}ul.why li:before{content:"";position:absolute;left:4px;top:8px;width:10px;height:10px;border-radius:50%;background:var(--accent)}
form{background:#fff;border:1px solid var(--line);border-radius:16px;padding:20px;display:grid;gap:14px}label{display:grid;gap:6px;font-weight:600;font-size:15px}input,select,textarea{font:inherit;font-size:16px;padding:12px;border:1px solid var(--line);border-radius:10px;background:#fff;color:var(--ink);width:100%}
.row{display:grid;grid-template-columns:1fr 1fr;gap:12px}@media(max-width:520px){.row{grid-template-columns:1fr}}.consent{display:grid;grid-template-columns:24px 1fr;gap:10px;font-weight:400;font-size:14px;color:var(--mut);align-items:start}.consent input{width:20px;height:20px;margin-top:2px}
button{font:inherit;font-weight:700;padding:15px;border:0;border-radius:12px;background:var(--accent);color:#fff;cursor:pointer}.hp{position:absolute;left:-5000px}.small{font-size:13px;color:var(--mut)}.err{color:#a4161a;font-weight:600}.ok{background:#fff;border:1px solid var(--line);border-radius:16px;padding:24px}`;
    const body = done
      ? `<div class="ok"><h1>Got it, thank you.</h1><p>We’ll call you soon about your property${st.form_opener_ok ? ', usually within the hour during the day' : ''}. If you’d rather not hear from us, reply STOP to any text or tell us on the call.</p></div>`
      : `<ul class="why"><li>Any condition: we buy as-is, you don’t fix a thing</li><li>No realtor commission, no showings</li><li>You choose the closing date</li></ul>
<form method="post" action="/api/public/re/sell" id="f">${err ? `<p class="err">${esc(err)}</p>` : ''}
<label>Property address<input name="address" id="address" required maxlength="200" autocomplete="street-address" placeholder="Street address"></label>
<div class="row"><label>City or town<input name="city" id="city" required maxlength="80" autocomplete="address-level2"></label><label>Province${opts(PROVINCES, 'province')}</label></div>
<div class="row"><label>Type of property${opts(TYPES, 'type')}</label><label>Bedrooms<input name="beds" id="beds" inputmode="numeric" maxlength="2"></label></div>
<div class="row"><label>Condition${opts(CONDITIONS, 'condition')}</label><label>When do you want to sell?${opts(TIMELINES, 'timeline')}</label></div>
<label>Anything we should know? (optional)<textarea name="notes" id="notes" rows="3" maxlength="1000" placeholder="Why you're selling, repairs needed, tenants, etc."></textarea></label>
<div class="row"><label>Your name<input name="name" id="name" required maxlength="80" autocomplete="name"></label><label>Phone<input name="phone" id="phone" required inputmode="tel" maxlength="20" autocomplete="tel"></label></div>
<label>Email (optional)<input name="email" id="email" type="email" maxlength="120" autocomplete="email"></label>
<label class="consent"><input type="checkbox" name="consent" id="consent" value="yes" required><span>Yes, ${esc(st.brand)}’s team can call and text me about this property at the number above, including automated calls and texts. I can reply STOP or ask to stop at any time.</span></label>
<input class="hp" name="website" tabindex="-1" autocomplete="off" aria-hidden="true">
<button type="submit">Get my offer</button>
<p class="small">We only use your details to contact you about this property. We never sell them.${st.contact_email ? ` Questions: ${esc(st.contact_email)}` : ''}</p></form>`;
    return { __raw: true, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }, body: `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>${esc(st.brand)}: sell your house as-is</title><meta name="robots" content="noindex"><style>${css}</style><main><div class="brand">${esc(st.brand)}</div>${done ? '' : `<h1>${esc(st.headline)}</h1><p class="sub">${esc(st.sub)}</p>`}${body}</main></html>` };
  }

  async function submit(b, ip) {
    const st = await settings();
    if (b.website) return { done: true, spam: true };                         // honeypot
    const since = new Date(Date.parse(ctx.now()) - 3600e3).toISOString();
    if (ip && (await store.find(T, 'seller_inbound', { ip }, { limit: 20 })).filter(x => x.at >= since).length >= 3) return { error: 'Too many requests from this connection. Try again later.' };
    const phone = e164(b.phone); if (!phone) return { error: 'Please enter a 10-digit phone number.' };
    const address = L.str(b.address, 200), city = L.str(b.city, 80), name = L.str(b.name, 80);
    if (!address || !city || !name) return { error: 'Please fill in the address, city and your name.' };
    const consent = b.consent === true || b.consent === 'yes' || b.consent === 'on';
    if (!consent) return { error: 'Please tick the box so we’re allowed to call or text you back.' };
    const pick = (v, list) => (list.includes(v) ? v : null);
    const lead = await store.insert(T, 'seller_inbound', { name, phone, email: L.str(b.email, 120) || null, address, city, province: pick(b.province, PROVINCES), type: pick(b.type, TYPES), beds: L.num(b.beds, 0) || null,
      condition: pick(b.condition, CONDITIONS), timeline: pick(b.timeline, TIMELINES), notes: L.str(b.notes, 1000) || null, source: L.str(b.src || b.utm_source, 60) || 'page',
      consent: { calls_texts: true, text: `Yes, ${st.brand}'s team can call and text me about this property at the number above, including automated calls and texts.`, at: ctx.now(), ip: ip || null }, ip: ip || null, at: ctx.now(), status: 'new' });
    const full = `${address}, ${city}${lead.province ? ', ' + lead.province : ''}`;
    // research: first in line (the office researches only when the owner has research switched on)
    await store.insert(T, 're_leads', { listing_url: `inbound:${lead.id}`, address: full, city, province: lead.province, type: lead.type, beds: lead.beds, status: 'INBOUND', phone, rank: -1, description: [lead.condition, lead.timeline, lead.notes].filter(Boolean).join(' | '), fed_at: ctx.now(), seen_at: ctx.now() });
    // Mike's callback: queued now; placed in calling hours once the owner approved the opener (calls module holds it until then)
    let call = null;
    if (ctx.queueSellerCall) { try { call = await ctx.queueSellerCall({ phone, address: full, inbound_form: true, consent: true, city, province: lead.province, type: lead.type, beds: lead.beds, description: lead.notes, source: 'inbound form' }); } catch (e) { call = { error: e.message }; } }
    await store.update(T, 'seller_inbound', lead.id, { call_id: call && call.id || null });
    const lines = [`🏠 NEW SELLER LEAD (they came to us)`, full, [lead.type, lead.beds ? `${lead.beds} bed` : null, lead.condition].filter(Boolean).join(' · '), lead.timeline ? `Wants to sell: ${lead.timeline}` : null,
      lead.notes ? `Notes: "${lead.notes}"` : null, `${name} · ${phone}${lead.email ? ' · ' + lead.email : ''}`, 'Consent to calls + texts: yes',
      st.form_opener_ok ? 'Mike calls them back in calling hours.' : 'Mike will call back once you approve his callback opener. Call them yourself now if you can: speed wins.'].filter(Boolean);
    if (ctx.officeTelegram) await ctx.officeTelegram('sendMessage', { text: lines.join('\n'), disable_web_page_preview: true });
    if (st.confirm_text_ok && ctx.sellerText) await ctx.sellerText(phone, st.confirm_text.replace('{name}', name.split(' ')[0]).replace('{address}', address));
    return { done: true, id: lead.id };
  }

  r.get('/public/re/sell', async () => page(await settings(), false, null), 'public');
  r.post('/public/re/sell', async ({ body, req }) => {
    const ip = String((req && req.headers && (req.headers['x-forwarded-for'] || '')) || '').split(',')[0].trim() || null;
    const out = await submit(body || {}, ip);
    const wantsJson = /json/.test(String((req && req.headers && req.headers['content-type']) || ''));
    if (wantsJson) { if (out.error) throw L.bad(out.error); return { ok: true }; }
    return page(await settings(), !!out.done, out.error || null);
  }, 'public');
  r.get('/public/re/feed/inbound', async ({ req }) => {
    const want = String(ctx.env.RE_FEED_TOKEN || ''); const got = String((req && req.headers && req.headers.authorization) || '').replace(/^Bearer\s+/i, '');
    if (!want) throw new L.HttpError(503, 'feed not set up (RE_FEED_TOKEN)'); if (!L.eq(want, got)) throw new L.HttpError(401, 'bad feed token');
    const rows = await store.find(T, 'seller_inbound', {}, { limit: 2000 });
    return { leads: rows.map(x => ({ id: x.id, key: `inbound:${x.id}`, at: x.at, name: x.name, phone: x.phone, email: x.email, address: x.address, city: x.city, province: x.province, type: x.type, beds: x.beds, condition: x.condition, timeline: x.timeline, notes: x.notes, source: x.source })) };
  }, 'public');
  r.get('/admin/re/sellers', async () => store.find(T, 'seller_inbound', {}, { limit: 500 }), 'admin');
  r.get('/admin/re/sellers/settings', async () => settings(), 'admin');
  r.patch('/admin/re/sellers/settings', async ({ body }) => saveSettings(L.pick(body || {}, Object.keys(DEFAULTS))), 'admin');

  ctx.sellerSettings = settings;
  return { submit, settings, page };
};
