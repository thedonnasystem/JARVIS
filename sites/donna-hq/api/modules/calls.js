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
    return { daily_cap: 20, fee: 15000, on: true, ...(s || {}) };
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
    const listing_url = L.str(b.listing_url, 500); if (!/^https?:\/\//i.test(listing_url || '')) throw L.bad('listing_url is required: Mike only calls people about their own active listing');
    if (await isDnc(phone)) return { skipped: 'on the do-not-call list' };
    const dup = (await store.find(T, 'seller_calls', { phone }, { limit: 50 })).find(c => c.listing_url === listing_url || c.address.toLowerCase() === address.toLowerCase());
    if (dup) return { skipped: 'already queued or called for this listing', id: dup.id };
    return store.insert(T, 'seller_calls', { phone, address, listing_url, source: L.str(b.source, 60) || null, asking: L.num(b.asking, 0) || null, arv: L.num(b.arv, 0) || null, repairs: L.num(b.repairs, 0) || 0, fee: L.num(b.fee, 0) || null, status: 'queued', attempts: 0, next_at: ctx.now(), created_at: ctx.now() });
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
    try {
      const b = await j(await fetchImpl(`${EL}/twilio/outbound-call`, { method: 'POST', headers: { 'xi-api-key': key(), 'content-type': 'application/json' },
        body: JSON.stringify({ agent_id: agentId(), agent_phone_number_id: pn, to_number: c.phone, conversation_initiation_client_data: { dynamic_variables: { address: c.address } } }) }));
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
  async function finish(c) {
    let conv;
    try { conv = await j(await fetchImpl(`${EL}/conversations/${encodeURIComponent(c.conversation_id)}`, { headers: { 'xi-api-key': key() } })); } catch { return null; }
    if (!['done', 'failed'].includes(conv.status)) return null;
    const dc = ((conv.analysis || {}).data_collection_results) || {};
    const v = k => (dc[k] && dc[k].value != null ? dc[k].value : '');
    const talked = (conv.transcript || []).filter(t => t.role === 'user' && String(t.message || '').trim()).length > 0;
    const s = await settings();
    if (!talked) {   // no answer / voicemail: one retry the next day, then stop
      const retry = (c.attempts || 0) < 2;
      await store.update(T, 'seller_calls', c.id, { status: retry ? 'queued' : 'no_answer', next_at: new Date(Date.parse(ctx.now()) + 22 * 3600e3).toISOString() });
      return { no_answer: c.id, retry };
    }
    const result = { still_available: v('still_available'), reason_selling: v('reason_selling'), timeline: v('timeline'), condition: v('condition'), price_flexibility: v('price_flexibility'), seller_number_mentioned: v('seller_number_mentioned'), callback_time: v('callback_time'), do_not_call: v('do_not_call') === true || v('do_not_call') === 'true', motivation_score: L.num(v('motivation_score'), 0) || null, summary: ((conv.analysis || {}).transcript_summary) || '' };
    if (result.do_not_call) await addDnc(c.phone, 'said not interested / do not call');
    const offer = mao(c, s.fee);
    await store.update(T, 'seller_calls', c.id, { status: result.do_not_call ? 'not_interested' : result.callback_time ? 'callback_booked' : 'talked', result, mao: offer, finished_at: ctx.now() });
    const lines = [
      `📞 Mike talked to the seller: ${c.address}`,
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
      `Listing: ${c.listing_url}`,
    ].filter(Boolean);
    if (ctx.officeTelegram) await ctx.officeTelegram('sendMessage', { text: lines.join('\n'), disable_web_page_preview: true });
    return { done: c.id };
  }

  let busy = false;
  async function tick() {
    if (busy) return { busy: true }; busy = true;
    try {
      const out = { finished: 0 };
      for (const c of await store.find(T, 'seller_calls', { status: 'calling' }, { limit: 20 })) if (c.conversation_id && await finish(c)) out.finished++;
      const s = await settings(); if (!s.on) return { ...out, off: true };
      if ((await store.find(T, 'seller_calls', { status: 'calling' }, { limit: 1 })).length) return { ...out, waiting: 'a call is in progress' };   // one at a time
      const today = ctx.now().slice(0, 10);
      const placed = (await store.find(T, 'seller_calls', {}, { limit: 2000 })).filter(c => String(c.called_at || '').slice(0, 10) === today).length;
      if (placed >= s.daily_cap) return { ...out, capped: placed };
      const due = (await store.find(T, 'seller_calls', { status: 'queued' }, { limit: 200 })).filter(c => (c.next_at || '') <= ctx.now() && inHours(c.phone, ctx.now()));
      for (const c of due) {
        if (await isDnc(c.phone)) { await store.update(T, 'seller_calls', c.id, { status: 'skipped_dnc' }); continue; }
        return { ...out, ...(await place(c)) };
      }
      return { ...out, idle: true };
    } finally { busy = false; }
  }

  r.post('/admin/calls', async ({ body }) => queue(body || {}), 'admin');
  r.get('/admin/calls', async () => store.find(T, 'seller_calls', {}, { limit: 300 }), 'admin');
  r.post('/admin/calls/dnc', async ({ body }) => { const p = e164(body.phone); if (!p) throw L.bad('phone'); await addDnc(p, body.why || 'owner'); return { ok: true }; }, 'admin');
  r.patch('/admin/calls/settings', async ({ body }) => saveSettings(L.pick(body || {}, ['on', 'daily_cap', 'fee'])), 'admin');
  r.get('/admin/calls/status', async () => ({ twilio: !!twilio(), elevenlabs: !!key(), agent: agentId(), phone_imported: !!(await settings()).phone_number_id, ...(await settings()) }), 'admin');

  ctx.queueSellerCall = queue;
  return { tick, queue, finish, settings, inHours, tzOf };
};
