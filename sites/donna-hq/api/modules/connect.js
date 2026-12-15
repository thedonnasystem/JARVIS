'use strict';
// Social accounts by click (owner, Dec 13 2026: "connect all socials so it can post autonomously"). The owner taps a link from
// Jarvis, logs in to Facebook / Google / TikTok and taps Allow; Donna does the rest: swaps the code for long-lived tokens, finds
// his Page and Instagram account and channel, stores everything sealed, then posts anything that was approved and waiting.
//
//   GET /public/connect/:what?e&s          signed start link (what = meta | youtube | tiktok), valid 2 days, redirects to the login
//   GET /public/connect/:what/callback     the platform sends him back here with a code
//   POST /admin/connect/links              { send: true } -> the three links (and sends them to his Telegram)
//
// The developer apps (Meta app id + secret, Google OAuth client, TikTok client key + secret) are made once and stored first.
const crypto = require('crypto');
const L = require('../lib');

const G = 'https://graph.facebook.com/v21.0';
const META_SCOPES = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts', 'pages_manage_metadata', 'pages_messaging', 'instagram_basic', 'instagram_content_publish', 'instagram_manage_comments', 'instagram_manage_messages', 'business_management'];
const YT_SCOPES = ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly'];
const TT_SCOPES = ['user.info.basic', 'video.upload', 'video.publish'];
const NAMES = { meta: 'Instagram + Facebook', youtube: 'YouTube', tiktok: 'TikTok', ytlabel: 'Your YouTube likes (B2B Records beat finder)' };

