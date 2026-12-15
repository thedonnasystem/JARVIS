'use strict';
// Real estate office, seller calls (owner, Dec 13 2026). "Mike" (an ElevenLabs voice agent) calls owners who LISTED their
// property for sale, about that listing only, using the owner's opener word for word; he asks the questions, gives nothing away,
// and books a callback with Mo. The owner gets each result in Telegram with the seller's answers and the 70% offer number.
//
// Built-in rules (CRTC Unsolicited Telecommunications Rules, Part IV, for automated calls that aren't telemarketing):
//   - only numbers from an active listing, only about that listing (listing_url required); one call per listing (+1 retry if no answer)
//   - call hours 10:00-18:00 in the seller's own time zone, every day (inside the CRTC weekday and weekend windows)
//   - the opener names who the call is for ("on behalf of Mo Alafandi"); the caller id is Mo's real Twilio number
//   - one call at a time (never sequential dialing); daily cap; anyone who says "don't call" goes on the do-not-call list forever
//   - Mike says he's an AI assistant if asked; never claims to be human
//
//   POST /admin/calls            { phone, address, listing_url, asking?, arv?, repairs?, fee? }  queue a seller call
//   GET  /admin/calls            the call log          POST /admin/calls/dnc { phone }   never call this number
//   GET  /admin/calls/status     what's ready (Twilio number, ElevenLabs, agent)
//
// Added Dec 13 2026 (owner): no answer -> one text (CASL: names Mo, gives contact + STOP; held until a mailing address is set);
// seller texts back -> forwarded to the owner, "STOP" -> do-not-call; sellers can call the number back and Mike answers,
// greeting them by their property; lead-quality gate: no call when the asking price leaves no room (asking > 90% of ARV),
// and the best spreads are called first.
const crypto = require('crypto');
const L = require('../lib');

const T = 'realestate';
const EL = 'https://api.elevenlabs.io/v1/convai';
const AGENT_ID = 'agent_6701m9rw2frhegxv9rbm46q8c8ys';
// area code -> time zone for the provinces in the pipeline; everything else is treated as Eastern
const TZ = { America_Edmonton: ['403', '587', '780', '825', '368'], America_Winnipeg: ['204', '431', '584'], America_Regina: ['306', '639', '474'], America_Halifax: ['902', '782'], America_Vancouver: ['604', '778', '236', '250', '672'], America_St_Johns: ['709'] };

