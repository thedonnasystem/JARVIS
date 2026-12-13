'use strict';
// Social accounts by click: signed links, OAuth callbacks store long-lived tokens, approved videos waiting go out on connect;
// YouTube/TikTok approved videos come to the owner's Telegram once to post by hand until those platforms approve the app.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');

const crypto = require('crypto');
const { createApi } = require('../api/index.js');
const { MemoryStore } = require('../api/store.js');

async function boot(env = {}) {
  let clock = '2026-12-14T15:00:00.000Z';
  const calls = [], sent = [];
  const reply = (b, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(b), json: async () => b, arrayBuffer: async () => Buffer.from('VID') });
  const fetchImpl = async (url, opt = {}) => {
    calls.push({ url, opt });
    if (url.includes('api.telegram.org')) { sent.push({ url, opt }); return reply({ ok: true }); }
    if (url.includes('/oauth/access_token') && url.includes('fb_exchange_token')) return reply({ access_token: 'LONGUSER' });
    if (url.includes('/oauth/access_token')) return reply({ access_token: 'SHORTUSER' });
    if (url.includes('/me/accounts')) return reply({ data: [{ id: 'P0', name: 'Rightway Auto Detailing', access_token: 'PT0', instagram_business_account: { id: 'IG0', username: 'rightway.detailing' } }, { id: 'PAGE1', name: 'Donna.AI', access_token: 'PAGETOKEN', instagram_business_account: { id: 'IG1', username: 'donna.ai' } }, { id: 'P2', name: 'Alfendinoz', access_token: 'PT2' }] });
    if (url.includes('oauth2.googleapis.com/token')) return reply({ access_token: 'GAT', refresh_token: 'GRT' });
    if (url.includes('youtube/v3/channels')) return reply({ items: [{ snippet: { title: 'Donna AI' } }] });
    if (url.includes('open.tiktokapis.com/v2/oauth/token')) return reply({ access_token: 'TTA', refresh_token: 'TTR', expires_in: 86400 });
    if (url.includes('open.tiktokapis.com/v2/user/info')) return reply({ data: { user: { username: 'donna.ai' } } });
    if (url.includes('/media_publish')) return reply({ id: 'igpost1' });
    if (url.includes('/IG1/media')) return reply({ id: 'cont1' });
    if (url.includes('fields=status_code')) return reply({ status_code: 'FINISHED' });
    if (url.includes('/PAGE1/videos')) return reply({ id: 'fb1' });
    return reply({});
  };
  const api = createApi({ store: new MemoryStore(), fetchImpl, clock: () => clock,
    env: { NODE_ENV: 'test', PUBLIC_URL: 'https://hq.test', DONNA_ADMIN_TOKEN: 'admin', DONNA_APP_KEY: crypto.randomBytes(32).toString('base64'), TELEGRAM_BOT_TOKEN: 'tg', DONNA_OWNER_CHAT_ID: '42', META_APP_ID: 'APP', META_APP_SECRET: 'SEC', YOUTUBE_CLIENT_ID: 'GCID', YOUTUBE_CLIENT_SECRET: 'GCS', TIKTOK_CLIENT_KEY: 'TCK', TIKTOK_CLIENT_SECRET: 'TCS', ...env } });
  await api.ctx.ensureDonna();
  const server = http.createServer((req, res) => { let raw = ''; req.on('data', d => (raw += d)); req.on('end', () => api.handle(req, res, raw)); });
  await new Promise(r => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, p, body) => { const res = await fetch(base + p, { method, redirect: 'manual', headers: { authorization: 'Bearer admin', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }); const t = await res.text(); let b; try { b = JSON.parse(t); } catch { b = t; } return { status: res.status, body: b }; };
  return { api, calls, sent, call, base, setNow: v => (clock = v), close: () => new Promise(r => server.close(r)) };
}