module.exports = (r, ctx) => {
  const { store } = ctx; const OFFICE = 'donna';
  const fetchImpl = (...a) => ctx.integrations.fetch(...a);
  const base = () => (ctx.env.PUBLIC_URL || 'https://donna-hq-production.up.railway.app').replace(/\/+$/, '');
  const key = () => L.appKey(ctx.env) || Buffer.from(String(ctx.env.DONNA_ADMIN_TOKEN || 'donna-connect'));
  const sig = (what, e) => crypto.createHmac('sha256', key()).update(`connect:${what}:${e}`).digest('hex').slice(0, 32);
  const now = () => Date.parse(ctx.now());
  const link = what => { const e = now() + 2 * 864e5; return `${base()}/api/public/connect/${what}?e=${e}&s=${sig(what, e)}`; };
  const callback = what => `${base()}/api/public/connect/${what}/callback`;
  const signedOk = (what, e, s) => !!e && Number(e) > now() && L.eq(sig(what, e), String(s || ''));
  const state = what => { const e = now() + 30 * 60e3; return `${e}.${sig(what + ':state', e)}`; };
  const stateOk = (what, s) => { const [e, h] = String(s || '').split('.'); return signedOk(what + ':state', e, h); };
  const esc = x => String(x == null ? '' : x).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const page = (title, body) => ({ __raw: true, body: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>body{font:17px/1.45 system-ui,sans-serif;background:#0f0f10;color:#f4f1ea;margin:0;padding:28px 18px;max-width:560px}h1{font-size:22px}code{background:#1b1b1d;padding:2px 6px;border-radius:6px}</style>${body}`, headers: { 'content-type': 'text/html; charset=utf-8' } });
  const go = url => ({ __raw: true, status: 302, body: '', headers: { location: url } });
  async function j(res) { const t = await res.text(); let b; try { b = JSON.parse(t); } catch { b = { raw: t.slice(0, 200) }; } if (!res.ok || b.error) { const m = (b.error && (b.error.message || b.error_description || b.error)) || b.error_description || b.message || ('HTTP ' + res.status); throw new Error(L.str(typeof m === 'string' ? m : JSON.stringify(m), 300)); } return b; }

  // ---- start: send him to the platform's login ---------------------------------------------------------------------
  async function startUrl(what) {
    if (what === 'meta') {
      const c = await ctx.integrations.creds(OFFICE, 'meta'); if (!c.app_id || !c.app_secret) return null;
      return `https://www.facebook.com/v21.0/dialog/oauth?${new URLSearchParams({ client_id: c.app_id, redirect_uri: callback('meta'), state: state('meta'), scope: META_SCOPES.join(','), response_type: 'code' })}`;
    }
    if (what === 'youtube') {
      const c = await ctx.integrations.creds(OFFICE, 'youtube'); if (!c.client_id || !c.client_secret) return null;
      return `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({ client_id: c.client_id, redirect_uri: callback('youtube'), response_type: 'code', scope: YT_SCOPES.join(' '), access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state: state('youtube') })}`;
    }
    if (what === 'ytlabel') {   // his own Google account (where he likes beats), read-only, same Google app as Donna's channel
      const c = await ctx.integrations.creds(OFFICE, 'youtube'); if (!c.client_id || !c.client_secret) return null;
      return `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({ client_id: c.client_id, redirect_uri: callback('ytlabel'), response_type: 'code', scope: 'https://www.googleapis.com/auth/youtube.readonly', access_type: 'offline', prompt: 'consent select_account', state: state('ytlabel') })}`;
    }
    if (what === 'tiktok') {
      const c = await ctx.integrations.creds(OFFICE, 'tiktok'); if (!c.client_key || !c.client_secret) return null;
      return `https://www.tiktok.com/v2/auth/authorize/?${new URLSearchParams({ client_key: c.client_key, response_type: 'code', scope: TT_SCOPES.join(','), redirect_uri: callback('tiktok'), state: state('tiktok') })}`;
    }
    return null;
  }
  r.get('/public/connect/:what', async ({ params, query }) => {
    const what = params.what; if (!NAMES[what]) throw L.notFound('unknown account type');
    if (!signedOk(what, query.e, query.s)) return page('Link expired', '<h1>This link expired.</h1><p>Ask Jarvis for a fresh one.</p>');
    const url = await startUrl(what);
    if (!url) return page('Not ready', `<h1>${esc(NAMES[what])} isn't ready yet.</h1><p>The developer app for it hasn't been set up. Claude does that part with you once.</p>`);
    return go(url);
  }, 'public');

  // ---- callbacks: code -> long-lived tokens -> stored ------------------------------------------------------------------
  const FINISH = {
    async meta(code) {
      const c = await ctx.integrations.creds(OFFICE, 'meta');
      const short = await j(await fetchImpl(`${G}/oauth/access_token?${new URLSearchParams({ client_id: c.app_id, client_secret: c.app_secret, redirect_uri: callback('meta'), code })}`));
      const long = await j(await fetchImpl(`${G}/oauth/access_token?${new URLSearchParams({ grant_type: 'fb_exchange_token', client_id: c.app_id, client_secret: c.app_secret, fb_exchange_token: short.access_token })}`));
      const pages = (await j(await fetchImpl(`${G}/me/accounts?fields=id,name,username,access_token,instagram_business_account{id,username}&limit=100&access_token=${encodeURIComponent(long.access_token)}`))).data || [];
      if (!pages.length) throw new Error('no Facebook Page found on that account. Instagram posting needs a Page linked to the Instagram account.');
      await savePages(pages);
      const pick = await pageFor(await brandNames());
      await useForDonna(pick);
      const others = pages.filter(p => p.id !== pick.page_id);
      return `Facebook Page <b>${esc(pick.name)}</b>${pick.ig_user_id ? ` and Instagram <b>@${esc(pick.ig_username || pick.ig_user_id)}</b>` : ' (no Instagram account is linked to this Page yet: link it in Instagram settings, then tap the link again)'} for Donna's posts`
        + (others.length ? `<p>Also saved, ready for your other brands: ${others.map(p => esc(p.name)).join(', ')}. Each brand's posts go to the Page whose name matches it.</p>` : '');
    },
    async youtube(code) {
      const c = await ctx.integrations.creds(OFFICE, 'youtube');
      const tok = await j(await fetchImpl('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({ code, client_id: c.client_id, client_secret: c.client_secret, redirect_uri: callback('youtube'), grant_type: 'authorization_code' }) }));
      if (!tok.refresh_token) throw new Error('Google did not give a lasting login. Remove Donna from your Google account permissions and tap the link again.');
      let channel = '';
      try { const ch = await j(await fetchImpl('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', { headers: { authorization: 'Bearer ' + tok.access_token } })); channel = ((ch.items || [])[0] || {}).snippet ? ch.items[0].snippet.title : ''; } catch { /* the channel name is a nicety */ }
      await ctx.integrations.save(OFFICE, 'youtube', { channel }, { refresh_token: tok.refresh_token });
      return `YouTube channel <b>${esc(channel || 'connected')}</b>`;
    },
    async ytlabel(code) {
      const c = await ctx.integrations.creds(OFFICE, 'youtube');
      const tok = await j(await fetchImpl('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({ code, client_id: c.client_id, client_secret: c.client_secret, redirect_uri: callback('ytlabel'), grant_type: 'authorization_code' }) }));
      if (!tok.refresh_token) throw new Error('Google did not give a lasting login. Remove the app from your Google account permissions and tap the link again.');
      let channel = '';
      try { const ch = await j(await fetchImpl('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', { headers: { authorization: 'Bearer ' + tok.access_token } })); channel = ((ch.items || [])[0] || {}).snippet ? ch.items[0].snippet.title : ''; } catch { /* nicety */ }
      await ctx.integrations.save('label', 'ytlabel', { channel }, { refresh_token: tok.refresh_token });
      if (ctx.mod.label && ctx.mod.label.syncLikes) { try { await ctx.mod.label.syncLikes(); } catch { /* the weekly run retries */ } }
      return `Your YouTube likes (<b>${esc(channel || 'connected')}</b>) for the beat finder`;
    },
    async tiktok(code) {
      const c = await ctx.integrations.creds(OFFICE, 'tiktok');
      const tok = await j(await fetchImpl('https://open.tiktokapis.com/v2/oauth/token/', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_key: c.client_key, client_secret: c.client_secret, code, grant_type: 'authorization_code', redirect_uri: callback('tiktok') }) }));
      let username = '';
      try { const u = await j(await fetchImpl('https://open.tiktokapis.com/v2/user/info/?fields=display_name,username', { headers: { authorization: 'Bearer ' + tok.access_token } })); username = ((u.data || {}).user || {}).username || ((u.data || {}).user || {}).display_name || ''; } catch { /* nicety */ }
      await ctx.integrations.save(OFFICE, 'tiktok', { username, expires_at: new Date(now() + (tok.expires_in || 86400) * 1000).toISOString() }, { access_token: tok.access_token, refresh_token: tok.refresh_token });
      return `TikTok <b>${esc(username ? '@' + username : 'connected')}</b>`;
    },
  };
  r.get('/public/connect/:what/callback', async ({ params, query }) => {
    const what = params.what; if (!FINISH[what]) throw L.notFound('unknown account type');
    if (query.error || query.error_reason) return page('Not connected', `<h1>Not connected.</h1><p>${esc(query.error_description || query.error_reason || query.error)}</p><p>Tap the link in Jarvis to try again.</p>`);
    if (!stateOk(what, query.state)) return page('Expired', '<h1>That login took too long.</h1><p>Tap the link in Jarvis again.</p>');
    let done;
    try { done = await FINISH[what](String(query.code || '')); } catch (e) {
      if (ctx.notify) await ctx.notify('alert', `${NAMES[what]} didn't connect`, L.str(e.message, 300), { key: `connect-fail:${what}:${ctx.now().slice(0, 13)}` });
      return page('Not connected', `<h1>${esc(NAMES[what])} didn't connect.</h1><p>${esc(e.message)}</p>`);
    }
    await store.insert(OFFICE, 'events', { type: 'social.connected', what, at: ctx.now() });
    const posted = await postWaiting();
    if (ctx.notify) await ctx.notify('alert', `${NAMES[what]} connected`, `${done.replace(/<[^>]+>/g, '')}${posted ? ` ${posted} approved video(s) are going out now.` : ''}`, { key: `connected:${what}:${ctx.now().slice(0, 13)}` });
    return page('Connected', `<h1>✅ Connected.</h1><p>${done}</p>${posted ? `<p>${posted} approved video(s) are going out now.</p>` : ''}<p>You can close this.</p>`);
  }, 'public');

  // ---- every Page he owns, and which one a brand posts to (owner, Dec 13 2026: "handle multiple pages I own, but I don't have
  // to select, it should just know which one to go to"). All Pages are kept (tokens sealed); a brand's posts go to the Page whose
  // name or Instagram handle best matches the brand's own names. No match at all: the one with Instagram linked, and he is told.
  const norm = x => String(x || '').toLowerCase().replace(/\.(ai|com|ca|co)\b/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  async function savePages(pages) {
    const k = L.appKey(ctx.env); if (!k) throw new L.HttpError(503, 'DONNA_APP_KEY is not set, so keys cannot be stored safely');
    for (const p of pages) {
      const ig = p.instagram_business_account || {};
      const row = { page_id: p.id, name: p.name, username: p.username || null, ig_user_id: ig.id || null, ig_username: ig.username || null, token_sealed: L.seal(k, `donna:page:${p.id}`, p.access_token), saved_at: ctx.now() };
      const [old] = await store.find(OFFICE, 'social_pages', { page_id: p.id });
      if (old) await store.update(OFFICE, 'social_pages', old.id, row); else await store.insert(OFFICE, 'social_pages', row);
    }
  }
  function matchScore(page, names) {
    const hay = [page.name, page.username, page.ig_username].map(norm).filter(Boolean);
    let best = 0;
    for (const n of names.map(norm).filter(Boolean)) for (const h of hay) {
      if (h === n) best = Math.max(best, 100);
      else if (h.includes(n) || n.includes(h)) best = Math.max(best, 60 + Math.min(n.length, h.length));
      else { const a = new Set(n.split(' ')), b = h.split(' '); const shared = b.filter(w => w.length > 2 && a.has(w)).length; if (shared) best = Math.max(best, 20 * shared); }
    }
    return best + (page.ig_user_id ? 5 : 0);
  }
  async function pageFor(names) {
    const pages = await store.find(OFFICE, 'social_pages', {}, { limit: 200 });
    if (!pages.length) return null;
    const ranked = pages.map(p => ({ p, s: matchScore(p, names) })).sort((a, b) => b.s - a.s);
    const top = ranked[0];
    const k = L.appKey(ctx.env);
    return { ...top.p, matched: top.s > 5, token: k ? L.unseal(k, `donna:page:${top.p.page_id}`, top.p.token_sealed) : null };
  }
  async function brandNames() {
    const st = await ctx.officeSettings();
    return ['Donna', 'Donna.AI', 'Donna AI', st.sender && st.sender.company, ...(st.social_names || [])].filter(Boolean);
  }
  async function useForDonna(pick) {
    if (!pick || !pick.token) return;
    await ctx.integrations.save(OFFICE, 'meta', { page_id: pick.page_id, page_name: pick.name, ig_user_id: pick.ig_user_id || '', ig_username: pick.ig_username || '' }, { page_token: pick.token });
    if (!pick.matched && ctx.notify) await ctx.notify('alert', `Donna posts to "${pick.name}" for now`, `None of your Pages is named like Donna.AI, so I used "${pick.name}". Rename the right Page or tell Claude which one.`, { key: 'page-guess:' + pick.page_id });
  }
  ctx.socialPageFor = names => pageFor(Array.isArray(names) ? names : [names]);   // for other brands' offices later

  // Approved videos that were waiting for an account go out as soon as one is connected.
  async function postWaiting() {
    let n = 0;
    for (const a of await store.find(OFFICE, 'approvals', { kind: 'content_post', status: 'approved_waiting' }, { limit: 50 })) {
      try { const x = await ctx.mod.office.decide(a.id, { approve: true }); if (x && ['sent', 'auto_sent'].includes(x.status)) n++; } catch { /* stays waiting */ }
    }
    return n;
  }

  // ---- the links, for Jarvis or the owner ------------------------------------------------------------------------------
  async function links() {
    const out = {};
    for (const what of Object.keys(NAMES)) out[what] = { name: NAMES[what], ready: !!(await startUrl(what)), connected: !!(await connectedNow(what)), url: link(what) };
    return out;
  }
  async function connectedNow(what) {
    if (what === 'ytlabel') return !!(await ctx.integrations.creds('label', 'ytlabel')).refresh_token;
    const c = await ctx.integrations.creds(OFFICE, what);
    return what === 'meta' ? !!(c.page_token && c.page_id) : what === 'youtube' ? !!c.refresh_token : !!c.access_token;
  }
  r.post('/admin/connect/links', async ({ body }) => (body && body.send ? sendLinks() : links()), 'admin');
  r.get('/admin/connect/status', async () => ({ ...(await links()), pages: (await store.find(OFFICE, 'social_pages', {}, { limit: 200 })).map(p => ({ name: p.name, instagram: p.ig_username, page_id: p.page_id })) }), 'admin');

  // Once a developer app is ready and the account isn't connected, the owner gets the links in Telegram (at most once a day, daytime).
  async function sendLinks() {
    const ls = await links();
    const lines = Object.values(ls).map(x => x.connected ? `✅ ${x.name}: connected` : x.ready ? `👉 ${x.name}: ${x.url}` : `⏳ ${x.name}: developer app not set up yet`);
    if (ctx.officeTelegram) await ctx.officeTelegram('sendMessage', { text: `Connect Donna's social accounts (tap, log in, Allow):\n\n${lines.join('\n')}\n\nLinks work for 2 days.`, disable_web_page_preview: true });
    return ls;
  }
  async function tick() {
    const hm = L.localParts(ctx.now()).hm; if (hm < '09:00' || hm >= '21:00') return { held: 'night' };
    const ls = await links(); const due = Object.values(ls).some(x => x.ready && !x.connected);
    if (!due) return { due: false };
    const today = ctx.now().slice(0, 10);
    if ((await store.find(OFFICE, 'events', { type: 'connect.links_sent', day: today })).length) return { sent: 'already today' };
    await sendLinks(); await store.insert(OFFICE, 'events', { type: 'connect.links_sent', day: today, at: ctx.now() });
    return { sent: true };
  }
  ctx.connectLink = link;
  return { links, postWaiting, sendLinks, tick, pageFor, brandNames };
};