module.exports = (r, ctx) => {
  const { store } = ctx;
  const fetchImpl = (...a) => ctx.integrations.fetch(...a);
  const env = () => ctx.env;
  const key = () => env().ELEVENLABS_API_KEY;
  const agentId = () => env().ELEVENLABS_SELLER_AGENT_ID || AGENT_ID;
  const twilio = () => (env().TWILIO_ACCOUNT_SID && env().TWILIO_AUTH_TOKEN && env().TWILIO_FROM_NUMBER) ? { sid: env().TWILIO_ACCOUNT_SID, token: env().TWILIO_AUTH_TOKEN, from: env().TWILIO_FROM_NUMBER } : null;
  async function j(res) { const t = await res.text(); let b; try { b = JSON.parse(t); } catch { b = { raw: t.slice(0, 200) }; } if (!res.ok) throw new Error(L.str(`HTTP ${res.status}: ${(b.detail && (b.detail.message || b.detail)) || b.message || b.raw || ''}`, 300)); return b; }
  const e164 = p => { const d = String(p || '').replace(/\D/g, ''); return d.length === 10 ? '+1' + d : d.length === 11 && d[0] === '1' ? '+' + d : null; };
  const tzOf = phone => { const ac = String(phone).slice(2, 5); for (const [tz, codes] of Object.entries(TZ)) if (codes.includes(ac)) return tz.replace('_', '/').replace('St/Johns', 'St_Johns'); return 'America/Toronto'; };
  const localHM = (iso, tz) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso));
  const inHours = (phone, iso) => { const hm = localHM(iso, tzOf(phone)); return hm >= '10:00' && hm < '18:00'; };
  const money = n => '$' + Math.round(n).toLocaleString('en-CA');

  async function settings() {
    const [s] = await store.find(T, 'call_settings', {});
    return { daily_cap: 20, fee: 15000, on: true, max_asking_ratio: 0.9, mailing_address: '',
      text_template: 'Hey this is Mike, texting on behalf of Mo Alafandi, regarding your property listed for sale at {address}. Is it still available? Mo Alafandi, {mailing_address}. Reply STOP to opt out.',
      inbound_known: 'Hey, this is Mike with Mo Alafandi, thanks for calling back about your property at {address}.',
      inbound_unknown: 'Hey, this is Mike with Mo Alafandi. Which property are you calling about?', ...(s || {}) };
  }
  async function saveSettings(patch) {
    const [s] = await store.find(T, 'call_settings', {});
    return s ? store.update(T, 'call_settings', s.id, patch) : store.insert(T, 'call_settings', patch);
  }
  const isDnc = async phone => (await store.find(T, 'dnc', { phone })).length > 0;
  async function addDnc(phone, why) { if (!(await isDnc(phone))) await store.insert(T, 'dnc', { phone, why: L.str(why, 200), at: ctx.now() }); }

  async function queue(b) {
    const phone = e164(b.phone); if (!phone) throw L.bad('phone must be a 10-digit Canadian number');
    const address = L.str(b.address, 200); if (!address) throw L.bad('address is required (Mike says it in the opener)');
    const form = !!(b.inbound_form && b.consent === true);   // the seller asked us to call (express consent on our form)
    const listing_url = L.str(b.listing_url, 500) || ''; if (!form && !/^https?:\/\//i.test(listing_url)) throw L.bad('listing_url is required: Mike only calls people about their own active listing (or sellers who asked us to call)');
    if (await isDnc(phone)) return { skipped: 'on the do-not-call list' };
    const dup = (await store.find(T, 'seller_calls', { phone }, { limit: 50 })).find(c => (listing_url && c.listing_url === listing_url) || c.address.toLowerCase() === address.toLowerCase());
    if (dup) return { skipped: 'already queued or called for this listing', id: dup.id };
    const st = await settings(); const asking = L.num(b.asking, 0), arv = L.num(b.arv, 0);
    if (asking && arv && asking > arv * st.max_asking_ratio) return { skipped: `no room: asking ${Math.round(asking / arv * 100)}% of ARV (limit ${Math.round(st.max_asking_ratio * 100)}%)` };
    return store.insert(T, 'seller_calls', { phone, address, listing_url, inbound_form: form || undefined, consent_at: form ? ctx.now() : undefined, source: L.str(b.source, 60) || null, description: L.str(b.description, 2000) || null, city: L.str(b.city, 80) || null, province: L.str(b.province, 40) || null, type: L.str(b.type, 40) || null, beds: b.beds || null, baths: b.baths || null, sqft: b.sqft || null, lot: L.str(b.lot, 60) || null, floors: b.floors || null, asking: L.num(b.asking, 0) || null, arv: L.num(b.arv, 0) || null, repairs: L.num(b.repairs, 0) || 0, fee: L.num(b.fee, 0) || null, status: 'queued', attempts: 0, next_at: ctx.now(), created_at: ctx.now() });
  }

  // The Twilio number goes into ElevenLabs once, server-side (the keys never leave the server).
  async function phoneNumberId() {
    const s = await settings(); if (s.phone_number_id) return s.phone_number_id;
    const tw = twilio(); if (!tw || !key()) return null;
    const b = await j(await fetchImpl(`${EL}/phone-numbers`, { method: 'POST', headers: { 'xi-api-key': key(), 'content-type': 'application/json' }, body: JSON.stringify({ phone_number: tw.from, label: 'Mike - seller calls', sid: tw.sid, token: tw.token, provider: 'twilio' }) }));
    const id = b.phone_number_id || b.id; await saveSettings({ phone_number_id: id }); return id;
  }

  async function place(c) {
    const pn = await phoneNumberId(); if (!pn) return { held: 'Twilio number or ElevenLabs key not set' };
    // A seller who filled in our form gets the callback opener the owner approved (not "your property listed for sale").
    let override = {};
    if (c.inbound_form) {
      const ss = ctx.sellerSettings ? await ctx.sellerSettings() : null;
      if (!ss || !ss.form_opener_ok) return { held: 'callback opener not approved yet' };
      override = { conversation_config_override: { agent: { first_message: ss.form_opener.replace('{address}', c.address) } } };
    }
    try {
      const b = await j(await fetchImpl(`${EL}/twilio/outbound-call`, { method: 'POST', headers: { 'xi-api-key': key(), 'content-type': 'application/json' },
        body: JSON.stringify({ agent_id: agentId(), agent_phone_number_id: pn, to_number: c.phone, conversation_initiation_client_data: { dynamic_variables: { address: c.address }, ...override } }) }));
      await store.update(T, 'seller_calls', c.id, { status: 'calling', conversation_id: b.conversation_id || null, call_sid: b.callSid || b.call_sid || null, attempts: (c.attempts || 0) + 1, called_at: ctx.now() });
      return { calling: c.id };
    } catch (e) {
      await store.update(T, 'seller_calls', c.id, { status: 'failed', error: L.str(e.message, 300), attempts: (c.attempts || 0) + 1 });
      return { failed: e.message };
    }
  }

  function mao(c, fee) {
    if (!c.arv) return null;
    return Math.max(0, c.arv * 0.7 - (c.repairs || 0) - (c.fee || fee));
  }
  async function finish(c, pre) {
    let conv = pre;
    if (!conv) try { conv = await j(await fetchImpl(`${EL}/conversations/${encodeURIComponent(c.conversation_id)}`, { headers: { 'xi-api-key': key() } })); } catch { return null; }
    if (!['done', 'failed'].includes(conv.status)) return null;
    const dc = ((conv.analysis || {}).data_collection_results) || {};
    const v = k => (dc[k] && dc[k].value != null ? dc[k].value : '');
    const talked = (conv.transcript || []).filter(t => t.role === 'user' && String(t.message || '').trim()).length > 0;
    const s = await settings();
    if (!talked && c.inbound) return { inbound_empty: c.id };
    if (!talked) {   // no answer / voicemail: one text right away, one retry call the next day, then stop
      const retry = (c.attempts || 0) < 2;
      const texted = c.texted_at ? null : await textSeller(c);
      await store.update(T, 'seller_calls', c.id, { status: retry ? 'queued' : 'no_answer', next_at: new Date(Date.parse(ctx.now()) + 22 * 3600e3).toISOString(), ...(texted ? texted : {}) });
      return { no_answer: c.id, retry, texted: !!(texted && texted.texted_at) };
    }
    const result = { still_available: v('still_available'), reason_selling: v('reason_selling'), timeline: v('timeline'), condition: v('condition'), price_flexibility: v('price_flexibility'), seller_number_mentioned: v('seller_number_mentioned'), callback_time: v('callback_time'), do_not_call: v('do_not_call') === true || v('do_not_call') === 'true', motivation_score: L.num(v('motivation_score'), 0) || null, summary: ((conv.analysis || {}).transcript_summary) || '' };
    if (result.do_not_call) await addDnc(c.phone, 'said not interested / do not call');
    const offer = mao(c, s.fee);
    await store.update(T, 'seller_calls', c.id, { status: result.do_not_call ? 'not_interested' : result.callback_time ? 'callback_booked' : 'talked', result, mao: offer, finished_at: ctx.now() });
    const lines = [
      `📞 ${c.inbound ? 'A seller called back and talked to Mike' : 'Mike talked to the seller'}: ${c.address}`,
      result.do_not_call ? '❌ Not interested: added to do-not-call.' : null,
      result.still_available ? `Available: ${result.still_available}` : null,
      result.reason_selling ? `Why selling: ${result.reason_selling}` : null,
      result.timeline ? `Timeline: ${result.timeline}` : null,
      result.condition ? `Condition: ${result.condition}` : null,
      result.price_flexibility ? `Price: ${result.price_flexibility}` : null,
      result.seller_number_mentioned ? `Their number: ${result.seller_number_mentioned}` : null,
      result.motivation_score ? `Motivation: ${result.motivation_score}/10` : null,
      c.asking ? `Asking: ${money(c.asking)}` : null,
      offer != null ? `Your max offer (ARV ${money(c.arv)} × 70% − repairs ${money(c.repairs || 0)} − fee ${money(c.fee || s.fee)}): ${money(offer)}` : null,
      result.callback_time ? `✅ Call them back: ${result.callback_time} at ${c.phone}` : `Their number: ${c.phone}`,
      c.listing_url ? `Listing: ${c.listing_url}` : null,
    ].filter(Boolean);
    if (c.research_id && ctx.reResearchLines) { const x = await store.get(T, 'deal_research', c.research_id); if (x) lines.push('', ...ctx.reResearchLines(x)); }
    if (ctx.officeTelegram) await ctx.officeTelegram('sendMessage', { text: lines.join('\n'), disable_web_page_preview: true });
    return { done: c.id };
  }

  // ---- texts (Twilio) ------------------------------------------------------------------------------------------------
  const twAuth = tw => 'Basic ' + Buffer.from(`${tw.sid}:${tw.token}`).toString('base64');
  async function textSeller(c) {
    const st = await settings();
    if (c.inbound_form) {   // form sellers get the approved form text, never the "listed for sale" one
      const ss = ctx.sellerSettings ? await ctx.sellerSettings() : null;
      if (!ss || !ss.confirm_text_ok) return { text_held: 'form text not approved yet' };
      return sendText(c.phone, ss.confirm_text.replace('{name}', 'there').replace('{address}', c.address));
    }
    return sendText(c.phone, st.text_template.replace('{address}', c.address));
  }
  async function sendText(phone, raw) {
    const tw = twilio(); const st = await settings();
    if (!tw) return { text_held: 'no Twilio number' };
    if (!st.mailing_address) { if (ctx.notify) await ctx.notify('alert', 'Seller texts are on hold', 'Texts need a mailing address (P.O. box) by law (CASL). Add it and they start.', { key: 'calls-no-address' }); return { text_held: 'no mailing address (CASL)' }; }
    if (await isDnc(phone)) return { text_held: 'do-not-call' };
    const c = { phone };
    const body = raw.replace('{mailing_address}', st.mailing_address);
    try {
      await j(await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${tw.sid}/Messages.json`, { method: 'POST', headers: { authorization: twAuth(tw), 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ To: c.phone, From: tw.from, Body: body }) }));
      return { texted_at: ctx.now() };
    } catch (e) { return { text_error: L.str(e.message, 200) }; }
  }
  const base = () => (env().PUBLIC_URL || 'https://donna-hq-production.up.railway.app').replace(/\/+$/, '');
  const hookToken = () => crypto.createHmac('sha256', L.appKey(env()) || Buffer.from(String(env().DONNA_ADMIN_TOKEN || 'calls'))).update('calls-hook').digest('hex').slice(0, 40);
  function twilioSigOk(req, params) {   // X-Twilio-Signature: HMAC-SHA1 over the full URL + sorted POST params
    const tw = twilio(); if (!tw) return false;
    const url = base() + '/api/public/calls/sms';
    const data = url + Object.keys(params).sort().map(k => k + params[k]).join('');
    const want = crypto.createHmac('sha1', tw.token).update(data).digest('base64');
    return L.eq(want, String((req && req.headers && req.headers['x-twilio-signature']) || ''));
  }
  r.post('/public/calls/sms', async ({ body, req }) => {
    if (!twilioSigOk(req, body || {})) throw new L.HttpError(403, 'bad signature');
    const from = e164(body.From); const text = String(body.Body || '').trim();
    const [lead] = (await store.find(T, 'seller_calls', { phone: from }, { limit: 5 }));
    if (/^(stop|unsubscribe|cancel|end|quit|stopall)\b/i.test(text)) { await addDnc(from, 'texted STOP'); return { __raw: true, body: '<Response/>', headers: { 'content-type': 'text/xml' } }; }
    if (lead) await store.update(T, 'seller_calls', lead.id, { status: 'replied', reply: L.str(text, 1000), replied_at: ctx.now() });
    await store.insert(T, 'seller_texts', { phone: from, text: L.str(text, 1000), lead_id: lead ? lead.id : null, at: ctx.now() });
    if (ctx.officeTelegram) await ctx.officeTelegram('sendMessage', { text: `💬 Seller texted back${lead ? ` (${lead.address})` : ''}: "${L.str(text, 800)}"\nTheir number: ${from}${lead ? `\nListing: ${lead.listing_url}` : ''}`, disable_web_page_preview: true });
    return { __raw: true, body: '<Response/>', headers: { 'content-type': 'text/xml' } };
  }, 'public');

  // ---- inbound calls: ElevenLabs asks who's calling, Mike greets them by their property --------------------------------------
  r.post('/public/calls/init', async ({ body, req }) => {
    if (!L.eq(hookToken(), String((req && req.headers && req.headers['x-calls-token']) || ''))) throw new L.HttpError(403, 'no');
    const st = await settings(); const caller = e164(body.caller_id);
    const [lead] = caller ? await store.find(T, 'seller_calls', { phone: caller }, { limit: 5 }) : [];
    if (caller && await isDnc(caller)) await store.update(T, 'dnc', (await store.find(T, 'dnc', { phone: caller }))[0].id, { called_us_at: ctx.now() });
    const first = lead ? st.inbound_known.replace('{address}', lead.address) : st.inbound_unknown;
    return { type: 'conversation_initiation_client_data', dynamic_variables: { address: lead ? lead.address : 'the property you are calling about' }, conversation_config_override: { agent: { first_message: first } } };
  }, 'public');
  async function setup() {   // once: Twilio number into ElevenLabs, answers inbound with Mike, texts come here, the greeting webhook is on
    const st = await settings(); const tw = twilio(); if (!tw || !key() || st.setup_done) return st.setup_done ? 'done' : 'waiting for keys';
    const pn = await phoneNumberId();
    await j(await fetchImpl(`${EL}/phone-numbers/${pn}`, { method: 'PATCH', headers: { 'xi-api-key': key(), 'content-type': 'application/json' }, body: JSON.stringify({ agent_id: agentId() }) }));
    await j(await fetchImpl(`${EL}/agents/${agentId()}`, { method: 'PATCH', headers: { 'xi-api-key': key(), 'content-type': 'application/json' }, body: JSON.stringify({ platform_settings: {
      overrides: { enable_conversation_initiation_client_data_from_webhook: true, conversation_config_override: { agent: { first_message: true } } },
      workspace_overrides: { conversation_initiation_client_data_webhook: { url: base() + '/api/public/calls/init', request_headers: { 'x-calls-token': hookToken() } } } } }) }));
    const nums = await j(await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${tw.sid}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(tw.from)}`, { headers: { authorization: twAuth(tw) } }));
    const n = (nums.incoming_phone_numbers || [])[0];
    if (n) await j(await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${tw.sid}/IncomingPhoneNumbers/${n.sid}.json`, { method: 'POST', headers: { authorization: twAuth(tw), 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ SmsUrl: base() + '/api/public/calls/sms', SmsMethod: 'POST' }) }));
    await saveSettings({ setup_done: ctx.now() });
    return 'done';
  }
  // Inbound conversations (sellers calling back) are picked up from ElevenLabs and reported like outbound ones.
  async function inbound() {
    if (!key()) return 0;
    let list; try { list = await j(await fetchImpl(`${EL}/conversations?agent_id=${encodeURIComponent(agentId())}&page_size=30`, { headers: { 'xi-api-key': key() } })); } catch { return 0; }
    let n = 0;
    for (const cv of list.conversations || []) {
      const id = cv.conversation_id; if (!id || cv.status !== 'done') continue;
      if ((await store.find(T, 'seen_conversations', { conversation_id: id })).length) continue;
      if ((await store.find(T, 'seller_calls', { conversation_id: id })).length) { await store.insert(T, 'seen_conversations', { conversation_id: id, kind: 'outbound' }); continue; }
      let d; try { d = await j(await fetchImpl(`${EL}/conversations/${encodeURIComponent(id)}`, { headers: { 'xi-api-key': key() } })); } catch { continue; }
      const pc = ((d.metadata || {}).phone_call) || {};
      await store.insert(T, 'seen_conversations', { conversation_id: id, kind: pc.direction || 'other' });
      if (pc.direction !== 'inbound') continue;
      const phone = e164(pc.external_number) || 'unknown';
      const [lead] = phone !== 'unknown' ? await store.find(T, 'seller_calls', { phone }, { limit: 5 }) : [];
      const rec = lead || await store.insert(T, 'seller_calls', { phone, address: '(called in)', listing_url: '', status: 'inbound', attempts: 0, created_at: ctx.now() });
      await store.update(T, 'seller_calls', rec.id, { conversation_id: id });
      await finish({ ...rec, conversation_id: id, inbound: true }, d);
      n++;
    }
    return n;
  }

  let busy = false;
  async function tick() {
    if (busy) return { busy: true }; busy = true;
    try {
      const out = { finished: 0 };
      try { out.setup = await setup(); } catch (e) { out.setup = 'error: ' + L.str(e.message, 120); }
      out.inbound = await inbound();
      for (const c of await store.find(T, 'seller_calls', { status: 'calling' }, { limit: 20 })) if (c.conversation_id && await finish(c)) out.finished++;
      const s = await settings(); if (!s.on) return { ...out, off: true };
      if ((await store.find(T, 'seller_calls', { status: 'calling' }, { limit: 1 })).length) return { ...out, waiting: 'a call is in progress' };   // one at a time
      const today = ctx.now().slice(0, 10);
      const placed = (await store.find(T, 'seller_calls', {}, { limit: 2000 })).filter(c => String(c.called_at || '').slice(0, 10) === today).length;
      if (placed >= s.daily_cap) return { ...out, capped: placed };
      const spread = c => (c.arv && c.asking ? (c.arv * 0.7 - (c.repairs || 0)) / c.asking : 0);
      const due = (await store.find(T, 'seller_calls', { status: 'queued' }, { limit: 200 })).filter(c => (c.next_at || '') <= ctx.now() && inHours(c.phone, ctx.now()))
        .sort((a, b) => spread(b) - spread(a));
      for (const c of due) {
        if (await isDnc(c.phone)) { await store.update(T, 'seller_calls', c.id, { status: 'skipped_dnc' }); continue; }
        if (c.inbound_form && !(ctx.sellerSettings && (await ctx.sellerSettings()).form_opener_ok)) { out.held_form = (out.held_form || 0) + 1; continue; }   // waits for the owner's OK on the opener
        // Market research first (owner, Dec 13 2026): every call goes out with a researched value and repairs behind it.
        if (!c.research_id && ctx.reResearch && !c.inbound && await ctx.integrations.connected(T, 'anthropic')) {
          try {
            const x = await ctx.reResearch({ address: c.address, asking: c.asking, listing_url: c.listing_url, description: c.description, city: c.city, province: c.province, type: c.type, beds: c.beds, baths: c.baths, sqft: c.sqft, lot: c.lot, floors: c.floors });
            const patch = { research_id: x.id, arv: c.arv || x.arv, repairs: c.repairs || x.repairs_estimate || 0 };
            await store.update(T, 'seller_calls', c.id, patch); Object.assign(c, patch);
            if (c.asking && c.asking > c.arv * s.max_asking_ratio) { await store.update(T, 'seller_calls', c.id, { status: 'skipped_no_room' }); out.researched = (out.researched || 0) + 1; continue; }
          } catch (e) { out.research_error = L.str(e.message, 160); continue; }
        }
        return { ...out, ...(await place(c)) };
      }
      return { ...out, idle: true };
    } finally { busy = false; }
  }

  r.post('/admin/calls', async ({ body }) => queue(body || {}), 'admin');
  r.get('/admin/calls', async () => store.find(T, 'seller_calls', {}, { limit: 300 }), 'admin');
  r.post('/admin/calls/dnc', async ({ body }) => { const p = e164(body.phone); if (!p) throw L.bad('phone'); await addDnc(p, body.why || 'owner'); return { ok: true }; }, 'admin');
  r.patch('/admin/calls/settings', async ({ body }) => saveSettings(L.pick(body || {}, ['on', 'daily_cap', 'fee', 'max_asking_ratio', 'mailing_address', 'text_template', 'inbound_known', 'inbound_unknown'])), 'admin');
  r.get('/admin/calls/status', async () => ({ twilio: !!twilio(), elevenlabs: !!key(), agent: agentId(), phone_imported: !!(await settings()).phone_number_id, ...(await settings()) }), 'admin');

  ctx.queueSellerCall = queue; ctx.sellerText = sendText;
  return { tick, queue, finish, settings, inHours, tzOf, setup, inbound, hookToken };
};