test('connect by click: signed links, Meta finds the Page with Instagram, YouTube and TikTok keep lasting logins; waiting videos go out', async () => {
  const t = await boot();
  try {
    const st = t.api.ctx.store;
    const m1 = await t.api.ctx.media.put(Buffer.from('VIDEO'), 'video/mp4', 'test');
    const post = await st.insert('donna', 'posts', { hook: 'Hook', caption: 'cap', status: 'waiting_approval', media_id: m1 });
    const a = await t.api.ctx.officeQueue('content_post', { to: 'social', subject: 'Hook', body: 'Caption #donna', meta: { post_id: post.id, media_id: m1 } });
    const d = await t.api.ctx.mod.office.decide(a.id, { approve: true });
    assert.equal(d.status, 'approved_waiting', 'nothing connected yet');
    const ho = t.sent.filter(s => s.url.endsWith('/sendVideo')).map(s => JSON.parse(s.opt.body));
    assert.equal(ho.length, 1); assert.match(ho[0].caption, /Post this on YouTube Shorts and TikTok/);
    assert.equal(JSON.parse(t.sent.filter(s => s.url.endsWith('/sendMessage')).pop().opt.body).text, 'Caption #donna', 'caption on its own, easy to copy');

    const links = (await t.call('POST', '/admin/connect/links', { send: true })).body;
    assert.ok(links.meta.ready && links.youtube.ready && links.tiktok.ready && !links.meta.connected);
    assert.match(JSON.parse(t.sent.pop().opt.body).text, /Instagram \+ Facebook: https:\/\/hq\.test\/api\/public\/connect\/meta\?e=\d+&s=/);
    const local = u => u.replace('https://hq.test/api', t.base);
    const bad = await fetch(local(links.meta.url).replace(/s=[0-9a-f]+/, 's=' + '0'.repeat(32)), { redirect: 'manual' });
    assert.match(await bad.text(), /expired/);
    const go = await fetch(local(links.meta.url), { redirect: 'manual' });
    assert.equal(go.status, 302);
    const fb = new URL(go.headers.get('location'));
    assert.equal(fb.hostname, 'www.facebook.com'); assert.match(fb.searchParams.get('scope'), /instagram_content_publish/);
    const cb = await fetch(t.base + '/public/connect/meta/callback?code=C1&state=' + encodeURIComponent(fb.searchParams.get('state')));
    const html = await cb.text();
    assert.match(html, /Donna\.AI<\/b> and Instagram <b>@donna\.ai<\/b> for Donna's posts/); assert.match(html, /1 approved video\(s\) are going out now/);
    assert.match(html, /ready for your other brands: Rightway Auto Detailing, Alfendinoz/);
    const rw = await t.api.ctx.socialPageFor('Rightway Detailing');
    assert.equal(rw.page_id, 'P0'); assert.equal(rw.token, 'PT0', 'each brand goes to its own Page, no picking');
    assert.equal((await t.api.ctx.socialPageFor(['Alfendinoz'])).page_id, 'P2');
    const stored = await st.find('donna', 'social_pages', {});
    assert.equal(stored.length, 3); assert.ok(stored.every(p => !JSON.stringify(p).includes('PT0')), 'tokens are sealed at rest');
    const meta = await t.api.ctx.integrations.creds('donna', 'meta');
    assert.equal(meta.page_token, 'PAGETOKEN'); assert.equal(meta.ig_user_id, 'IG1');
    assert.equal((await st.get('donna', 'approvals', a.id)).status, 'sent');
    assert.deepEqual((await st.get('donna', 'posts', post.id)).published, { instagram: 'igpost1', facebook: 'fb1' });
    assert.equal(t.sent.filter(s => s.url.endsWith('/sendVideo')).length, 1, 'the hand-off was sent once only');
    const forged = await fetch(t.base + '/public/connect/meta/callback?code=C1&state=123.abc');
    assert.match(await forged.text(), /took too long/);

    const yt = new URL((await fetch(local(links.youtube.url), { redirect: 'manual' })).headers.get('location'));
    assert.equal(yt.searchParams.get('access_type'), 'offline');
    assert.match(await (await fetch(t.base + '/public/connect/youtube/callback?code=G1&state=' + encodeURIComponent(yt.searchParams.get('state')))).text(), /YouTube channel <b>Donna AI/);
    assert.equal((await t.api.ctx.integrations.creds('donna', 'youtube')).refresh_token, 'GRT');
    const tt = new URL((await fetch(local(links.tiktok.url), { redirect: 'manual' })).headers.get('location'));
    assert.equal(tt.searchParams.get('client_key'), 'TCK');
    assert.match(await (await fetch(t.base + '/public/connect/tiktok/callback?code=T1&state=' + encodeURIComponent(tt.searchParams.get('state')))).text(), /TikTok <b>@donna\.ai/);
    const tk = await t.api.ctx.integrations.creds('donna', 'tiktok');
    assert.equal(tk.refresh_token, 'TTR');
    const status = (await t.call('GET', '/admin/connect/status')).body;
    assert.ok(status.meta.connected && status.youtube.connected && status.tiktok.connected);
    assert.match(await (await fetch(t.base + '/public/connect/meta/callback?error=access_denied&error_description=Permissions+error')).text(), /Not connected/);
  } finally { await t.close(); }
});

test('the owner gets the connect links in Telegram once a day while an account is ready but not connected', async () => {
  const t = await boot();
  try {
    const C = t.api.ctx.mod.connect;
    t.setNow('2026-12-14T04:00:00.000Z');
    assert.deepEqual(await C.tick(), { held: 'night' });
    t.setNow('2026-12-14T15:00:00.000Z');
    assert.deepEqual(await C.tick(), { sent: true });
    assert.match(JSON.parse(t.sent.pop().opt.body).text, /👉 TikTok: https:\/\/hq\.test/);
    assert.deepEqual(await C.tick(), { sent: 'already today' });
  } finally { await t.close(); }
});
