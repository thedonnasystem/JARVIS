'use strict';
// Outside services. Each one resolves its credentials per business: the business's own sealed keys first
// (collection "integrations"), then Donna's platform keys from the environment. When neither exists the call
// is not made: it returns { ok:false, not_connected:true } and the caller records it, so the app keeps working
// in demo mode and nothing pretends to have been sent.
const L = require('./lib');

const CATALOG = {
  twilio:    { label: 'Twilio (texts + phone numbers)', secret: ['auth_token'], config: ['account_sid', 'from_number'], env: { account_sid: 'TWILIO_ACCOUNT_SID', auth_token: 'TWILIO_AUTH_TOKEN', from_number: 'TWILIO_FROM_NUMBER' } },
  retell:    { label: 'Retell (AI voice receptionist)', secret: ['api_key'], config: ['agent_id', 'from_number'], env: { api_key: 'RETELL_API_KEY', agent_id: 'RETELL_AGENT_ID', from_number: 'RETELL_FROM_NUMBER' } },
  calcom:    { label: 'Cal.com (bookings)', secret: ['api_key'], config: ['event_type_id'], env: { api_key: 'CALCOM_API_KEY' } },
  setmore:   { label: 'Setmore (bookings)', secret: ['refresh_token'], config: ['service_key', 'staff_key'], env: {} },
  meta:      { label: 'Meta (Facebook/Instagram inbox, posting, ads)', secret: ['page_token', 'app_secret', 'ads_token'], config: ['page_id', 'ig_user_id', 'ad_account_id', 'verify_token', 'app_id', 'page_name', 'ig_username'], env: { app_id: 'META_APP_ID',  app_secret: 'META_APP_SECRET', verify_token: 'META_VERIFY_TOKEN', page_token: 'META_PAGE_TOKEN', page_id: 'META_PAGE_ID', ig_user_id: 'META_IG_USER_ID' } },
  stripe:    { label: 'Stripe (card on file, invoices)', secret: ['secret_key', 'webhook_secret'], config: [], env: { secret_key: 'STRIPE_SECRET_KEY', webhook_secret: 'STRIPE_WEBHOOK_SECRET' } },
  anthropic: { label: 'Anthropic (Ask Donna, summaries)', secret: ['api_key'], config: ['model'], env: { api_key: 'ANTHROPIC_API_KEY', model: 'DONNA_AI_MODEL' } },
  elevenlabs: { label: 'ElevenLabs (Donna\'s voice)', secret: ['api_key'], config: ['voice_id'], env: { api_key: 'ELEVENLABS_API_KEY', voice_id: 'ELEVENLABS_VOICE_ID' } },
  fal:       { label: 'fal.ai (top video models: OmniHuman, Veo, Kling, Seedance...)', secret: ['api_key'], config: [], env: { api_key: 'FAL_KEY' } },
  higgsfield: { label: 'Higgsfield (Speak talking avatar)', secret: ['credentials'], config: [], env: { credentials: 'HF_CREDENTIALS' } },
  byteplus:  { label: 'BytePlus ModelArk (Seedream: Dreamina\'s image model)', secret: ['api_key'], config: ['model'], env: { api_key: 'ARK_API_KEY', model: 'ARK_IMAGE_MODEL' } },
  heygen:    { label: 'HeyGen (premium realistic Donna videos)', secret: ['api_key'], config: [], env: { api_key: 'HEYGEN_API_KEY' } },
  studio:    { label: 'Creative studio GPU worker (free video)', secret: ['token'], config: ['url'], env: { url: 'COMFYUI_SELFHOST_URL', token: 'COMFYUI_SELFHOST_TOKEN' } },
  youtube:   { label: 'YouTube Shorts', secret: ['client_secret', 'refresh_token'], config: ['client_id', 'channel'], env: { client_id: 'YOUTUBE_CLIENT_ID', client_secret: 'YOUTUBE_CLIENT_SECRET', refresh_token: 'YOUTUBE_REFRESH_TOKEN' } },
  tiktok:    { label: 'TikTok', secret: ['access_token', 'refresh_token', 'client_secret'], config: ['privacy', 'client_key', 'username', 'expires_at'], env: { access_token: 'TIKTOK_ACCESS_TOKEN', client_key: 'TIKTOK_CLIENT_KEY', client_secret: 'TIKTOK_CLIENT_SECRET' } },
  ytlabel:   { label: 'YouTube for B2B Records (beat finder: search + your liked beats)', secret: ['api_key', 'refresh_token'], config: ['channel'], env: { api_key: 'YOUTUBE_API_KEY' } },
  netlify:   { label: 'Netlify website forms', secret: ['webhook_secret'], config: [], env: { webhook_secret: 'NETLIFY_FORM_SECRET' } },
  resend:    { label: 'Resend (email)', secret: ['api_key'], config: ['from'], env: { api_key: 'RESEND_API_KEY', from: 'MAIL_FROM' } },
};

