'use strict';
// Revenue Leak Reports (owner, Dec 9): every good-fit prospect gets a private one-page report built ONLY from public facts
// about their business: review quotes that mention missed calls, no callback, slow replies or no-shows (verbatim, dated,
// linked), what their website offers (online booking, after-hours contact), an estimate from their industry's typical
// numbers (clearly labelled as an estimate), and the three fixes Donna would build first. The outreach email links to it;
// the first time the prospect opens it, the owner gets a ping ("X just opened their Leak Report").
//
//   ctx.buildLeak(contact)   research + store contact.leak (called by the qualifier for good fits; admin can rebuild)
//   ctx.leakLink(id)         signed, unguessable link to the report
//   GET /public/donna/leak   the report page (noindex), marks leak_viewed_at once and notifies the owner
const crypto = require('crypto');

module.exports = (r, ctx) => {
  const { store, L } = ctx;
  const OFFICE = 'donna';
  const base = () => (ctx.env.PUBLIC_URL || 'https://donna-hq-production.up.railway.app').replace(/\/+$/, '');
  const key = () => L.appKey(ctx.env) || Buffer.from(String(ctx.env.DONNA_ADMIN_TOKEN || 'donna'));
  const sign = id => crypto.createHmac('sha256', key()).update('leak:' + id).digest('hex').slice(0, 24);
  const leakLink = id => `${base()}/api/public/donna/leak?c=${encodeURIComponent(id)}&s=${sign(id)}`;
  ctx.leakLink = leakLink;

  // Typical value of one new customer by industry: example values to start an estimate, never presented as research.
  const VALUES = [[/hvac|plumb|electric|roof|contract|renovat|landscap|clean|pest|garage|handyman|paint/i, 400], [/salon|barber|spa|lash|brow|beauty|nail|tattoo/i, 120],
    [/dent|chiro|clinic|physio|massage|optom|vet/i, 250], [/law|legal|lawyer/i, 3000], [/auto|detail|mechanic|tire|car/i, 350], [/real estate|realtor|mortgage/i, 3000],
    [/restaurant|food|cafe|bbq|catering|bakery/i, 60]];
  const valueFor = niche => { for (const [re, v] of VALUES) if (re.test(niche || '')) return v; return 250; };

  async function buildLeak(c) {
    if (!ctx.officeThink) return { ok: false, error: 'office not loaded' };
    const res = await ctx.officeThink('qualifier',
      `You research ONE local business for a short "Revenue Leak Report". Use web search for their Google reviews, Yelp or other review pages, and web_fetch for their website. Report ONLY what pages actually show. Quotes must be copied word for word (max 25 words each) from a real review, with the page URL and the review date if shown. Never invent a quote, a number or a fact. If you find nothing, return empty lists.`,
      `Business: ${c.company}\nWebsite: ${c.website}\nCity: ${c.city || ''}\nIndustry: ${c.niche || ''}\nFind reviews that mention: calls not answered, voicemail, no callback, slow or no reply, hard to book, no-shows, waiting. Check their site for: online booking, after-hours contact, live chat, a promised reply time.\nReturn ONLY JSON: {"quotes":[{"text":"exact words","source":"Google|Yelp|...","url":"https://...","date":"as shown or empty"}],"online_booking":true,"after_hours":false,"live_chat":false,"reply_promise":"text or empty","site_notes":"one line of what the site shows","fixes":["fix 1 (plain English, under 12 words)","fix 2","fix 3"]}`,
      1800, { web: { search: 4, fetch: 3 } });
    if (!res.ok) return { ok: false, error: res.over_budget ? 'daily AI budget reached' : res.not_connected ? 'AI not connected' : res.error };
    const j = (ctx.officeJson && ctx.officeJson(res.text)) || {};
    const quotes = (Array.isArray(j.quotes) ? j.quotes : []).map(q => ({ text: L.str(q.text, 220), source: L.str(q.source, 40), url: /^https?:\/\//.test(q.url || '') ? L.str(q.url, 400) : '', date: L.str(q.date, 40) }))
      .filter(q => q.text && q.url).slice(0, 3);
    const fixes = (Array.isArray(j.fixes) ? j.fixes : []).map(f => L.str(f, 120)).filter(Boolean).slice(0, 3);
    const leak = { built_at: ctx.now(), quotes, online_booking: j.online_booking === true, after_hours: j.after_hours === true, live_chat: j.live_chat === true,
      reply_promise: L.str(j.reply_promise, 160), site_notes: L.str(j.site_notes, 300),
      fixes: fixes.length ? fixes : ['Answer every call, day and night, and text back anyone who hangs up', 'Reply to every website and social inquiry within minutes', 'Remind every booking and follow up every quote automatically'],
      value: valueFor(c.niche) };
    await store.update(OFFICE, 'contacts', c.id, { leak });
    return { ok: true, leak, url: leakLink(c.id) };
  }
  ctx.buildLeak = buildLeak;

  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const html = body => ({ __raw: true, headers: { 'content-type': 'text/html; charset=utf-8', 'x-robots-tag': 'noindex, nofollow', 'cache-control': 'no-store' }, body });

  function page(c, st, unsub) {
    const lk = c.leak || {};
    const booking = ((st.booking || {}).link) || '';
    const day = String(lk.built_at || '').slice(0, 10);
    const check = (ok, yes, no) => `<li class="${ok ? 'ok' : 'leak'}"><b>${ok ? '✓' : '✕'}</b>${esc(ok ? yes : no)}</li>`;
    const quotes = (lk.quotes || []).map(q => `<blockquote>“${esc(q.text)}”<cite>${esc(q.source || 'Review')}${q.date ? ' · ' + esc(q.date) : ''} · <a href="${esc(q.url)}" rel="noopener nofollow" target="_blank">source</a></cite></blockquote>`).join('');
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>Revenue Leak Report · ${esc(c.company)}</title>
<style>
:root{--bg:#070506;--card:#140d10;--line:#3a2a20;--ink:#f3ece4;--mute:#b5a99c;--gold:#d6b25e;--wine:#7a1428;--bad:#e0715f;--good:#8fc79a}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(1200px 600px at 80% -10%,#2a0d16 0,transparent 60%),var(--bg);color:var(--ink);font:16px/1.55 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
.w{max-width:760px;margin:0 auto;padding:32px max(18px,env(safe-area-inset-left)) 48px}
.brand{font-family:Georgia,serif;font-size:22px;letter-spacing:.02em}.brand i{color:var(--gold);font-style:normal}
.eyebrow{color:var(--gold);text-transform:uppercase;letter-spacing:.22em;font-size:12px;margin:28px 0 6px}
h1{font-family:Georgia,serif;font-weight:400;font-size:clamp(30px,6vw,46px);line-height:1.1;margin:0 0 10px;text-wrap:balance}
h2{font-family:Georgia,serif;font-weight:400;font-size:24px;margin:0 0 12px}
.sub{color:var(--mute);margin:0 0 24px}
.card{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:22px;margin:16px 0}
blockquote{margin:0 0 14px;padding:12px 16px;border-left:3px solid var(--wine);background:#1b1115;border-radius:8px}
cite{display:block;color:var(--mute);font-size:13px;font-style:normal;margin-top:6px}cite a{color:var(--gold)}
ul.chk{list-style:none;padding:0;margin:0}ul.chk li{padding:6px 0;display:flex;gap:10px}li.ok b{color:var(--good)}li.leak b{color:var(--bad)}
.calc label{display:flex;justify-content:space-between;gap:12px;margin:14px 0 4px;color:var(--mute);font-size:14px}
input[type=range]{width:100%;accent-color:var(--gold)}
.big{font-family:Georgia,serif;color:var(--gold);font-size:clamp(36px,8vw,54px);line-height:1}
.note{color:var(--mute);font-size:13px}
ol{padding-left:20px;margin:0}ol li{margin:6px 0}
.btn{display:inline-block;background:linear-gradient(180deg,#e9cf86,#b88d3b);color:#1a1006;text-decoration:none;font-weight:700;letter-spacing:.08em;text-transform:uppercase;font-size:13px;padding:16px 26px;border-radius:999px;margin-top:8px}
footer{color:var(--mute);font-size:12px;margin-top:28px;border-top:1px solid var(--line);padding-top:14px}footer a{color:var(--mute)}
</style></head><body><div class="w">
<div class="brand">Donna<i>.AI</i></div>
<p class="eyebrow">Revenue Leak Report${day ? ' · ' + esc(day) : ''}</p>
<h1>Where ${esc(c.company)} may be losing customers</h1>
<p class="sub">Built from public information only: your reviews and your website. Nothing here is guessed about your business except the estimate, which you can adjust.</p>
${quotes ? `<div class="card"><h2>What your customers wrote</h2>${quotes}</div>` : ''}
<div class="card"><h2>What your website shows</h2><ul class="chk">
${check(lk.online_booking, 'Customers can book online', 'No online booking found: every booking needs a call or a message')}
${check(lk.after_hours, 'There is a way to reach you after hours', 'No after-hours option found: evening and weekend callers may go elsewhere')}
${check(lk.live_chat || !!lk.reply_promise, lk.reply_promise ? 'You promise a reply: ' + lk.reply_promise : 'Visitors can chat with you on the site', 'No promised reply time and no live chat')}
</ul>${lk.site_notes ? `<p class="note">${esc(lk.site_notes)}</p>` : ''}</div>
<div class="card calc"><h2>What it could cost</h2>
<label>Calls or messages you miss in a week <b id="mv">5</b></label><input id="m" type="range" min="0" max="40" value="5">
<label>Value of one new customer <b id="vv">$${esc(lk.value || 250)}</b></label><input id="v" type="range" min="25" max="5000" step="25" value="${esc(lk.value || 250)}">
<label>Out of 10 missed, how many would have paid <b id="cv">3</b></label><input id="cl" type="range" min="1" max="10" value="3">
<p style="margin:18px 0 4px" class="note">Estimated revenue walking out each month</p><div class="big" id="out">$0</div>
<p class="note">An estimate from typical numbers for your industry, not a measurement. Move the sliders to match your business.</p></div>
<div class="card"><h2>What we'd build first</h2><ol>${(lk.fixes || []).map(f => `<li>${esc(f)}</li>`).join('')}</ol>
${booking ? `<a class="btn" href="${esc(booking)}" target="_blank" rel="noopener">Book my free 20-min Revenue Leak Audit</a>` : ''}
<p class="note" style="margin-top:12px">In 20 minutes we check these numbers with you and show exactly what we'd build. No cost, no obligation.</p></div>
<footer>${esc(st.sender.company || 'Donna.AI')}${st.sender.address ? ' · ' + esc(st.sender.address) : ''}${st.sender.email ? ' · ' + esc(st.sender.email) : ''}<br>You're receiving this because your business email is published on your website. <a href="${esc(unsub)}">Don't contact me again</a>.</footer>
</div><script>
(function(){var m=document.getElementById('m'),v=document.getElementById('v'),c=document.getElementById('cl'),o=document.getElementById('out');
function f(){var n=Math.round(+m.value*4.33*(+c.value/10)*(+v.value));document.getElementById('mv').textContent=m.value;document.getElementById('vv').textContent='$'+(+v.value).toLocaleString();document.getElementById('cv').textContent=c.value;o.textContent='$'+n.toLocaleString()+' / month';}
[m,v,c].forEach(function(e){e.addEventListener('input',f)});f();})();
</script></body></html>`;
  }

  r.get('/public/donna/leak', async ({ query }) => {
    const id = String(query.c || '');
    if (!id || !L.eq(sign(id), String(query.s || ''))) return html('<!doctype html><p style="font-family:system-ui">That link is not valid.</p>');
    const c = await store.get(OFFICE, 'contacts', id);
    if (!c || !c.leak || c.unsubscribed) return html('<!doctype html><p style="font-family:system-ui">This report is no longer available.</p>');
    const st = await ctx.officeSettings();
    if (!c.leak_viewed_at && query.preview !== '1') {   // the owner's own look (HQ link carries preview=1) is not the prospect opening it
      await store.update(OFFICE, 'contacts', c.id, { leak_viewed_at: ctx.now(), last_activity: ctx.now() });
      if (ctx.notify) await ctx.notify('hot_reply', `${c.company} just opened their Leak Report`, `${c.name || 'The owner'} at ${c.company} (${c.niche || ''}, ${c.city || ''}) is reading it now. A friendly call or reply today is well timed.`, { ref: c.id, key: 'leak-view:' + c.id });
    }
    let unsub = '#';
    try { unsub = `${base()}/api/public/donna/unsubscribe?c=${encodeURIComponent(c.id)}&s=${crypto.createHmac('sha256', key()).update('unsub:' + c.id).digest('hex').slice(0, 24)}`; } catch {}
    return html(page(c, st, unsub));
  }, 'public');

  // Admin: (re)build one prospect's report and get its link (for email, print or an in-person visit).
  r.post('/admin/office/prospects/:id/leak', async ({ params }) => {
    const c = await store.get(OFFICE, 'contacts', params.id); if (!c) throw L.notFound();
    const out = await buildLeak(c); if (!out.ok) throw new L.HttpError(503, out.error || 'could not build the report');
    return out;
  }, 'admin');

  return {};
};
