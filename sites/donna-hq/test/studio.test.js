'use strict';
// Content studio end to end with a fake GPU worker and fake social platforms:
// character image -> scripts -> voice -> render chunks -> join -> owner approval with video -> post everywhere (AI-labelled).
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createApi } = require('../api');
const { MemoryStore } = require('../api/store');

const ADMIN = 'adm';
const CHUNK = fs.readFileSync(path.join(__dirname, 'fixtures', 'chunk.mp4'));
const WAV = fs.readFileSync(path.join(__dirname, 'fixtures', 'voice.wav'));
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), crypto.randomBytes(3000)]);

const QA = { fail: 0, seen: [] };
function world(mode = 's2v') {
  const calls = []; let pid = 0;
  const reply = (body, status = 200, bin) => ({ ok: status < 400, status, text: async () => (bin ? '' : JSON.stringify(body)), json: async () => body, arrayBuffer: async () => bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.length) });
  const fetchImpl = async (url, opt = {}) => {
    url = String(url); calls.push({ url, opt });
    if (url.includes('api.anthropic.com') && Array.isArray(JSON.parse(opt.body).messages[0].content)) {   // the visual check
      const bad = QA.fail > 0; if (bad) QA.fail--; QA.seen.push(JSON.parse(opt.body));
      return reply({ content: [{ type: 'text', text: JSON.stringify(bad ? { pass: false, problems: ['finger stuck to the phone'] } : { pass: true, problems: [] }) }], usage: {} });
    }
    if (url.includes('api.anthropic.com')) {
      const n = (JSON.parse(opt.body).messages[0].content.match(/Write (\d+) video/) || [0, 1])[1];
      return reply({ content: [{ type: 'text', text: JSON.stringify(Array.from({ length: +n }, (_, i) => ({ pillar: 'missed calls', hook: `Your phone rang at 9pm ${i}`, script: 'Your phone rang at nine. Nobody answered. That customer called your competitor instead, and they booked. I answer every call, day or night, so you never lose that job again. Follow for more.', caption: 'Missed calls are missed money.', hashtags: ['smallbusiness', '#ai'], scene: 'office desk' }))) }], usage: { input_tokens: 500, output_tokens: 300 } });
    }
    if (url.startsWith('https://worker.test')) {
      if (url.endsWith('/fz/health')) return reply({ ok: true });
      if (url.endsWith('/object_info/UNETLoader')) return reply({ UNETLoader: { input: { required: { unet_name: [[mode === 's2v' ? 'wan2.2_s2v_14B_fp8_scaled.safetensors' : 'wan2.2_ti2v_5B_fp16.safetensors']] } } } });
      if (url.endsWith('/upload/image')) return reply({ name: 'up_' + calls.length });
      if (url.endsWith('/fz/tts')) return reply(null, 200, WAV);
      if (url.endsWith('/prompt')) { const g = JSON.parse(opt.body).prompt; if (g['11']) { assert.equal(g['11'].inputs.width, 480); assert.ok(g['11'].inputs.length <= 77); } else { assert.deepEqual(g['55'].inputs.start_image, ['70', 0]); assert.equal(g['70'].class_type, 'LoadImage'); } return reply({ prompt_id: 'p' + (++pid) }); }
      if (url.includes('/history/')) { const id = url.split('/history/')[1]; return reply({ [id]: { status: { status_str: 'success' }, outputs: { 15: { videos: [{ filename: id + '.mp4', subfolder: 'video', type: 'output' }] } } } }); }
      if (url.includes('/view?')) return reply(null, 200, CHUNK);
    }
    if (url === 'https://ark.ap-southeast.bytepluses.com/api/v3/images/generations') { const b = JSON.parse(opt.body); assert.ok(b.image.length >= 1 && b.image[0].startsWith('data:image/')); assert.equal(b.size, '1600x2848'); assert.match(b.prompt, /New scene: /); return reply({ data: [{ b64_json: PNG.toString('base64') }] }); }
    if (url.includes('graph.facebook.com/v21.0/ig1/comments')) return reply({ data: [{ id: 'cm1', text: 'DONNA please!', username: 'joes_hvac', from: { id: 'u1' } }, { id: 'cm2', text: 'love this', username: 'sara', from: { id: 'u2' } }, { id: 'cm3', text: 'thanks all', username: 'donna.ai', from: { id: 'IGME' } }, { id: 'cm4', text: 'DONNA again', username: 'joes_hvac', from: { id: 'u1' } }] });
    if (url.includes('/conversations?platform=instagram')) return reply({ data: [{ messages: { data: [{ id: 'dm1', message: 'sure, joeshvac.example', from: { id: 'u1', username: 'joes_hvac' }, created_time: '2026-12-08T14:30:00+0000' }] } }, { messages: { data: [{ id: 'dm2', message: 'how much is it?', from: { id: 'u2', username: 'sara' }, created_time: '2026-12-08T14:40:00+0000' }] } }] });
    if (url.includes('graph.facebook.com') && (url.endsWith('/messages') || url.endsWith('/replies'))) return reply({ id: 'ok' });
    if (url.includes('graph.facebook.com') && url.includes('fields=like_count')) return reply({ like_count: 40, comments_count: 6 });
    if (url.includes('graph.facebook.com') && url.includes('/insights?metric=views')) return reply({ data: [{ name: 'views', values: [{ value: url.includes('ig_hero') ? 3000 : 900 }] }, { name: 'saved', values: [{ value: 3 }] }, { name: 'shares', values: [{ value: 2 }] }] });
    if (url === 'https://api.higgsfield.ai/v1/speak/higgsfield') { assert.equal(opt.headers['hf-api-key'], 'kid'); const p = JSON.parse(opt.body).params; assert.equal(p.input_image.type, 'image_url'); assert.match(p.input_audio.audio_url, /\/api\/public\/media\//); assert.ok([5, 10, 15].includes(p.duration)); return reply({ id: 'js' + calls.length, jobs: [{ status: 'queued' }] }); }
    if (url.startsWith('https://api.higgsfield.ai/v1/job-sets/')) return reply({ jobs: [{ status: 'completed', results: { raw: { url: 'https://hf.cdn/v.mp4' } } }] });
    if (url === 'https://hf.cdn/v.mp4') return reply(null, 200, CHUNK);
    if (url.startsWith('https://queue.fal.run/') && opt.method === 'POST') { const id = 'r' + calls.length; const b = JSON.parse(opt.body); if (!url.includes('sync-lipsync')) assert.match(b.image_url, /\/api\/public\/media\//); return reply({ request_id: id, status_url: `https://queue.fal.run/x/requests/${id}/status`, response_url: `https://queue.fal.run/x/requests/${id}` }); }
    if (url.startsWith('https://queue.fal.run/') && url.endsWith('/status')) return reply({ status: 'COMPLETED' });
    if (url.startsWith('https://queue.fal.run/')) return reply({ video: { url: 'https://fal.media/v.mp4' } });
    if (url === 'https://fal.media/v.mp4') return reply(null, 200, CHUNK);
    if (url === 'https://api.heygen.com/v3/videos') { const b = JSON.parse(opt.body); assert.equal(b.type, 'image'); assert.equal(b.aspect_ratio, '9:16'); assert.match(b.audio_url, /\/api\/public\/media\//); assert.ok(b.image.data.length > 100); return reply({ data: { video_id: 'hg' + calls.length } }); }
    if (url.startsWith('https://api.heygen.com/v3/videos/')) return reply({ data: { status: 'completed', video_url: 'https://cdn.heygen.test/v.mp4' } });
    if (url === 'https://cdn.heygen.test/v.mp4') return reply(null, 200, CHUNK);
    if (url.includes('graph.facebook.com') && url.includes('/videos')) return reply({ id: 'fbvid1' });
    if (url.includes('graph.facebook.com') && url.endsWith('/media')) return reply({ id: 'igc1' });
    if (url.includes('graph.facebook.com') && url.includes('status_code')) return reply({ status_code: 'FINISHED' });
    if (url.includes('graph.facebook.com') && url.includes('media_publish')) return reply({ id: 'ig1' });
    if (url.includes('oauth2.googleapis.com')) return reply({ access_token: 'ya29' });
    if (url.includes('googleapis.com/upload/youtube')) return reply({ id: 'yt1' });
    if (url.includes('open.tiktokapis.com')) return reply({ data: { publish_id: 'tt1' } });
    if (url.includes('api.elevenlabs.io/v1/text-to-voice/design')) return reply({ previews: [1, 2, 3].map(i => ({ generated_voice_id: 'gv' + i, audio_base_64: WAV.toString('base64') })) });
    if (url.includes('api.elevenlabs.io/v1/text-to-voice')) return reply({ voice_id: 'voice_donna' });
    if (url.includes('api.elevenlabs.io/v1/text-to-speech')) return reply({ audio_base64: WAV.toString('base64'), alignment: { character_end_times_seconds: [0.5, 3.9] } });
    return reply({ error: 'unexpected ' + url }, 500);
  };
  return { calls, fetchImpl };
}

async function boot(env = {}, mode = 's2v') {
  let now = '2026-12-08T15:00:00.000Z';
  const w = world(mode);
  const api = createApi({ store: new MemoryStore(), fetchImpl: w.fetchImpl, clock: () => now,
    env: { NODE_ENV: 'test', DONNA_ADMIN_TOKEN: ADMIN, DONNA_APP_KEY: crypto.randomBytes(32).toString('base64'), ANTHROPIC_API_KEY: 'sk', PUBLIC_URL: 'https://hq.test',
      COMFYUI_SELFHOST_URL: 'https://worker.test', COMFYUI_SELFHOST_TOKEN: 'wt', ...env } });
  await api.ctx.ensureDonna();
  const server = http.createServer((req, res) => { let raw = ''; req.on('data', d => (raw += d)); req.on('end', () => api.handle(req, res, raw)); });
  await new Promise(r => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (m, p, b, auth = true) => { const r = await fetch(base + p, { method: m, headers: { ...(b ? { 'content-type': 'application/json' } : {}), ...(auth ? { authorization: 'Bearer ' + ADMIN } : {}) }, body: b ? JSON.stringify(b) : undefined }); const buf = Buffer.from(await r.arrayBuffer()); let j; try { j = JSON.parse(buf.toString()); } catch { j = buf; } return { status: r.status, body: j, type: r.headers.get('content-type') }; };
  return { api, w, call, base, setNow: v => (now = v), close: () => new Promise(r => server.close(r)) };
}

test('chunking keeps each piece short enough for one render', () => {
  const mod = require('../api/modules/studio');
  const fake = { get() {}, post() {}, patch() {}, put() {}, del() {} };
  const s = mod(fake, { store: new MemoryStore(), L: require('../api/lib'), integrations: { fetch: () => {} } });
  const parts = s.chunks('One two three. This is a much longer sentence, with a comma in it, that goes on and on for quite a while longer than twelve words.');
  assert.ok(parts.length >= 3);
  for (const p of parts) assert.ok(p.split(' ').length <= 12, p);
});

test('full content flow: image -> script -> render -> join -> approve -> posted everywhere with AI labels', async () => {
  const t = await boot({ META_APP_SECRET: 'x' });
  try {
    assert.match((await t.call('POST', '/admin/office/run/creator')).body.skipped, /character image/);
    const up = await t.call('POST', '/admin/studio/persona/image', { data_base64: PNG.toString('base64'), mime: 'image/png' });
    assert.ok(up.body.image_media_id);
    const img = await t.call('GET', '/admin/media/' + up.body.image_media_id);
    assert.equal(img.type, 'image/png'); assert.equal(img.body.length, PNG.length);
    await t.call('PATCH', '/admin/studio/settings', { content: { renderer: 'gpu', manual: [], mix: [{ engine: 'hero_veo', per_day: 2 }] } });
    const made = (await t.call('POST', '/admin/office/run/creator')).body;
    assert.equal(made.planned[0].written, 2);
    assert.match((await t.call('POST', '/admin/office/run/creator')).body.skipped, /already written/);
    const writerPrompt = JSON.parse(t.w.calls.find(c => c.url.includes('anthropic')).opt.body);
    assert.match(writerPrompt.system, /Never claim or imply you are a human/);
    await t.call('POST', '/admin/office/run/renderer');                       // voice + submit
    let posts = (await t.call('GET', '/admin/studio/posts')).body;
    assert.ok(posts.every(p => p.status === 'rendering' && p.jobs.length >= 3));
    await t.call('POST', '/admin/office/run/renderer');                       // poll + join + queue for approval
    posts = (await t.call('GET', '/admin/studio/posts')).body;
    assert.ok(posts.every(p => p.status === 'waiting_approval' && p.media_id));
    const vid = await t.call('GET', '/admin/media/' + posts[0].media_id);
    assert.equal(vid.type, 'video/mp4'); assert.ok(vid.body.length > CHUNK.length, 'chunks were joined');
    // iPhone playback: a Range request gets 206 with exactly those bytes
    const base = t.base;
    const rr = await fetch(base + '/admin/media/' + posts[0].media_id, { headers: { authorization: 'Bearer ' + ADMIN, range: 'bytes=0-1' } });
    assert.equal(rr.status, 206); assert.equal(rr.headers.get('accept-ranges'), 'bytes');
    assert.equal(rr.headers.get('content-range'), `bytes 0-1/${vid.body.length}`);
    assert.deepEqual(Buffer.from(await rr.arrayBuffer()), vid.body.subarray(0, 2));
    const tail = await fetch(base + '/admin/media/' + posts[0].media_id, { headers: { authorization: 'Bearer ' + ADMIN, range: 'bytes=-3' } });
    assert.deepEqual(Buffer.from(await tail.arrayBuffer()), vid.body.subarray(vid.body.length - 3));
    const bad = await fetch(base + '/admin/media/' + posts[0].media_id, { headers: { authorization: 'Bearer ' + ADMIN, range: `bytes=${vid.body.length + 5}-` } });
    assert.equal(bad.status, 416);
    const [a] = (await t.call('GET', '/admin/office/approvals?status=pending')).body;
    assert.equal(a.kind, 'content_post'); assert.match(a.body, /#smallbusiness #ai/);
    // nothing connected -> waits, nothing posted
    const d0 = (await t.call('POST', `/admin/office/approvals/${a.id}/decide`, { approve: true })).body;
    assert.equal(d0.status, 'approved_waiting'); assert.match(d0.error, /No social accounts/);
    await t.call('PUT', '/b/donna/integrations/meta', { config: { page_id: '111', ig_user_id: '222' }, secrets: { page_token: 'pt' } });
    await t.call('PUT', '/b/donna/integrations/youtube', { config: { client_id: 'cid' }, secrets: { client_secret: 'cs', refresh_token: 'rt' } });
    await t.call('PUT', '/b/donna/integrations/tiktok', { secrets: { access_token: 'tk' } });
    const d1 = (await t.call('POST', `/admin/office/approvals/${a.id}/decide`, { approve: true, body: 'Edited caption #ai' })).body;
    assert.equal(d1.status, 'sent');
    const post = (await t.call('GET', '/admin/studio/posts')).body.find(p => p.id === a.meta.post_id);
    assert.deepEqual(post.published, { instagram: 'ig1', facebook: 'fbvid1', youtube: 'yt1', tiktok: 'tt1' });
    const tt = JSON.parse(t.w.calls.find(c => c.url.includes('tiktokapis')).opt.body);
    assert.equal(tt.post_info.is_aigc, true); assert.equal(tt.post_info.title, 'Edited caption #ai');
    const yt = t.w.calls.find(c => c.url.includes('upload/youtube')).opt.body.toString();
    assert.match(yt, /"containsSyntheticMedia":true/);
    // the signed link Meta/TikTok pull from works, and only while valid
    const videoUrl = new URLSearchParams(t.w.calls.find(c => c.url.includes('/videos')).opt.body).get('file_url');
    const rel = videoUrl.replace('https://hq.test/api', '');
    assert.equal((await t.call('GET', rel, undefined, false)).type, 'video/mp4');
    assert.equal((await t.call('GET', rel.replace(/s=[0-9a-f]+/, 's=' + '0'.repeat(32)), undefined, false)).status, 403);
    t.setNow('2026-12-09T15:00:00.000Z');
    assert.equal((await t.call('GET', rel, undefined, false)).status, 403, 'expired');
  } finally { await t.close(); }
});

test('voice options from ElevenLabs, owner picks one, renders use it', async () => {
  const t = await boot({ ELEVENLABS_API_KEY: 'xi' });
  try {
    const opts = (await t.call('POST', '/admin/studio/voices/design', {})).body;
    assert.equal(opts.length, 3);
    const s = (await t.call('POST', '/admin/studio/voices/choose', { option_id: opts[1].id })).body;
    assert.deepEqual(s.persona.voice, { provider: 'elevenlabs', voice_id: 'voice_donna' });
    await t.call('POST', '/admin/studio/persona/image', { data_base64: PNG.toString('base64'), mime: 'image/png' });
    await t.call('POST', '/admin/studio/posts', { idea: 'after-hours calls' });
    await t.call('POST', '/admin/office/run/renderer');
    assert.ok(t.w.calls.some(c => c.url.includes('text-to-speech/voice_donna/with-timestamps')));
    const tts = t.w.calls.filter(c => c.url.includes('text-to-speech/voice_donna/with-timestamps')).map(c => JSON.parse(c.opt.body));
    assert.equal(tts[0].model_id, 'eleven_v4', 'the most natural model first');
    assert.equal(tts[0].voice_settings.stability, 0.5);
    assert.ok(!t.w.calls.some(c => c.url.endsWith('/fz/tts')), 'paid voice used, not the free one');
    const st = (await t.call('GET', '/admin/studio')).body;
    assert.equal(st.worker.up, true); assert.equal(st.voice_ready, true);
  } finally { await t.close(); }
});

test('free 16 GB worker: voiceover-style video (5B clips of Donna + her full voice track)', async () => {
  const t = await boot({}, 'i2v');
  try {
    await t.call('POST', '/admin/studio/persona/image', { data_base64: PNG.toString('base64'), mime: 'image/png' });
    await t.call('POST', '/admin/studio/posts', { idea: 'missed calls' });
    await t.call('POST', '/admin/office/run/renderer');
    let [p] = (await t.call('GET', '/admin/studio/posts')).body;
    assert.equal(p.mode, 'i2v'); assert.ok(p.voice_media_id); assert.equal(p.jobs.length, 1, '2 s of voice -> one 5 s clip');
    await t.call('POST', '/admin/office/run/renderer');
    [p] = (await t.call('GET', '/admin/studio/posts')).body;
    assert.equal(p.status, 'waiting_approval');
    const vid = await t.call('GET', '/admin/media/' + p.media_id);
    assert.equal(vid.type, 'video/mp4');
    assert.equal((await t.call('GET', '/admin/studio')).body.worker.mode, 'i2v');
  } finally { await t.close(); }
});

test('premium (HeyGen): realistic lip-synced video from her photo + ElevenLabs voice, daily cap respected', async () => {
  const t = await boot({ HEYGEN_API_KEY: 'hg', ELEVENLABS_API_KEY: 'xi', COMFYUI_SELFHOST_URL: '' });
  try {
    await t.call('PATCH', '/admin/studio/settings', { content: { engine: 'heygen' } });
    await t.call('POST', '/admin/studio/persona/image', { data_base64: PNG.toString('base64'), mime: 'image/png' });
    const opts = (await t.call('POST', '/admin/studio/voices/design', {})).body;
    await t.call('POST', '/admin/studio/voices/choose', { option_id: opts[0].id });
    await t.call('PATCH', '/admin/studio/settings', { content: { premium_daily_cents: 10 } });
    await t.call('POST', '/admin/studio/posts', { count: 2 });
    const r1 = (await t.call('POST', '/admin/office/run/renderer')).body;
    assert.equal(r1.started, 1); assert.match(r1.stopped, /budget/);
    let posts = (await t.call('GET', '/admin/studio/posts')).body;
    assert.equal(posts.filter(p => p.status === 'rendering' && p.engine === 'heygen').length, 1);
    await t.call('POST', '/admin/office/run/renderer');
    posts = (await t.call('GET', '/admin/studio/posts')).body;
    const done = posts.find(p => p.engine === 'heygen' && p.media_id);
    assert.equal(done.status, 'waiting_approval'); assert.ok(done.media_id);
    const st = (await t.call('GET', '/admin/studio')).body;
    assert.equal(st.premium.connected, true); assert.ok(st.premium.spent_today_cents >= 10);
    assert.ok(!t.w.calls.some(c => c.url.startsWith('https://worker.test')), 'no GPU worker used');
  } finally { await t.close(); }
});

test('fal engines: side-by-side test, then OmniHuman with her own voice and Veo with dialogue in the prompt', async () => {
  const t = await boot({ FAL_KEY: 'fk', ELEVENLABS_API_KEY: 'xi', COMFYUI_SELFHOST_URL: '' });
  try {
    await t.call('POST', '/admin/studio/persona/image', { data_base64: PNG.toString('base64'), mime: 'image/png' });
    const opts = (await t.call('POST', '/admin/studio/voices/design', {})).body;
    await t.call('POST', '/admin/studio/voices/choose', { option_id: opts[0].id });
    await t.call('PATCH', '/admin/studio/settings', { content: { premium_daily_cents: 0 } });
    const b = (await t.call('POST', '/admin/studio/bakeoff', {})).body;
    assert.deepEqual(b.queued.map(x => x.engine).sort(), ['hero_veo', 'omnihuman'], 'own-voice engines are left out by default');
    await t.call('POST', '/admin/studio/bakeoff', { engines: ['veo'] });
    await t.call('POST', '/admin/office/run/renderer');
    await t.call('POST', '/admin/office/run/renderer');
    for (let i = 0; i < 4; i++) await t.call('POST', '/admin/office/run/renderer');   // hero: shot, then lip-sync, then join
    const posts = (await t.call('GET', '/admin/studio/posts')).body.filter(p => p.bakeoff);
    assert.ok(posts.every(p => p.status === 'test_ready' && p.media_id), JSON.stringify(posts.map(p => [p.engine, p.status, p.error])));
    assert.equal((await t.call('GET', '/admin/office/approvals?status=pending')).body.length, 0, 'tests never go to posting');
    const subs = t.w.calls.filter(c => c.url.startsWith('https://queue.fal.run/') && c.opt.method === 'POST');
    const omni = subs.find(c => c.url.includes('omnihuman')); const veo = subs.find(c => c.url.endsWith('veo3.1/image-to-video'));
    assert.match(JSON.parse(omni.opt.body).audio_url, /\/api\/public\/media\//);
    assert.match(JSON.parse(veo.opt.body).prompt, /says, in a confident warm voice: "/);
    assert.equal(JSON.parse(veo.opt.body).aspect_ratio, '9:16');
    const heroShot = subs.find(c => c.url.endsWith('veo3.1/fast/image-to-video'));
    assert.equal(JSON.parse(heroShot.opt.body).generate_audio, false, 'hero shot is silent');
    const sync = subs.find(c => c.url.includes('sync-lipsync'));
    assert.ok(sync, 'hero shot gets lip-synced');
    assert.match(JSON.parse(sync.opt.body).audio_url, /\/api\/public\/media\//); assert.equal(JSON.parse(sync.opt.body).video_url, 'https://fal.media/v.mp4');
    assert.equal(subs.every(c => c.opt.headers.authorization === 'Key fk'), true);
    // pick the engine and make a real post
    await t.call('PATCH', '/admin/studio/settings', { content: { engine: 'veo_fast' } });
    const w1 = (await t.call('POST', '/admin/studio/posts', { idea: 'x' })).body;
    assert.equal(w1.written, 1, JSON.stringify(w1));
    await t.call('POST', '/admin/office/run/renderer'); await t.call('POST', '/admin/office/run/renderer');
    const real = (await t.call('GET', '/admin/studio/posts')).body.find(p => !p.bakeoff);
    assert.equal(real.engine, 'veo_fast', JSON.stringify([real.status, real.error, real.mode]));
    const [a] = (await t.call('GET', '/admin/office/approvals?status=pending')).body;
    assert.equal(a && a.kind, 'content_post', JSON.stringify([real.status, real.error]));
  } finally { await t.close(); }
});

test('Higgsfield Speak: her photo + her voice as WAV -> talking video, joins the side-by-side test', async () => {
  const t = await boot({ HF_CREDENTIALS: 'kid:ksecret', ELEVENLABS_API_KEY: 'xi', COMFYUI_SELFHOST_URL: '' });
  try {
    await t.call('POST', '/admin/studio/persona/image', { data_base64: PNG.toString('base64'), mime: 'image/png' });
    const opts = (await t.call('POST', '/admin/studio/voices/design', {})).body;
    await t.call('POST', '/admin/studio/voices/choose', { option_id: opts[0].id });
    const b = (await t.call('POST', '/admin/studio/bakeoff', {})).body;
    assert.deepEqual(b.queued.map(x => x.engine), ['hf_speak'], 'only engines whose service is connected');
    await t.call('POST', '/admin/office/run/renderer'); await t.call('POST', '/admin/office/run/renderer');
    const [p] = (await t.call('GET', '/admin/studio/posts')).body;
    assert.equal(p.status, 'test_ready', JSON.stringify([p.status, p.error])); assert.ok(p.media_id);
    const voice = (await t.api.ctx.store.find('donna', 'media', {})).find(m => m.mime === 'audio/wav');
    assert.ok(voice, 'voice sent as WAV');
    assert.equal((await t.call('GET', '/admin/studio')).body.higgsfield.connected, true);
  } finally { await t.close(); }
});

test('warm-up mix + new scene per video (Seedream from her base photos) + $250/month budget + learning loop', async () => {
  const t = await boot({ HEYGEN_API_KEY: 'hg', FAL_KEY: 'fk', ARK_API_KEY: 'ark', ELEVENLABS_API_KEY: 'xi', COMFYUI_SELFHOST_URL: '' });
  try {
    for (let i = 0; i < 3; i++) await t.call('POST', '/admin/studio/persona/image', { data_base64: Buffer.concat([PNG, Buffer.from([i])]).toString('base64'), mime: 'image/png' });
    let st = (await t.call('GET', '/admin/studio')).body;
    assert.equal(st.persona.base_media_ids.length, 3);
    assert.deepEqual(st.content.mix, [{ engine: 'heygen', per_day: 2 }, { engine: 'hero_veo', every_days: 2 }]);
    assert.equal(st.budget.monthly_cents, 25000);
    const opts = (await t.call('POST', '/admin/studio/voices/design', {})).body;
    await t.call('POST', '/admin/studio/voices/choose', { option_id: opts[0].id });
    const plan = (await t.call('POST', '/admin/office/run/creator')).body;
    assert.deepEqual(plan.planned.map(p => [p.engine, p.written]), [['heygen', 2], ['hero_veo', 1]]);
    st = (await t.call('GET', '/admin/studio')).body;
    assert.equal(st.content.warmup_until, '2027-01-07', '30-day warm-up starts with the first plan');
    const prompt = JSON.parse(t.w.calls.filter(c => c.url.includes('anthropic')).pop().opt.body).messages[0].content;
    assert.match(prompt, /NEW scene/); assert.match(prompt, /hook style/);
    // next day: 2 more cheap, no hero (every second day)
    t.setNow('2026-12-09T15:00:00.000Z');
    assert.deepEqual((await t.call('POST', '/admin/office/run/creator')).body.planned.map(p => [p.engine, p.written]), [['heygen', 2]]);
    t.setNow('2026-12-08T15:00:00.000Z');
    for (let i = 0; i < 4; i++) await t.call('POST', '/admin/office/run/renderer');
    const posts = (await t.call('GET', '/admin/studio/posts')).body.filter(p => !p.bakeoff && p.day === '2026-12-08');
    assert.ok(posts.every(p => p.scene_media_id), 'every video got its own new scene image');
    assert.equal(new Set(posts.map(p => p.scene_media_id)).size, posts.length);
    const hg = JSON.parse(t.w.calls.find(c => c.url === 'https://api.heygen.com/v3/videos').opt.body);
    assert.ok(hg.image.data.length > 100, 'HeyGen animates the scene image');
    st = (await t.call('GET', '/admin/studio')).body;
    assert.ok(st.budget.spent_month_cents > 0);
    // budget: tiny cap stops new renders
    await t.call('PATCH', '/admin/studio/settings', { content: { monthly_cents: 1 } });
    await t.call('POST', '/admin/studio/posts', { idea: 'x' });
    const r = (await t.call('POST', '/admin/office/run/renderer')).body;
    assert.match(r.stopped, /monthly content budget/);
    // learning: published posts get measured and lessons go to the brain
    const store = t.api.ctx.store;
    const pub = (await store.find('donna', 'posts', {}, { limit: 100 })).filter(p => p.media_id).slice(0, 4);
    assert.equal(pub.length, 4);
    for (const [i, p] of pub.entries()) await store.update('donna', 'posts', p.id, { status: 'published', published_at: '2026-12-08T16:00:00.000Z', published: { instagram: i === 0 ? 'ig_hero' : 'ig_' + i } });
    await t.call('PATCH', '/b/donna', {});
    await t.call('PUT', '/b/donna/integrations/meta', { config: { page_id: '1', ig_user_id: '2' }, secrets: { page_token: 'pt' } });
    t.setNow('2026-12-09T17:00:00.000Z');
    const a = (await t.call('POST', '/admin/office/run/analyst')).body;
    assert.equal(a.synced, 4); assert.equal(a.measured, 4);
    const ins = (await t.call('GET', '/admin/studio/insights')).body.latest;
    assert.ok(ins.groups.engine.length >= 1);
    assert.equal(ins.groups.engine[0].avg_views >= ins.groups.engine[ins.groups.engine.length - 1].avg_views, true);
  } finally { await t.close(); }
});

test('visual check: a glitchy video is re-rendered once with the glitch to avoid; still glitchy goes to the owner flagged; rejection reasons become pinned rules every writer reads', async () => {
  const t = await boot({ HEYGEN_API_KEY: 'hg', ELEVENLABS_API_KEY: 'xi', COMFYUI_SELFHOST_URL: '' });
  try {
    await t.call('PATCH', '/admin/studio/settings', { content: { engine: 'heygen' } });
    await t.call('POST', '/admin/studio/persona/image', { data_base64: PNG.toString('base64'), mime: 'image/png' });
    const opts = (await t.call('POST', '/admin/studio/voices/design', {})).body;
    await t.call('POST', '/admin/studio/voices/choose', { option_id: opts[0].id });
    await t.call('POST', '/admin/studio/posts', { count: 1 });
    QA.fail = 2; QA.seen.length = 0;
    for (let i = 0; i < 4; i++) await t.call('POST', '/admin/office/run/renderer');
    const [p] = (await t.call('GET', '/admin/studio/posts')).body;
    assert.ok(QA.seen.length >= 2, 'frames were checked');
    assert.equal(QA.seen[0].messages[0].content[0].type, 'image');
    assert.equal(p.qa_retries, 1); assert.match(p.scene, /Avoid these glitches seen last time: finger stuck to the phone/);
    assert.equal(p.status, 'waiting_approval'); assert.equal(p.qa, 'flagged');
    const [a] = (await t.call('GET', '/admin/office/approvals?status=pending')).body;
    assert.deepEqual(a.meta.qa_problems, ['finger stuck to the phone']);
    assert.doesNotMatch(a.body, /finger/, 'the public caption stays clean');
    await t.call('POST', `/admin/office/approvals/${a.id}/decide`, { approve: false, feedback: 'her hair looks messed up' });
    const rules = await t.api.ctx.store.find('donna', 'brain', { kind: 'rule', pinned: true });
    assert.ok(rules.some(r => /hair looks messed up.*Never repeat/.test(r.text)));
    await t.call('POST', '/admin/studio/posts', { count: 1 });
    const writer = t.w.calls.filter(c => c.url.includes('anthropic') && !Array.isArray(JSON.parse(c.opt.body).messages[0].content)).pop();
    assert.match(JSON.parse(writer.opt.body).system, /REJECTED these before[\s\S]*her hair looks messed up/);
  } finally { QA.fail = 0; await t.close(); }
});

test('Instagram bot: every commenter gets one DM (keyword ones a public reply too), never her own or twice; a website sent back becomes a lead with a Leak Report; approved videos and the comment call steer the writer', async () => {
  const t = await boot({ META_PAGE_TOKEN: 'pt', META_PAGE_ID: 'PAGE', META_IG_USER_ID: 'IGME', COMFYUI_SELFHOST_URL: '' });
  try {
    const st = t.api.ctx.store;
    const p = await st.insert('donna', 'posts', { hook: 'Who answers at 7pm?', script: 'Who answers your phone at 7 p.m.? Comment DONNA.', status: 'published', published: { instagram: 'ig1' }, published_at: '2026-12-08T12:00:00.000Z' });
    const r = await t.api.ctx.mod.studio.engage();
    assert.deepEqual(r, { dms: 2, replies: 1 });
    const dms = t.w.calls.filter(c => c.url.endsWith('/PAGE/messages')).map(c => JSON.parse(c.opt.body));
    assert.deepEqual(dms.map(d => d.recipient.comment_id), ['cm1', 'cm2']);
    assert.match(dms[0].message.text, /@joes_hvac.*free missed-call leak check/);
    assert.equal(t.w.calls.filter(c => c.url.endsWith('/replies')).length, 1, 'public reply only on the keyword comment');
    assert.deepEqual(await t.api.ctx.mod.studio.engage(), { dms: 0, replies: 0 }, 'nobody twice');
    t.api.ctx.buildLeak = async c => ({ ok: true, url: 'https://hq.test/leak?c=' + c.id });
    const d = await t.api.ctx.mod.studio.dmReplies();
    assert.deepEqual(d, { leads: 1 });
    const [lead] = await st.find('donna', 'contacts', { website_host: 'joeshvac.example' });
    assert.equal(lead.source, 'instagram'); assert.ok(lead.tags.includes('inbound'));
    const sent = t.w.calls.filter(c => c.url.endsWith('/PAGE/messages')).map(c => JSON.parse(c.opt.body)).filter(b => b.recipient.id === 'u1');
    assert.ok(sent.some(b => /Leak Report: https:\/\/hq\.test\/leak/.test(b.message.text)));
    const inbox = await st.find('donna', 'office_inbox', {});
    assert.ok(inbox.some(x => /Instagram lead: @joes_hvac/.test(x.title)) && inbox.some(x => /Instagram DM from @sara/.test(x.title)));
    assert.deepEqual(await t.api.ctx.mod.studio.dmReplies(), { leads: 0 }, 'each message answered once');
    const good = await st.insert('donna', 'approvals', { kind: 'content_post', status: 'approved_waiting', meta: { post_id: p.id } });
    const p2 = await st.insert('donna', 'posts', { hook: 'Myth: AI runs it all', script: 'Myth...', status: 'waiting_approval' });
    await st.insert('donna', 'approvals', { kind: 'content_post', status: 'approved', rating: 6, meta: { post_id: p2.id } });
    await t.call('POST', `/admin/office/approvals/${good.id}/rate`, { rating: 9 });
    assert.equal((await t.call('POST', `/admin/office/approvals/${good.id}/rate`, { rating: 11 })).status, 400);
    await t.call('POST', '/admin/studio/posts', { count: 1 });
    const writer = JSON.parse(t.w.calls.filter(c => c.url.includes('anthropic')).pop().opt.body).system;
    assert.match(writer, /rated these 8\/10 or more[\s\S]*\(9\/10\) "Who answers at 7pm/);
    assert.match(writer, /below 8\/10: acceptable, not good enough. Beat them[\s\S]*Myth: AI runs it all/);
    assert.match(writer, /comment "DONNA"/);
  } finally { await t.close(); }
});

test('glitch memory: kinds of glitches seen (and the owner\'s visual reasons) become standing must-haves in every future prompt; an engine that keeps glitching is skipped', async () => {
  const t = await boot({ HEYGEN_API_KEY: 'hg', ELEVENLABS_API_KEY: 'xi', FAL_KEY: 'fk', COMFYUI_SELFHOST_URL: '' });
  try {
    const S = t.api.ctx.mod.studio, st = t.api.ctx.store;
    assert.equal((await S.refreshGuard()).guard, '', 'nothing learned yet');
    await S.logGlitch({ id: 'p1', engine: 'heygen' }, ['finger stuck to the phone'], 'check');
    assert.equal((await S.refreshGuard()).guard, '', 'one sighting is not a pattern');
    await S.logGlitch({ id: 'p2', engine: 'heygen' }, ['extra fingers on her right hand'], 'check');
    await st.insert('donna', 'decisions', { kind: 'content_post', approved: false, feedback: 'her hair looks messed up' });
    const g = (await S.refreshGuard()).guard;
    assert.match(g, /hands resting out of frame/); assert.match(g, /hair neat/, 'one owner rejection is enough');
    assert.doesNotMatch(g, /no phone, camera or device/, 'the phone glitch was seen once only');
    assert.doesNotMatch(g, /glasses/);
    for (let i = 0; i < 6; i++) await st.insert('donna', 'posts', { engine: 'heygen', qa: 'flagged', status: 'waiting_approval' });
    await S.refreshGuard();
    const st0 = await S.settings();
    const post = { planned_engine: 'heygen', tries: 0 };
    const e = S.pickEngine(st0, post, { fal: true, heygen: true, higgsfield: false });
    assert.notEqual(e.name, 'heygen'); assert.equal(post.glitch_switch.from, 'heygen');
    const glitches = (await t.call('GET', '/admin/studio/glitches')).body;
    assert.ok(glitches.engines.heygen.rate >= 0.6 && glitches.log.length === 2);
  } finally { await t.close(); }
});

test('best video maker: ranked by the owner\'s approvals, then glitches, engagement, cost; no verdict until 6 decisions; shows in the daily report', async () => {
  const t = await boot({ COMFYUI_SELFHOST_URL: '' });
  try {
    const st = t.api.ctx.store, S = t.api.ctx.mod.studio;
    const mk = async (engine, decision, extra = {}) => { const p = await st.insert('donna', 'posts', { engine, media_id: 'm', status: 'waiting_approval', est_cost_cents: engine === 'heygen' ? 60 : 240, ...extra }); if (decision) await st.insert('donna', 'approvals', { kind: 'content_post', status: decision, meta: { post_id: p.id } }); return p; };
    await mk('heygen', 'approved_waiting', { qa: 'clean' }); await mk('omnihuman', 'rejected', { qa: 'flagged' });
    let b = await S.engineBoard();
    assert.match(b.verdict, /Not enough of your decisions yet to call it \(2 of 6\)/);
    await mk('heygen', 'approved', { qa: 'clean' }); await mk('heygen', 'rejected', { qa: 'clean' }); await mk('omnihuman', 'approved', { qa: 'flagged' }); await mk('omnihuman', 'rejected');
    b = await S.engineBoard();
    assert.equal(b.engines[0].engine, 'heygen'); assert.equal(b.engines[0].approval_rate, 0.67); assert.equal(b.engines[0].glitch_rate, 0);
    assert.equal(b.engines[1].glitch_rate, 1); assert.equal(b.engines[0].cost_per_video_cents, 60);
    assert.match(b.verdict, /^Stick with HeyGen/);
    const rep = (await t.call('GET', '/admin/office/report')).body.text;
    assert.match(rep, /Best video maker: Stick with HeyGen/);
    for (const a of await st.find('donna', 'approvals', {})) {   // his 1-10 rating outranks a bare approval
      const p = await st.get('donna', 'posts', a.meta.post_id); if (p && a.status !== 'rejected') await st.update('donna', 'approvals', a.id, { rating: p.engine === 'omnihuman' ? 9 : 6 });
    }
    const b2 = await S.engineBoard();
    assert.equal(b2.engines[0].engine, 'omnihuman'); assert.equal(b2.engines[0].rating, 9); assert.match(rep, /• OmniHuman[^\n]*approved 1\/3/);
  } finally { await t.close(); }
});

test('a video account out of money (fal "Exhausted balance") is skipped: the next engine (HeyGen) makes the video, the try is not used up, owner told once', async () => {
  const t = await boot({ HEYGEN_API_KEY: 'hg', FAL_KEY: 'fk', ELEVENLABS_API_KEY: 'xi', COMFYUI_SELFHOST_URL: '' });
  try {
    const st = t.api.ctx.store, S = t.api.ctx.mod.studio;
    const st0 = await S.settings();
    const p = await st.insert('donna', 'posts', { hook: 'h', planned_engine: 'hero_veo', status: 'queued_render', tries: 0 });
    assert.notEqual(S.pickEngine(st0, { ...p }, { fal: true, heygen: true, higgsfield: false }).name, 'heygen', 'fal first while it works');
    await S.failPost({ ...p, attempt_engine: 'hero_veo' }, 'HTTP 403: User is locked. Reason: Exhausted balance. Top up your balance at fal.ai/dashboard/billing.');
    const after = await st.get('donna', 'posts', p.id);
    assert.equal(after.status, 'queued_render'); assert.equal(after.tries || 0, 0, 'an empty account does not use up a try');
    assert.equal(S.pickEngine(st0, { ...after }, { fal: true, heygen: true, higgsfield: false }).name, 'heygen');
    await S.failPost({ ...after, attempt_engine: 'omnihuman' }, 'HTTP 403: User is locked. Reason: Exhausted balance.');
    const inbox = (await st.find('donna', 'office_inbox', {})).filter(x => /out of balance/.test(x.title));
    assert.equal(inbox.length, 1, 'owner told once');
  } finally { await t.close(); }
});