class Integrations {
  constructor(store, env = process.env, fetchImpl = (...a) => fetch(...a)) { this.store = store; this.env = env; this.fetch = fetchImpl; }

  async creds(tenant, name) {
    const spec = CATALOG[name]; if (!spec) throw L.bad('unknown integration ' + name);
    const out = {};
    for (const [k, e] of Object.entries(spec.env)) if (this.env[e]) out[k] = this.env[e];
    const [row] = await this.store.find(tenant, 'integrations', { name });
    if (row) {
      Object.assign(out, row.config || {});
      const key = L.appKey(this.env);
      if (row.sealed && key) for (const [k, v] of Object.entries(row.sealed)) { try { out[k] = L.unseal(key, `${tenant}:${name}:${k}`, v); } catch { /* wrong key: leave unset */ } }
    }
    return out;
  }
  async connected(tenant, name) { const c = await this.creds(tenant, name); return CATALOG[name].secret.some(k => c[k]) ? c : null; }

  async save(tenant, name, config = {}, secrets = {}) {
    const spec = CATALOG[name]; if (!spec) throw L.bad('unknown integration ' + name);
    const key = L.appKey(this.env);
    const sealed = {};
    for (const k of spec.secret) if (secrets[k]) {
      if (!key) throw new L.HttpError(503, 'DONNA_APP_KEY is not set, so keys cannot be stored safely; nothing was saved');
      sealed[k] = L.seal(key, `${tenant}:${name}:${k}`, secrets[k]);
    }
    const cfg = L.pick(config, spec.config);
    const [row] = await this.store.find(tenant, 'integrations', { name });
    const data = { name, config: { ...(row && row.config), ...cfg }, sealed: { ...(row && row.sealed), ...sealed }, connected_at: new Date().toISOString() };
    return row ? this.store.update(tenant, 'integrations', row.id, data) : this.store.insert(tenant, 'integrations', data);
  }
  async status(tenant) {
    const out = [];
    for (const [name, spec] of Object.entries(CATALOG)) {
      const c = await this.creds(tenant, name);
      out.push({ name, label: spec.label, connected: spec.secret.some(k => c[k]), config: L.pick(c, spec.config) });
    }
    return out;
  }

  async _json(url, opt) {
    const r = await this.fetch(url, opt);
    const text = await r.text(); let body; try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 300) }; }
    if (!r.ok) return { ok: false, status: r.status, error: (body && (body.message || body.error && (body.error.message || body.error))) || text.slice(0, 200) };
    return { ok: true, body };
  }

  // ---- texts (Twilio) ---------------------------------------------------------------------
  async sms(tenant, to, body, from) {
    const c = await this.connected(tenant, 'twilio');
    if (!c || !c.account_sid) return { ok: false, not_connected: true };
    const f = from || c.from_number; if (!f) return { ok: false, error: 'no sending number set for this business' };
    const r = await this._json(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(c.account_sid)}/Messages.json`, {
      method: 'POST', body: new URLSearchParams({ To: to, From: f, Body: body }).toString(),
      headers: { authorization: 'Basic ' + Buffer.from(c.account_sid + ':' + c.auth_token).toString('base64'), 'content-type': 'application/x-www-form-urlencoded' },
    });
    return r.ok ? { ok: true, provider_id: r.body.sid } : r;
  }

  // ---- outbound AI call (Retell) -------------------------------------------------------------
  async call(tenant, to, vars = {}) {
    const c = await this.connected(tenant, 'retell');
    if (!c || !c.from_number) return { ok: false, not_connected: true };
    const r = await this._json('https://api.retellai.com/v2/create-phone-call', {
      method: 'POST', headers: { authorization: 'Bearer ' + c.api_key, 'content-type': 'application/json' },
      body: JSON.stringify({ from_number: c.from_number, to_number: to, ...(c.agent_id ? { override_agent_id: c.agent_id } : {}), retell_llm_dynamic_variables: vars }),
    });
    return r.ok ? { ok: true, provider_id: r.body.call_id } : r;
  }

  // ---- bookings in the business's own system ------------------------------------------------
  async calcomBook(tenant, appt) {
    const c = await this.connected(tenant, 'calcom'); if (!c || !c.event_type_id) return { ok: false, not_connected: true };
    const r = await this._json('https://api.cal.com/v2/bookings', {
      method: 'POST', headers: { authorization: 'Bearer ' + c.api_key, 'content-type': 'application/json', 'cal-api-version': '2024-08-13' },
      body: JSON.stringify({ start: appt.start, eventTypeId: +c.event_type_id, attendee: { name: appt.name || 'Customer', email: appt.email || 'noreply@example.com', timeZone: appt.tz || 'America/Toronto', phoneNumber: appt.phone } }),
    });
    return r.ok ? { ok: true, provider_id: String((r.body.data || {}).uid || (r.body.data || {}).id || '') } : r;
  }
  async setmoreBook(tenant, appt) {
    const c = await this.connected(tenant, 'setmore'); if (!c || !c.service_key || !c.staff_key) return { ok: false, not_connected: true };
    const t = await this._json('https://developer.setmore.com/api/v1/o/oauth2/token?refreshToken=' + encodeURIComponent(c.refresh_token), { method: 'GET' });
    if (!t.ok) return t;
    const access = ((t.body.data || {}).token || {}).access_token; if (!access) return { ok: false, error: 'setmore token refused' };
    const h = { authorization: 'Bearer ' + access, 'content-type': 'application/json' };
    const cust = await this._json('https://developer.setmore.com/api/v1/bookingapi/customer/create', { method: 'POST', headers: h, body: JSON.stringify({ first_name: appt.name || 'Customer', email_id: appt.email || '', cell_phone: appt.phone || '' }) });
    if (!cust.ok) return cust;
    const ck = ((cust.body.data || {}).customer || {}).key;
    const r = await this._json('https://developer.setmore.com/api/v1/bookingapi/appointment/create', { method: 'POST', headers: h,
      body: JSON.stringify({ staff_key: c.staff_key, service_key: c.service_key, customer_key: ck, start_time: appt.start, end_time: appt.end, comment: appt.notes || 'Booked by Donna' }) });
    return r.ok ? { ok: true, provider_id: (((r.body.data || {}).appointment) || {}).key } : r;
  }

  // ---- Meta (Messenger / Instagram replies, ad insights) ------------------------------------
  async metaReply(tenant, recipientId, text) {
    const c = await this.connected(tenant, 'meta'); if (!c || !c.page_token) return { ok: false, not_connected: true };
    const r = await this._json('https://graph.facebook.com/v21.0/me/messages?access_token=' + encodeURIComponent(c.page_token), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ recipient: { id: recipientId }, messaging_type: 'RESPONSE', message: { text } }),
    });
    return r.ok ? { ok: true, provider_id: r.body.message_id } : r;
  }
  async metaAdInsights(tenant, since, until) {
    const c = await this.connected(tenant, 'meta'); if (!c || !c.ads_token || !c.ad_account_id) return { ok: false, not_connected: true };
    const acct = String(c.ad_account_id).startsWith('act_') ? c.ad_account_id : 'act_' + c.ad_account_id;
    const q = new URLSearchParams({ level: 'campaign', time_increment: '1', fields: 'campaign_name,spend,impressions,clicks,actions,date_start', time_range: JSON.stringify({ since, until }), access_token: c.ads_token });
    const r = await this._json(`https://graph.facebook.com/v21.0/${acct}/insights?${q}`, { method: 'GET' });
    return r.ok ? { ok: true, rows: r.body.data || [] } : r;
  }

  // ---- Stripe ---------------------------------------------------------------------------------
  async stripe(tenant, path, form) {
    const c = await this.connected(tenant, 'stripe'); if (!c) return { ok: false, not_connected: true };
    return this._json('https://api.stripe.com/v1/' + path, { method: 'POST', body: new URLSearchParams(form).toString(),
      headers: { authorization: 'Bearer ' + c.secret_key, 'content-type': 'application/x-www-form-urlencoded' } });
  }

  // ---- email (Resend) -------------------------------------------------------------------------
  async email(tenant, to, subject, text, opts = {}) {
    const c = await this.connected(tenant, 'resend'); if (!c || !c.from) return { ok: false, not_connected: true };
    const r = await this._json('https://api.resend.com/emails', { method: 'POST', headers: { authorization: 'Bearer ' + c.api_key, 'content-type': 'application/json' },
      body: JSON.stringify({ from: c.from, to: [to], subject, text, ...(opts.reply_to ? { reply_to: opts.reply_to } : {}), ...(opts.headers ? { headers: opts.headers } : {}) }) });
    return r.ok ? { ok: true, provider_id: r.body.id } : r;
  }

  // ---- AI (Anthropic) -------------------------------------------------------------------------
  // opts.web: { search: n, fetch: n } turns on Anthropic's server-side web search / page fetch.
  // Free open models (owner, Dec 8: "run it on a free version for certain things"). OpenAI-compatible providers, tried in order;
  // all are no-training tiers (OpenRouter asked to deny data collection). Keys: GROQ_API_KEY, CEREBRAS_API_KEY, OPENROUTER_API_KEY.
  freeConnected() { return FREE.some(p => this.env[p.env]); }
  async freeAi(system, user, maxTokens = 600) {
    const order = String(this.env.DONNA_FREE_ORDER || 'groq,cerebras,openrouter').split(',').map(s => s.trim());
    let last = { ok: false, not_connected: true };
    for (const name of order) {
      const p = FREE.find(x => x.name === name); if (!p || !this.env[p.env]) continue;
      const model = this.env[`DONNA_${p.name.toUpperCase()}_MODEL`] || p.model;
      const r = await this._json(p.url, { method: 'POST', headers: { authorization: 'Bearer ' + this.env[p.env], 'content-type': 'application/json' },
        body: JSON.stringify({ model, max_tokens: maxTokens, temperature: 0.4, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], ...(p.extra || {}) }) });
      if (r.ok) {
        const text = String((((r.body.choices || [])[0] || {}).message || {}).content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
        if (text) return { ok: true, text, cost_cents: 0, provider: p.name, model, usage: r.body.usage || {} };
        last = { ok: false, error: p.name + ' answered empty' };
      } else last = r;
    }
    return last;
  }

  async ai(tenant, system, user, maxTokens = 600, opts = {}) {
    const c = await this.connected(tenant, 'anthropic'); if (!c) return { ok: false, not_connected: true };
    const tools = [];
    if (opts.web && opts.web.search) tools.push({ type: 'web_search_20250305', name: 'web_search', max_uses: opts.web.search });
    if (opts.web && opts.web.fetch) tools.push({ type: 'web_fetch_20260318', name: 'web_fetch', max_uses: opts.web.fetch, max_content_tokens: 8000 });
    const r = await this._json('https://api.anthropic.com/v1/messages', {
      method: 'POST', headers: { 'x-api-key': c.api_key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: opts.model || c.model || 'claude-haiku-5-5', max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }], ...(tools.length ? { tools } : {}) }),
    });
    if (!r.ok) return r;
    const u = r.body.usage || {};
    // estimate in cents: per-million-token prices from env (defaults are Haiku-class), web search per 1000
    const pin = +(this.env.DONNA_AI_IN_PER_MTOK_CENTS || 100), pout = +(this.env.DONNA_AI_OUT_PER_MTOK_CENTS || 500), psearch = +(this.env.DONNA_AI_SEARCH_PER_K_CENTS || 1000);
    const searches = ((u.server_tool_use || {}).web_search_requests) || 0;
    const cost = ((u.input_tokens || 0) * pin + (u.output_tokens || 0) * pout) / 1e6 + searches * psearch / 1000;
    return { ok: true, text: (r.body.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim(), usage: u, cost_cents: Math.round(cost * 100) / 100, searches };
  }
}

const FREE = [
  { name: 'groq', url: 'https://api.groq.com/openai/v1/chat/completions', env: 'GROQ_API_KEY', model: 'llama-3.3-70b-versatile' },
  { name: 'cerebras', url: 'https://api.cerebras.ai/v1/chat/completions', env: 'CEREBRAS_API_KEY', model: 'gpt-oss-120b' },
  { name: 'openrouter', url: 'https://openrouter.ai/api/v1/chat/completions', env: 'OPENROUTER_API_KEY', model: 'qwen/qwen3-235b-a22b:free', extra: { provider: { data_collection: 'deny' } } },
];

module.exports = { Integrations, CATALOG, FREE };
