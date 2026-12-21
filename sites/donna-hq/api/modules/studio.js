'use strict';
// Donna's content studio: she writes UGC-style videos of herself (the Donna character), voices them, renders them on
// the free GPU worker (Wan 2.2 S2V talking head, ComfyUI), and after the owner approves the finished video she posts
// it to Instagram Reels, Facebook, YouTube Shorts and TikTok. Posting is an office approval ("content_post"), so the
// same earned-trust rule decides when she may post on her own. No paid ads here (owner's call: content only for now).
//
// Every post is labelled as AI-generated where the platform's API allows it (TikTok is_aigc, YouTube containsSyntheticMedia).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

module.exports = (r, ctx) => {
  const { store, L } = ctx;
  const OFFICE = 'donna';
  const WF = path.join(__dirname, '..', '..', 'studio', 'wan22_s2v_14b.json');
  // Free 16 GB GPUs (Kaggle T4) can't run the 14B talking-head model: they use Wan 2.2 5B image-to-video clips of Donna
  // with her full voice track laid over them (voiceover style, no lip-sync).
  const WF_I2V = path.join(__dirname, '..', '..', 'studio', 'wan22_ti2v_5b_i2v.json');
  const S2V_FILE = 'wan2.2_s2v_14B_fp8_scaled.safetensors', I2V_FILE = 'wan2.2_ti2v_5B_fp16.safetensors';
  const I2V_FPS = 24, I2V_FRAMES = 121;   // about 5 s per clip
  const FPS = 16, MAX_FRAMES = 77, W = 480, H = 832;
  const NEG = 'low quality, blurry, distorted face, extra fingers, deformed hands, static, subtitles, watermark';
  const PLATFORMS = ['instagram', 'facebook', 'youtube', 'tiktok'];
  const DEF = {
    content: { renderer: 'auto', engine: 'hero_veo', monthly_cents: 25000, mix: [{ engine: 'heygen', per_day: 2 }, { engine: 'hero_veo', every_days: 2 }], warmup_until: null, premium_daily_cents: 0, posts_per_day: 2, platforms: PLATFORMS, pillars: ['missed calls cost you money', 'where local businesses quietly lose money', 'quick wins for local business owners', 'myths that cost businesses customers', 'day in the life of Donna'], tone: 'confident, warm, a little playful, plain English', seconds: 15,
      // Owner (Dec 13 2026): every video asks viewers to comment a keyword; Donna DMs everyone who comments (Instagram only allows a reply to a comment, so only people who interacted).
      engage: { on: true, keyword: 'DONNA', promise: 'your free missed-call leak check', daily_dms: 40, public_reply: 'Sent you a DM 📩' } },
    persona: { name: 'Donna', look: 'a woman with long burgundy hair, glasses, a black blazer with gold trim, in a modern office, natural light, looking at the camera, speaking', image_media_id: null, voice: { provider: 'kokoro', voice_id: 'af_heart' } },
  };
  const fetchImpl = (...a) => ctx.integrations.fetch(...a);

  // ---- settings ---------------------------------------------------------------------------------------------
  async function settings() {
    const [s] = await store.find(OFFICE, 'studio_settings', {});
    return { id: s && s.id, content: { ...DEF.content, ...((s && s.content) || {}) }, persona: { ...DEF.persona, ...((s && s.persona) || {}), voice: { ...DEF.persona.voice, ...(((s && s.persona) || {}).voice || {}) } } };
  }
  async function save(patch) { const [s] = await store.find(OFFICE, 'studio_settings', {}); return s ? store.update(OFFICE, 'studio_settings', s.id, patch) : store.insert(OFFICE, 'studio_settings', patch); }

  // ---- media (Supabase Storage when the database is set, else the container's temp folder) ----------------------
  const SB = () => (ctx.env.DONNA_SUPABASE_URL && ctx.env.DONNA_SUPABASE_KEY) ? { url: ctx.env.DONNA_SUPABASE_URL.replace(/\/+$/, ''), key: ctx.env.DONNA_SUPABASE_KEY } : null;
  const LOCAL = path.join(os.tmpdir(), 'donna-media');
  let bucketReady = false;
  async function putMedia(buf, mime, label = '') {
    const id = 'm_' + crypto.randomBytes(10).toString('hex') + extOf(mime);
    const sb = SB();
    if (sb) {
      const h = { authorization: 'Bearer ' + sb.key, apikey: sb.key };
      if (!bucketReady) { await fetchImpl(sb.url + '/storage/v1/bucket', { method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body: JSON.stringify({ id: 'donna-media', name: 'donna-media', public: false }) }).catch(() => {}); bucketReady = true; }
      const res = await fetchImpl(`${sb.url}/storage/v1/object/donna-media/${id}`, { method: 'POST', headers: { ...h, 'content-type': mime, 'x-upsert': 'true' }, body: buf });
      if (!res.ok) throw new L.HttpError(502, 'media upload failed ' + res.status);
    } else { fs.mkdirSync(LOCAL, { recursive: true }); fs.writeFileSync(path.join(LOCAL, id), buf); }
    await store.insert(OFFICE, 'media', { id, mime, size: buf.length, label: L.str(label, 120), backend: sb ? 'supabase' : 'local' });
    return id;
  }
  // A video plays as many small range requests: keep the last few files in memory instead of re-downloading 15 MB each time.
  const mediaCache = new Map();
  async function getMedia(id) {
    if (mediaCache.has(id)) { const v = mediaCache.get(id); mediaCache.delete(id); mediaCache.set(id, v); return v; }
    const m = await store.get(OFFICE, 'media', id); if (!m) return null;
    if (m.backend === 'supabase') {
      const sb = SB(); if (!sb) return null;
      const res = await fetchImpl(`${sb.url}/storage/v1/object/donna-media/${id}`, { headers: { authorization: 'Bearer ' + sb.key, apikey: sb.key } }); if (!res.ok) return null;
      const v = { mime: m.mime, buf: Buffer.from(await res.arrayBuffer()) };
      mediaCache.set(id, v); while (mediaCache.size > 4) mediaCache.delete(mediaCache.keys().next().value);
      return v;
    }
    const f = path.join(LOCAL, path.basename(id)); return fs.existsSync(f) ? { mime: m.mime, buf: fs.readFileSync(f) } : null;
  }
  function extOf(mime) { return { 'video/mp4': '.mp4', 'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' }[mime] || ''; }
  const signKey = () => L.appKey(ctx.env) || Buffer.from(String(ctx.env.DONNA_ADMIN_TOKEN || 'donna-media'));
  function publicUrl(id, ttlSec = 6 * 3600) {
    const e = Math.floor(Date.parse(ctx.now()) / 1000) + ttlSec;
    const s = crypto.createHmac('sha256', signKey()).update(`media:${id}:${e}`).digest('hex').slice(0, 32);
    return `${(ctx.env.PUBLIC_URL || 'https://donna-hq-production.up.railway.app').replace(/\/+$/, '')}/api/public/media/${id}?e=${e}&s=${s}`;
  }
  ctx.media = { put: putMedia, get: getMedia, publicUrl };

  // ---- GPU worker (same worker as Jarvis's creative studio: ComfyUI behind a bearer-token proxy) -------------------
  async function worker() { const c = await ctx.integrations.connected(OFFICE, 'studio'); return c && c.url ? { base: c.url.replace(/\/+$/, ''), auth: { authorization: 'Bearer ' + c.token } } : null; }
  async function workerHealth() {
    const w = await worker(); if (!w) return { connected: false };
    try { const res = await fetchImpl(w.base + '/fz/health', { headers: w.auth }); return { connected: true, up: res.ok }; } catch { return { connected: true, up: false }; }
  }
  async function upload(w, buf, filename, mime) {
    const fd = new FormData(); fd.append('image', new Blob([buf], { type: mime }), filename); fd.append('overwrite', 'true');
    const res = await fetchImpl(w.base + '/upload/image', { method: 'POST', headers: w.auth, body: fd });
    if (!res.ok) throw new Error('worker upload refused ' + res.status);
    return (await res.json()).name;
  }
  function fill(graph, p) {
    const s = JSON.stringify(graph).replace(/"\{\{(\w+)\}\}"/g, (m, k) => { if (!(k in p)) throw new Error('workflow gap ' + k); return JSON.stringify(p[k]); });
    return JSON.parse(s);
  }

  // ---- voice ----------------------------------------------------------------------------------------------------
  // Returns { buf, mime, seconds }. ElevenLabs (owner's plan) with timestamps for an exact length, else free Kokoro on the worker.
  async function speak(text, voice) {
    if (voice.provider === 'elevenlabs') {
      const c = await ctx.integrations.connected(OFFICE, 'elevenlabs'); if (!c) throw new Error('ElevenLabs not connected');
      // Owner (Dec 13 2026): "too robotic, needs to sound natural". Eleven v4 (then v3) are ElevenLabs' most human-sounding models; multilingual v2
      // stays as the fallback, loosened (lower stability, some style) so it reads less flat. voice.model can pin either.
      const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice.voice_id || c.voice_id)}/with-timestamps?output_format=mp3_44100_128`;
      const natural = { stability: 0.5, similarity_boost: 0.75, use_speaker_boost: true };
      const tries = voice.model === 'eleven_multilingual_v2' ? [] : [{ model_id: 'eleven_v4', voice_settings: natural }, { model_id: 'eleven_v3', voice_settings: natural }];
      tries.push({ model_id: 'eleven_multilingual_v2', voice_settings: { stability: 0.35, similarity_boost: 0.8, style: 0.4, use_speaker_boost: true } });
      let res;
      for (const t of tries) { res = await fetchImpl(url, { method: 'POST', headers: { 'xi-api-key': c.api_key, 'content-type': 'application/json' }, body: JSON.stringify({ text, ...t }) }); if (res.ok) break; }
      if (!res.ok) throw new Error('voice refused ' + res.status);
      const j = await res.json(); const ends = ((j.alignment || {}).character_end_times_seconds) || [];
      return { buf: Buffer.from(j.audio_base64, 'base64'), mime: 'audio/mpeg', seconds: ends.length ? ends[ends.length - 1] : text.split(/\s+/).length / 2.6 };
    }
    const w = await worker(); if (!w) throw new Error("Donna has no voice yet: connect ElevenLabs and pick her voice in Content (the free voice needs the GPU worker)");
    const res = await fetchImpl(w.base + '/fz/tts', { method: 'POST', headers: { ...w.auth, 'content-type': 'application/json' }, body: JSON.stringify({ text, voice: voice.voice_id || 'af_heart' }) });
    if (!res.ok) throw new Error('worker voice refused ' + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    return { buf, mime: 'audio/wav', seconds: wavSeconds(buf) || text.split(/\s+/).length / 2.6 };
  }
  function wavSeconds(b) { try { if (b.toString('ascii', 0, 4) !== 'RIFF') return 0; const rate = b.readUInt32LE(28); let i = 12; while (i < b.length - 8) { const id = b.toString('ascii', i, i + 4), sz = b.readUInt32LE(i + 4); if (id === 'data') return sz / rate; i += 8 + sz; } } catch { /* not a wav */ } return 0; }

  // A chunk renders at most 77 frames (~4.8 s): split the script at sentence/comma boundaries into chunks of ~12 words.
  function chunks(script, max = 12) {
    const parts = String(script).replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s+/);
    const out = [];
    for (const p of parts) {
      const words = p.split(' ');
      if (words.length <= max) { out.push(p); continue; }
      let cur = [];
      for (const w of words) { cur.push(w); if (cur.length >= Math.ceil(max * 0.75) && /[,;:]$/.test(w) || cur.length >= max) { out.push(cur.join(' ')); cur = []; } }
      if (cur.length) out.push(cur.join(' '));
    }
    // merge short neighbours so each shot is as long as the engine allows
    const merged = [];
    for (const s of out.filter(Boolean)) { const last = merged[merged.length - 1]; if (last && (last + ' ' + s).split(' ').length <= max) merged[merged.length - 1] = last + ' ' + s; else merged.push(s); }
    return merged.slice(0, 6);
  }

  // ---- writing posts ----------------------------------------------------------------------------------------------
  async function writePosts(n, idea, engine = null) {
    const st = await settings(); const c = st.content, p = st.persona;
    const recentPosts = await store.find(OFFICE, 'posts', {}, { limit: 20 });
    const recent = recentPosts.map(x => `- ${x.hook}`).join('\n');
    const recentScenes = recentPosts.map(x => x.scene).filter(Boolean).slice(0, 15).map(s => `- ${s}`).join('\n');
    const res = await ctx.officeThink('creator',
      `You are ${p.name}, the face of a service that makes sure local businesses never miss a call or a lead, and you make short vertical videos of yourself talking to camera for local business owners (UGC style: natural, direct, scroll-stopping first line). Tone: ${c.tone}.${p.character ? `\nWho you are (every script, idea and scene must match this exact vibe, in your own voice): ${p.character}` : ''}\nRules: Sell the result, not the technology: calls answered, jobs booked, money kept, hours back. Never mention AI, bots or automation. Never claim or imply you are a human employee, no fake stats, no fake testimonials, no made-up client names, no prices unless they are in memory, one idea per video, end with a soft call to action (e.g. "follow for more" or "link in bio").\nMemory (follow it):\n${await ctx.officeRecall('content video post ' + c.pillars.join(' '), 25)}${ctx.officeRejections ? await ctx.officeRejections(['content_post']) : ''}${await liked()}${c.engage && c.engage.on ? `\nEvery script ends with this engagement call, in your own words: viewers comment "${c.engage.keyword}" and you send them ${c.engage.promise}. Use exactly the word ${c.engage.keyword}. Never promise anything else.` : ''}`,
      `Write ${n} video${n > 1 ? 's' : ''}${idea ? ` about: ${idea}` : ` across these pillars: ${c.pillars.join('; ')}`}. Each script is ${Math.round(c.seconds * 2.4)}-${Math.round(c.seconds * 2.8)} words (about ${c.seconds} seconds spoken), short sentences.\nAvoid repeating these recent hooks:\n${recent || 'none'}\nEvery video needs a NEW scene for her (a different place or setting each time, believable for her character filming herself on her phone; keep her signature look: burgundy hair, glasses, black blazer). Don't reuse these recent scenes:\n${recentScenes || 'none'}\nVary the hook style across videos (question, bold claim, mini story, myth-bust, how-to) so we learn what works.\nReturn ONLY JSON: [{"pillar":"","hook_type":"question|bold_claim|story|myth|how_to","hook":"first line, max 10 words","script":"full spoken words including the hook","caption":"post caption, 1-3 short lines","hashtags":["5-8 tags without #"],"scene":"the new scene: place, outfit, lighting, what she's doing (one sentence)"}]`, 2500);
    if (!res.ok) return { error: res.over_budget ? 'daily AI budget reached' : res.not_connected ? 'AI not connected' : res.error };
    const raw = res.text.match(/\[[\s\S]*\]/); let list = []; try { list = JSON.parse(raw ? raw[0] : '[]'); } catch { list = []; }
    const made = [];
    for (const x of list.slice(0, n)) {
      if (!x.script || !x.hook) continue;
      made.push(await store.insert(OFFICE, 'posts', { pillar: L.str(x.pillar, 80), hook: L.str(x.hook, 120), script: L.str(x.script, 1200), caption: L.str(x.caption, 1500), hashtags: (x.hashtags || []).map(h => String(h).replace(/^#/, '').replace(/\s+/g, '')).filter(Boolean).slice(0, 10), scene: L.str(x.scene, 300), hook_type: L.str(x.hook_type, 30) || null, engine: engine || null, warmup: await inWarmup(), words: String(x.script).split(/\s+/).length, status: 'queued_render', day: ctx.now().slice(0, 10), tries: 0 }));
    }
    return { written: made.length, posts: made.map(x => x.id) };
  }
  // The mix (owner, Dec 8): 2 cheap videos every day + 1 expensive "hero" video every second day, for a 30-day warm-up
  // that measures what gets attention. Each mix line: { engine, per_day } or { engine, every_days }.
  async function inWarmup() { const st = await settings(); return !!(st.content.warmup_until && ctx.now().slice(0, 10) <= st.content.warmup_until); }
  async function createPosts() {
    const st = await settings();
    if (!st.persona.image_media_id) return { skipped: 'no Donna character image yet (Content > Donna\'s look)' };
    const today = ctx.now().slice(0, 10);
    if (!st.content.warmup_until) { const d = new Date(Date.parse(ctx.now()) + 30 * 864e5).toISOString().slice(0, 10); const c = { ...st.content, warmup_until: d }; await save({ content: c }); st.content = c; }
    const posts = (await store.find(OFFICE, 'posts', {}, { limit: 2000 })).filter(p => !p.bakeoff);
    const mix = Array.isArray(st.content.mix) && st.content.mix.length ? st.content.mix : [{ engine: st.content.engine || 'hero_veo', per_day: st.content.posts_per_day || 2 }];
    const out = [];
    for (const m of mix) {
      if (!ENGINES[m.engine]) continue;
      const mine = posts.filter(p => (p.planned_engine || p.engine) === m.engine);
      let need = 0;
      if (m.per_day) need = Math.max(0, m.per_day - mine.filter(p => p.day === today).length);
      else if (m.every_days) { const last = mine.map(p => p.day).sort().pop(); need = !last || (Date.parse(today) - Date.parse(last)) / 864e5 >= m.every_days ? 1 : 0; }
      if (need) out.push({ engine: m.engine, ...(await writePosts(need, null, m.engine)) });
    }
    return out.length ? { planned: out } : { skipped: 'today\'s videos are already written' };
  }

  // ---- rendering (one step per tick, never blocks: voice+submit, then poll) -----------------------------------------
  // Premium (HeyGen Avatar IV: one photo + her voice -> realistic lip-synced video) when connected and chosen,
  // else the GPU worker. Premium spend is capped per day (content.premium_daily_cents).
  const HG = 'https://api.heygen.com';
  const hgCentsPerMin = () => L.num(ctx.env.HEYGEN_CENTS_PER_MIN, 231);
  async function heygen() { const c = await ctx.integrations.connected(OFFICE, 'heygen'); return c ? { 'X-Api-Key': c.api_key, 'content-type': 'application/json' } : null; }
  const CONTENT_AGENTS = ['premium_video', 'scene_image'];
  async function contentSpentMonth() { const m = ctx.now().slice(0, 7); return (await store.find(OFFICE, 'office_runs', {}, { limit: 20000 })).filter(x => CONTENT_AGENTS.includes(x.agent) && String(x.day || '').startsWith(m)).reduce((s, x) => s + (x.cost_cents || 0), 0); }
  // Can we spend `cents` more today? Monthly cap, paced: today may use (what's left) / (days left), plus 2 days' slack.
  async function contentBudgetOk(cents, st) {
    const cap = L.num(st.content.monthly_cents, 25000); if (!cap) return { ok: true };
    const spent = await contentSpentMonth(); if (spent + cents > cap) return { ok: false, why: `monthly content budget reached ($${(spent / 100).toFixed(2)} of $${(cap / 100).toFixed(0)})` };
    const d = new Date(ctx.now()); const dim = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate(); const left = dim - d.getUTCDate() + 1;
    const today = (await store.find(OFFICE, 'office_runs', { day: ctx.now().slice(0, 10) }, { limit: 2000 })).filter(x => CONTENT_AGENTS.includes(x.agent)).reduce((s, x) => s + (x.cost_cents || 0), 0);
    const allowance = ((cap - spent + today) / left) * 3;
    return today + cents <= allowance ? { ok: true } : { ok: false, why: 'pacing: today\'s share of the monthly content budget is used' };
  }
  async function premiumSpentToday() { return (await store.find(OFFICE, 'office_runs', { agent: 'premium_video', day: ctx.now().slice(0, 10) }, { limit: 1000 })).reduce((s, x) => s + (x.cost_cents || 0), 0); }
  async function renderPremium(h, st) {
    let started = 0, finished = 0;
    for (const post of await store.find(OFFICE, 'posts', { status: 'rendering', mode: 'premium' }, { limit: 10 })) {
      try {
        const b = await j(await fetchImpl(`${HG}/v3/videos/${encodeURIComponent(post.premium_id)}`, { headers: h }));
        const d = b.data || b;
        if (d.status === 'failed' || d.status === 'error') throw new Error('HeyGen could not make this video' + (d.error ? ': ' + JSON.stringify(d.error).slice(0, 150) : ''));
        if (d.status !== 'completed' || !d.video_url) continue;
        const vr = await fetchImpl(d.video_url); if (!vr.ok) throw new Error('could not download the HeyGen video');
        const fmt = {}; const media_id = await putMedia(await vertical(Buffer.from(await vr.arrayBuffer()), fmt), 'video/mp4', 'post ' + post.id);
        await store.update(OFFICE, 'posts', post.id, { status: 'ready', media_id, format: fmt.format || null, rendered_at: ctx.now() });
        const caption = `${post.caption}\n\n${(post.hashtags || []).map(x => '#' + x).join(' ')}`.trim();
        await queueForOwner(post, media_id, caption);
        finished++;
      } catch (e) { await failPost(post, e.message); }
    }
    const cap = L.num(st.content.premium_daily_cents, 500);
    for (const post of await store.find(OFFICE, 'posts', { status: 'queued_render' }, { order: 'created_at', asc: true, limit: 2 })) {
      try {
        if (cap && (await premiumSpentToday()) >= cap) return { started, finished, stopped: 'daily premium video budget reached' };
        // Owner (Dec 9): the plain white-wall front photo looked like a studio cut-out; use the post's scene (or a base photo, the desk one preferred)
        const img = await getMedia(await premiumImage(post, st)) || await getMedia(st.persona.image_media_id); if (!img) throw new Error('character image missing');
        const v = await speak(post.script, st.persona.voice.provider === 'elevenlabs' ? st.persona.voice : { provider: 'kokoro', voice_id: st.persona.voice.voice_id });
        const voice_media_id = await putMedia(v.buf, v.mime, 'voice ' + post.id);
        const b = await j(await fetchImpl(`${HG}/v3/videos`, { method: 'POST', headers: h, body: JSON.stringify({
          type: 'image', title: post.hook, image: { type: 'base64', media_type: img.mime, data: img.buf.toString('base64') }, audio_url: publicUrl(voice_media_id, 24 * 3600),
          aspect_ratio: '9:16', resolution: '1080p', expressiveness: 'medium',
          motion_prompt: `Natural UGC-style delivery to camera (no phone in her hands)${', ' + sceneOf(post)}; subtle head movement, warm expressions, hands relaxed and mostly below frame.`.slice(0, 500) }) }));
        const id = (b.data && b.data.video_id) || b.video_id; if (!id) throw new Error('HeyGen gave no video id');
        const cost = Math.round(Math.max(v.seconds, 5) / 60 * hgCentsPerMin());
        await store.insert(OFFICE, 'office_runs', { agent: 'premium_video', day: ctx.now().slice(0, 10), cost_cents: cost, status: 'ok', summary: 'HeyGen ' + id });
        await store.update(OFFICE, 'posts', post.id, { status: 'rendering', mode: 'premium', premium_id: id, voice_media_id, voice_seconds: v.seconds, est_cost_cents: cost, submitted_at: ctx.now(), error: null });
        started++;
      } catch (e) { await failPost(post, e.message); }
    }
    return { started, finished, premium: true };
  }
  // ---- fal.ai engines: one key, the best current models; the owner picks the winner from a side-by-side test --------
  //   image_audio:    her photo + her ElevenLabs voice -> lip-synced video (same voice every time)
  //   image_dialogue: her photo + the line in the prompt -> the model speaks it with its own voice (very realistic, voice can vary)
  const ENGINES = {
    omnihuman: { label: 'OmniHuman 1.5 (her voice, lip-sync)', kind: 'image_audio', model: 'fal-ai/bytedance/omnihuman/v1.5', words: 20, cents_per_sec: 16 },
    veo_fast:  { label: 'Veo 3.1 Fast (own voice)', own_voice: true, kind: 'image_dialogue', model: 'fal-ai/veo3.1/fast/image-to-video', words: 18, cents_per_sec: 15, secs: 8 },
    veo:       { label: 'Veo 3.1 (own voice, top quality)', own_voice: true, kind: 'image_dialogue', model: 'fal-ai/veo3.1/image-to-video', words: 18, cents_per_sec: 40, secs: 8 },
    // Higgsfield Speak: her photo + her voice (WAV) -> talking video, clips of 5/10/15 s. Price per second isn't published
    // outside the Higgsfield console, so the estimate is set by HF_SPEAK_CENTS_PER_SEC (default 15) and shown as an estimate.
    // Most realistic AND consistent: a top video model films the shot from her photo (no sound), then Sync lip-syncs it
    // to her own ElevenLabs voice. Same face, same voice, every video.
    hero_veo:  { label: 'Hero: Veo 3.1 Fast shot + Sync lip-sync (her voice)', kind: 'image_video_lipsync', model: 'fal-ai/veo3.1/fast/image-to-video', sync_model: 'fal-ai/sync-lipsync/v2/pro', words: 18, cents_per_sec: 10, sync_cents_per_sec: 8.4 },
    heygen:    { label: 'HeyGen Avatar IV (her voice, cheapest)', provider: 'heygen', kind: 'image_audio', words: 60, cents_per_sec: 3.85 },
    hf_speak:  { label: 'Higgsfield Speak (her voice)', provider: 'higgsfield', kind: 'image_audio', wav: true, model: '/v1/speak/higgsfield', words: 34, cents_per_sec: 15 },
  };
  const HF = 'https://api.higgsfield.ai';
  async function hfCreds() { const c = await ctx.integrations.connected(OFFICE, 'higgsfield'); if (!c || !String(c.credentials).includes(':')) return null; const [id, secret] = String(c.credentials).split(':'); return { 'hf-api-key': id, 'hf-secret': secret, 'content-type': 'application/json' }; }
  const ARK = 'https://ark.ap-southeast.bytepluses.com/api/v3/images/generations';
  async function ark() { const c = await ctx.integrations.connected(OFFICE, 'byteplus'); return c ? { key: c.api_key, model: c.model || 'seedream-4-5-251128' } : null; }
  const sceneCents = () => L.num(ctx.env.ARK_IMAGE_CENTS, 4);
  // One new scene image per video: her base photos as references, the writer's scene as the prompt. Cached on the post.
  // A new scene per video; if the scene service is down or unpaid, the video still gets made from her base photo.
  async function premiumImage(post, st) {
    if (post.scene_media_id) return post.scene_media_id;
    const id = await postImage(post, st);
    if (id !== st.persona.image_media_id) return id;
    const base = (st.persona.base_media_ids || []).filter(Boolean);
    return base.length ? base[base.length - 1] : id;   // the seeded set ends with the desk (office) photo
  }
  async function postImage(post, st) {
    try { return await sceneImage(post, st); }
    catch (e) {
      if (ctx.notify) await ctx.notify('alert', 'New scenes are off: videos use her base photo for now', `BytePlus (Seedream) said: ${L.str(e.message, 200)}. Usually the BytePlus account profile or billing isn't finished.`, { key: 'scene-fail:' + ctx.now().slice(0, 10) });
      const base = (st.persona.base_media_ids || []).filter(Boolean);
      return base.length ? base[base.length - 1] : st.persona.image_media_id;   // the desk (office) photo: the white-wall ones read as studio cut-outs on video
    }
  }
  async function sceneImage(post, st) {
    if (post.scene_media_id) return post.scene_media_id;
    const a = await ark(); const base = (st.persona.base_media_ids && st.persona.base_media_ids.length ? st.persona.base_media_ids : [st.persona.image_media_id]).filter(Boolean);
    if (!a || !base.length) return st.persona.image_media_id;
    const refs = []; for (const id of base.slice(0, 6)) { const m = await getMedia(id); if (m) refs.push(`data:${m.mime};base64,${m.buf.toString('base64')}`); }
    const b = await j(await fetchImpl(ARK, { method: 'POST', headers: { authorization: 'Bearer ' + a.key, 'content-type': 'application/json' }, body: JSON.stringify({
      model: a.model, image: refs, size: '1600x2848', response_format: 'b64_json', watermark: false,
      prompt: `The exact same woman as in the reference photos (same face, same hair, same glasses, same style: ${st.persona.look}). New scene: ${post.scene || 'a modern office'}. ${GUARD} Vertical 9:16 photo from a phone propped on the desk, she looks straight into the camera, mouth closed, hands resting out of frame, no phone or device in her hands, hair neat and smooth, natural light, real skin texture, candid UGC look, no text.`.slice(0, 2000) }) }));
    const d = (b.data || [])[0] || {}; if (!d.b64_json) throw new Error('the scene image came back empty');
    const id = await putMedia(Buffer.from(d.b64_json, 'base64'), 'image/jpeg', 'scene ' + post.id);
    await store.insert(OFFICE, 'office_runs', { agent: 'scene_image', day: ctx.now().slice(0, 10), cost_cents: sceneCents(), status: 'ok', summary: 'scene ' + post.id });
    await store.update(OFFICE, 'posts', post.id, { scene_media_id: id });
    return id;
  }
  async function toWav(buf) {
    const bin = ffmpegPath(); if (!bin) throw new Error('ffmpeg not installed: cannot make WAV audio');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'donna-wav-')); const a = path.join(dir, 'in.audio'), out = path.join(dir, 'out.wav');
    fs.writeFileSync(a, buf);
    await new Promise((res, rej) => execFile(bin, ['-y', '-i', a, '-ac', '1', '-ar', '44100', '-c:a', 'pcm_s16le', out], { timeout: 60000 }, e => (e ? rej(new Error('audio conversion failed')) : res())));
    const b = fs.readFileSync(out); fs.rmSync(dir, { recursive: true, force: true }); return b;
  }
  async function falKey() { const c = await ctx.integrations.connected(OFFICE, 'fal'); return c ? c.api_key : null; }
  function engineFor(st, name) {
    const n = ENGINES[name] ? name : ENGINES[st.content.engine] ? st.content.engine : 'hero_veo';
    const ov = (st.content.engine_overrides || {})[n] || {};
    return { ...ENGINES[n], ...ov, name: n, model: ov.model || (st.content.engine_models || {})[n] || ENGINES[n].model };
  }
  // Self-healing: if the planned engine's provider isn't connected, or it failed twice on this video, the next one in
  // line makes it instead (owner can change the order in content.fallbacks). Her voice stays the same on every engine.
  const FALLBACK = { heygen: ['omnihuman', 'hero_veo', 'hf_speak'], hero_veo: ['omnihuman', 'heygen', 'hf_speak'], omnihuman: ['hero_veo', 'heygen', 'hf_speak'], hf_speak: ['heygen', 'omnihuman', 'hero_veo'] };
  // A provider whose account is out of money (fal: "User is locked. Exhausted balance", HTTP 402 etc.) is skipped for 12 hours,
  // so the next engine in line (HeyGen) makes the video instead of the same dead account failing 4 times a day (Dec 2026 fix).
  const ACCOUNT_DOWN = {};
  const BROKE = /exhausted balance|user is locked|insufficient (credit|balance|funds)|out of credits|payment required|HTTP 402|quota exceeded/i;
  const accountDown = p => ACCOUNT_DOWN[p] && ACCOUNT_DOWN[p] > ctx.now();
  function pickEngine(st, post, have) {
    const first = engineFor(st, post.planned_engine || post.engine).name;
    const chain = [first, ...(((st.content.fallbacks || {})[first]) || FALLBACK[first] || []).filter(n => ENGINES[n] && !ENGINES[n].own_voice)];   // an own-voice engine runs only when chosen directly
    const ok = n => { const e = ENGINES[n]; if (accountDown(e.provider)) return false; return e.provider === 'heygen' ? have.heygen : e.provider === 'higgsfield' ? have.higgsfield : have.fal; };
    const usable = chain.filter(ok);
    if (!usable.length) return null;
    if (post.bakeoff) return usable[0] === first ? engineFor(st, first) : null;   // a side-by-side test must use the engine it is testing
    let pick = (post.tries || 0) >= 2 && usable.length > 1 ? usable[1] : usable[0];
    const bad = n => { const g = ENGINE_GLITCH[n]; return g && g.n >= 5 && g.rate >= 0.6; };
    if (bad(pick)) { const alt = usable.find(n => n !== pick && !bad(n)); if (alt) { post.glitch_switch = { from: pick, to: alt }; pick = alt; } }
    return engineFor(st, pick);
  }
  async function falSubmit(key, model, input) {
    const b = await j(await fetchImpl(`https://queue.fal.run/${model}`, { method: 'POST', headers: { authorization: 'Key ' + key, 'content-type': 'application/json' }, body: JSON.stringify(input) }));
    if (!b.request_id || !b.status_url || !b.response_url) throw new Error('fal gave no request id');
    return { request_id: b.request_id, status_url: b.status_url, response_url: b.response_url };
  }
  async function renderFal(key, st) {
    let started = 0, finished = 0;
    const hf = await hfCreds(); const hg = await heygen();
    for (const post of await store.find(OFFICE, 'posts', { status: 'rendering', mode: 'fal' }, { limit: 10 })) {
      try {
        const jobs = post.jobs || [];
        for (const jb of jobs) {
          if (jb.done) continue;
          let url;
          if (jb.provider === 'heygen') {
            if (!hg) throw new Error('HeyGen not connected');
            const b = await j(await fetchImpl(`${HG}/v3/videos/${encodeURIComponent(jb.request_id)}`, { headers: hg }));
            const d = b.data || b;
            if (['failed', 'error'].includes(d.status)) throw new Error('HeyGen could not make this video');
            if (d.status !== 'completed' || !d.video_url) continue;
            url = d.video_url;
          } else if (jb.provider === 'higgsfield') {
            if (!hf) throw new Error('Higgsfield not connected');
            const js = await j(await fetchImpl(`${HF}/v1/job-sets/${encodeURIComponent(jb.request_id)}`, { headers: hf }));
            const job = (js.jobs || [])[0] || {};
            if (['failed', 'nsfw', 'canceled'].includes(job.status)) throw new Error('Higgsfield could not make a shot (' + job.status + ')');
            if (job.status !== 'completed') continue;
            url = ((job.results || {}).raw || {}).url;
          } else {
            const s = await j(await fetchImpl(jb.status_url, { headers: { authorization: 'Key ' + key } }));
            if (['FAILED', 'ERROR'].includes(s.status)) throw new Error('the video model failed on a shot');
            if (s.status !== 'COMPLETED') continue;
            const out = await j(await fetchImpl(jb.response_url, { headers: { authorization: 'Key ' + key } }));
            url = (out.video && out.video.url) || (out.data && out.data.video && out.data.video.url);
            if (jb.stage === 'video') {
              // shot is filmed: now lip-sync it to her voice
              if (!url) throw new Error('the video model returned no video');
              Object.assign(jb, await falSubmit(key, jb.sync_model, { video_url: url, audio_url: jb.audio_url, sync_mode: 'cut_off' }), { stage: 'sync' });
              continue;
            }
          }
          if (!url) throw new Error('the video model returned no video');
          const vr = await fetchImpl(url); if (!vr.ok) throw new Error('could not download a shot');
          jb.media_id = await putMedia(Buffer.from(await vr.arrayBuffer()), 'video/mp4', `shot of ${post.id}`); jb.done = true;
        }
        if (!jobs.every(x => x.done)) { await store.update(OFFICE, 'posts', post.id, { jobs }); continue; }
        const parts = []; for (const x of jobs) parts.push((await getMedia(x.media_id)).buf);
        const fmt = {}; const media_id = await putMedia(await vertical(parts.length === 1 ? parts[0] : await concat(parts), fmt), 'video/mp4', 'post ' + post.id);
        await store.update(OFFICE, 'posts', post.id, { status: post.bakeoff ? 'test_ready' : 'ready', jobs, media_id, format: fmt.format || null, rendered_at: ctx.now() });
        if (!post.bakeoff) {
          const caption = `${post.caption}\n\n${(post.hashtags || []).map(x => '#' + x).join(' ')}`.trim();
          await queueForOwner(post, media_id, caption);
        }
        finished++;
      } catch (e) { await failPost(post, e.message); }
    }
    const cap = L.num(st.content.premium_daily_cents, 500);
    for (const post of await store.find(OFFICE, 'posts', { status: 'queued_render' }, { order: 'created_at', asc: true, limit: 3 })) {
      try {
        if (cap && (await premiumSpentToday()) >= cap) return { started, finished, stopped: 'daily premium video budget reached' };
        const e = pickEngine(st, post, { fal: !!key, heygen: !!hg, higgsfield: !!hf });
        if (!e) throw new Error('no video engine connected (HeyGen, fal.ai or Higgsfield)');
        post.attempt_engine = e.name;
        if (post.glitch_switch && ctx.notify) { const g = post.glitch_switch, r = ENGINE_GLITCH[g.from]; await ctx.notify('alert', `Videos: switched from ${g.from} to ${g.to}`, `${g.from} had glitches in ${Math.round(r.rate * r.n)} of its last ${r.n} checked videos.`, { key: `glitch-switch:${g.from}:${ctx.now().slice(0, 10)}` }); }
        if (!st.persona.image_media_id) throw new Error('character image missing');
        const est = Math.round((st.content.seconds || 15) * e.cents_per_sec + (e.sync_cents_per_sec ? (st.content.seconds || 15) * e.sync_cents_per_sec : 0) + sceneCents());
        const okb = await contentBudgetOk(est, st);
        if (!okb.ok) { if (/monthly/.test(okb.why) && ctx.notify) await ctx.notify('alert', 'Monthly content budget reached', `Videos are paused until next month (${okb.why}). Raise it in Content > What she posts if you want more.`, { key: 'content-budget:' + ctx.now().slice(0, 7) }); return { started, finished, stopped: okb.why }; }
        const imageId = await postImage(post, st);
        // Veo needs a 9:16 image of 720p or more (a 1000x1000 photo is refused, HTTP 422); OmniHuman films in the photo's shape,
        // so a 9:16 photo gives a native vertical video. HeyGen takes the photo as it is.
        const imgUrl = publicUrl(e.provider === 'heygen' ? imageId : await tallImage(imageId), 24 * 3600);
        const jobs = []; let secs = 0, syncSecs = 0;
        for (const text of chunks(post.script, e.words)) {
          let input;
          if (e.provider === 'heygen') {
            if (!hg) throw new Error('HeyGen not connected (HEYGEN_API_KEY)');
            const img = await getMedia(imageId);
            const v = await speak(text, st.persona.voice);
            const am = await putMedia(v.buf, v.mime, 'voice ' + post.id);
            secs += v.seconds;
            const b = await j(await fetchImpl(`${HG}/v3/videos`, { method: 'POST', headers: hg, body: JSON.stringify({
              type: 'image', title: post.hook, image: { type: 'base64', media_type: img.mime, data: img.buf.toString('base64') }, audio_url: publicUrl(am, 24 * 3600),
              aspect_ratio: '9:16', resolution: '1080p', expressiveness: 'medium', motion_prompt: `Natural UGC-style delivery to camera (no phone in her hands)${', ' + sceneOf(post)}; subtle head movement, warm expressions, hands relaxed and mostly below frame.`.slice(0, 500) }) }));
            const id = (b.data && b.data.video_id) || b.video_id; if (!id) throw new Error('HeyGen gave no video id');
            jobs.push({ provider: 'heygen', request_id: id, done: false });
            continue;
          }
          if (e.provider === 'higgsfield') {
            if (!hf) throw new Error('Higgsfield not connected (HF_CREDENTIALS = KEY_ID:KEY_SECRET)');
            const v = await speak(text, st.persona.voice);
            const wav = await toWav(v.buf);
            const am = await putMedia(wav, 'audio/wav', 'voice ' + post.id);
            secs += v.seconds;
            const duration = v.seconds <= 5 ? 5 : v.seconds <= 10 ? 10 : 15;
            const b = await j(await fetchImpl(HF + e.model, { method: 'POST', headers: hf, body: JSON.stringify({ params: {
              input_image: { type: 'image_url', image_url: imgUrl }, input_audio: { type: 'audio_url', audio_url: publicUrl(am, 24 * 3600) },
              prompt: `Candid UGC video, natural, confident and warm, no phone in her hands, hair neat. ${sceneOf(post)}`.slice(0, 500), quality: 'high', duration } }) }));
            if (!b.id) throw new Error('Higgsfield gave no job id');
            jobs.push({ provider: 'higgsfield', request_id: b.id, done: false });
            continue;
          }
          if (e.kind === 'image_video_lipsync') {
            const v = await speak(text, st.persona.voice);
            const am = await putMedia(v.buf, v.mime, 'voice ' + post.id);
            const shot = v.seconds <= 3.8 ? 4 : v.seconds <= 5.8 ? 6 : 8;
            secs += shot; syncSecs += v.seconds;
            const sub = await falSubmit(key, e.model, { image_url: imgUrl, aspect_ratio: '9:16', duration: `${shot}s`, generate_audio: false, resolution: '1080p',
              prompt: `${st.persona.look}. ${sceneOf(post)}. Candid vertical UGC video filmed on a phone propped on the desk (no phone or device visible), natural light, real skin texture. She talks to the camera naturally with expressive face and light hand gestures, as if speaking. No captions, no text, no music.`.slice(0, 2000) });
            jobs.push({ ...sub, stage: 'video', sync_model: e.sync_model, audio_url: publicUrl(am, 24 * 3600), done: false });
            continue;
          }
          if (e.kind === 'image_audio') {
            const v = await speak(text, st.persona.voice);
            const am = await putMedia(v.buf, v.mime, 'voice ' + post.id);
            secs += v.seconds;
            input = { image_url: imgUrl, audio_url: publicUrl(am, 24 * 3600), resolution: '1080p', prompt: `${st.persona.look}. ${sceneOf(post)}. Natural, candid UGC video, talking to camera, no phone in her hands, hair neat and still.`.slice(0, 1500) };
          } else {
            secs += e.secs || 8;
            input = { image_url: imgUrl, aspect_ratio: '9:16', duration: `${e.secs || 8}s`, generate_audio: true, resolution: '1080p',
              prompt: `${st.persona.look}. ${sceneOf(post)}. Candid vertical UGC video filmed on a phone propped on the desk (no phone or device visible), natural light, real skin texture. She looks into the camera and says, in a confident warm voice: "${text.replace(/"/g, "'")}" No captions, no music.`.slice(0, 2000) };
          }
          if (!key) throw new Error('fal.ai not connected (FAL_KEY)');
          jobs.push({ ...(await falSubmit(key, e.model, input)), done: false });
        }
        const cost = Math.round(secs * e.cents_per_sec + syncSecs * (e.sync_cents_per_sec || 0));
        await store.insert(OFFICE, 'office_runs', { agent: 'premium_video', day: ctx.now().slice(0, 10), cost_cents: cost, status: 'ok', summary: `${e.name} ${post.id}` });
        await store.update(OFFICE, 'posts', post.id, { status: 'rendering', mode: 'fal', engine: e.name, planned_engine: post.planned_engine || post.engine || e.name, fallback: (post.planned_engine || post.engine) && e.name !== (post.planned_engine || post.engine) ? e.name : null, jobs, est_cost_cents: cost, submitted_at: ctx.now(), error: null });
        started++;
      } catch (e) { await failPost(post, e.message); }
    }
    return { started, finished, engine: st.content.engine || 'omnihuman' };
  }

  async function renderQueue() {
    await refreshGuard();
    const st0 = await settings();
    if (st0.content.renderer !== 'gpu') { const k = await falKey(); if (k || (await hfCreds()) || (await heygen())) return renderFal(k, st0); }
    const h = st0.content.renderer === 'premium' ? await heygen() : null;
    if (h) return renderPremium(h, st0);
    const w = await worker(); if (!w) return { skipped: 'no video maker connected (HeyGen or the GPU worker)' };
    const st = await settings();
    let started = 0, finished = 0;
    for (const post of await store.find(OFFICE, 'posts', { status: 'rendering' }, { limit: 10 })) {
      if (post.mode === 'premium' || post.mode === 'fal') continue;
      try { if (await poll(w, post)) finished++; } catch (e) { await failPost(post, e.message); }
    }
    for (const post of await store.find(OFFICE, 'posts', { status: 'queued_render' }, { order: 'created_at', asc: true, limit: 2 })) {
      try { await submit(w, st, post); started++; } catch (e) { await failPost(post, e.message); }
    }
    return { started, finished };
  }
  // ---- visual check before the owner sees a video (Dec 13 2026) --------------------------------------------------------------
  // Owner: "small hallucinations": messy hair, a phone with 8 cameras, a finger stuck to the phone. A few frames go to a vision model
  // with his past rejection reasons; a video with a glitch is re-rendered once automatically, and if it still has one he gets it
  // flagged with what was found. No AI connected, or the check itself fails: the video goes to him unchecked (never blocked).
  const GLITCHES = 'deformed, extra or fused fingers; a hand or finger stuck to or melting into an object; a phone or device with wrong or extra cameras or warped shape; ' +
    'hair that is messy, warped, or changes shape between frames; warped glasses or face; extra limbs or teeth; garbled text or logos; objects that change between frames';
  async function frames(buf, n = 4) {
    const bin = ffmpegPath(); if (!bin || !buf) return [];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-')); const v = path.join(dir, 'v.mp4'); fs.writeFileSync(v, buf);
    try {
      await new Promise((res, rej) => execFile(bin, ['-y', '-i', v, '-vf', "select='isnan(prev_selected_t)+gte(t-prev_selected_t,3)',scale=480:-2", '-vsync', 'vfr', '-frames:v', String(n), '-q:v', '5', path.join(dir, 'f%d.jpg')], { timeout: 60000 }, e => (e ? rej(e) : res())));
      return fs.readdirSync(dir).filter(f => f.endsWith('.jpg')).sort().map(f => fs.readFileSync(path.join(dir, f)).toString('base64'));
    } catch { return []; } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ } }
  }
  async function visualCheck(post, media_id) {
    try {
      const m = await getMedia(media_id); const imgs = await frames(m && m.buf); if (!imgs.length) return { checked: false };
      const rej = ctx.officeRejections ? await ctx.officeRejections(['content_post']) : '';
      const res = await ctx.integrations.ai(OFFICE, `You check frames from a short AI-generated video of a woman (Donna) talking to camera, before the owner sees it. Be strict about visible AI glitches: ${GLITCHES}. Ignore normal video blur and lighting.${rej}\nReturn ONLY JSON: {"pass": true|false, "problems": ["short plain description"]}`,
        [...imgs.map(b => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b } })), { type: 'text', text: `Frames ${imgs.length}, about 3 seconds apart, in order. Any glitches?` }], 300);
      if (!res.ok) return { checked: false };
      await store.insert(OFFICE, 'office_runs', { agent: 'visual_check', day: ctx.now().slice(0, 10), cost_cents: res.cost_cents || 0, provider: 'claude', status: 'ok', summary: 'check ' + post.id });
      const j = ctx.officeJson ? ctx.officeJson(res.text) : null; if (!j || typeof j.pass !== 'boolean') return { checked: false };
      return { checked: true, pass: j.pass, problems: (Array.isArray(j.problems) ? j.problems : []).map(x => L.str(x, 160)).slice(0, 5) };
    } catch { return { checked: false }; }
  }
  // ---- glitch memory (Dec 13 2026: "she should learn to create content without glitches") -----------------------------------
  // Every glitch her check finds, and every visual reason the owner rejects a video for, is logged by kind. Kinds seen before
  // become standing "avoid" instructions in EVERY future scene and video prompt (not just a re-render), and an engine that keeps
  // glitching (6 of its last 10 checked videos) is skipped for the next best one, with one note to the owner.
  const GLITCH_KINDS = [
    { k: 'hands', re: /finger|hand|thumb|nail|wrist|arm/i, fix: 'hands resting out of frame, no visible fingers' },
    { k: 'device', re: /phone|camera|device|screen|laptop|tablet/i, fix: 'no phone, camera or device anywhere in the frame' },
    { k: 'hair', re: /hair/i, fix: 'hair neat, smooth and tied back, exactly the same in every frame' },
    { k: 'face', re: /face|eye|teeth|tooth|mouth|lip|smile|skin|jaw/i, fix: 'natural face with steady eyes, natural teeth and no warping' },
    { k: 'glasses', re: /glass/i, fix: 'glasses straight and symmetrical, same shape throughout' },
    { k: 'text', re: /text|logo|letter|sign|word/i, fix: 'no text, signs or logos anywhere' },
    { k: 'objects', re: /object|background|cup|desk|wall|plant|chang|appear|disappear|morph/i, fix: 'a simple, still background with few objects that never change' },
    { k: 'body', re: /limb|body|shoulder|neck|extra|duplicate/i, fix: 'normal body proportions, one person, nothing duplicated' },
  ];
  const kindsOf = texts => GLITCH_KINDS.filter(g => texts.some(t => g.re.test(String(t || '')))).map(g => g.k);
  let GUARD = '', ENGINE_GLITCH = {};
  const sceneOf = post => [post.scene, GUARD].filter(Boolean).join('. ');
  async function refreshGuard() {
    try {
      const since = new Date(Date.parse(ctx.now()) - 60 * 864e5).toISOString();
      const log = (await store.find(OFFICE, 'glitch_log', {}, { limit: 300 })).filter(x => (x.at || '') > since);
      const owner = (await store.find(OFFICE, 'decisions', { approved: false, kind: 'content_post' }, { limit: 200 })).filter(d => d.feedback);
      const count = {}; for (const x of log) for (const k of x.kinds || []) count[k] = (count[k] || 0) + 1;
      for (const d of owner) for (const k of kindsOf([d.feedback])) count[k] = (count[k] || 0) + 2;     // the owner's word counts double
      const fixes = GLITCH_KINDS.filter(g => (count[g.k] || 0) >= 2).sort((a, b) => count[b.k] - count[a.k]).map(g => g.fix);
      GUARD = fixes.length ? `Must have: ${fixes.join('; ')}` : '';
      ENGINE_GLITCH = {};
      const checks = (await store.find(OFFICE, 'posts', { qa: { in: ['clean', 'flagged'] } }, { limit: 300 }));
      const byEngine = {}; for (const x of log) if (x.engine) (byEngine[x.engine] = byEngine[x.engine] || []).push(1);
      for (const p of checks) if (p.engine) (byEngine[p.engine] = byEngine[p.engine] || []).push(p.qa === 'clean' && !(p.qa_retries > 0) ? 0 : 1);
      for (const [e, xs] of Object.entries(byEngine)) { const last = xs.slice(-10); ENGINE_GLITCH[e] = { n: last.length, rate: last.reduce((a, b) => a + b, 0) / last.length }; }
    } catch { /* never blocks a render */ }
    return { guard: GUARD, engines: ENGINE_GLITCH };
  }
  async function logGlitch(post, problems, source) {
    await store.insert(OFFICE, 'glitch_log', { post_id: post.id, engine: post.engine || null, scene: L.str(post.scene, 200) || null, problems, kinds: kindsOf(problems), source, at: ctx.now() });
  }

  async function queueForOwner(post, media_id, caption) {
    const qa = await visualCheck(post, media_id);
    if (qa.checked && !qa.pass) await logGlitch(post, qa.problems, 'check');
    if (qa.checked && !qa.pass && !(post.qa_retries > 0)) {
      const avoid = `Avoid these glitches seen last time: ${qa.problems.join('; ')}`;
      await store.update(OFFICE, 'posts', post.id, { status: 'queued_render', qa_retries: 1, qa_problems: qa.problems, jobs: [], premium_id: null, scene: L.str(`${sceneOf(post)}. ${avoid}`, 600) });
      return null;
    }
    const a = await ctx.officeQueue('content_post', { to: 'social', subject: post.hook, body: caption, meta: { post_id: post.id, media_id, qa: qa.checked ? (qa.pass ? 'clean' : 'flagged') : 'unchecked', qa_problems: qa.problems || [] } });
    await store.update(OFFICE, 'posts', post.id, { approval_id: a.id, qa: qa.checked ? (qa.pass ? 'clean' : 'flagged') : 'unchecked', status: a.status === 'auto_sent' ? 'published' : 'waiting_approval' });
    return a;
  }

  // The owner's approved videos are the style to follow (Dec 13 2026: "take the good stuff I approve").
  async function liked(n = 5) {
    const ok = (await store.find(OFFICE, 'approvals', { kind: 'content_post', status: { in: ['approved', 'approved_waiting', 'sent', 'auto_sent'] } }, { limit: 100 }));
    const line = async a => { const p = a.meta && a.meta.post_id ? await store.get(OFFICE, 'posts', a.meta.post_id) : null; return p && p.script ? `- (${a.rating ? a.rating + '/10' : 'approved'}) "${L.str(p.hook, 100)}": ${L.str(p.script, 300)}` : null; };
    // Only videos he rated 8+ are the style to copy; ones he merely approved (his first batch: 6/10) are the floor to beat.
    const best = (await Promise.all(ok.filter(a => (a.rating || 0) >= 8).slice(0, n).map(line))).filter(Boolean);
    const floor = (await Promise.all(ok.filter(a => a.rating && a.rating < 8).slice(0, 3).map(line))).filter(Boolean);
    return (best.length ? `\nThe owner rated these 8/10 or more. Match their style and quality (new ideas, same feel):\n${best.join('\n')}` : '')
      + (floor.length ? `\nThe owner rated these below 8/10: acceptable, not good enough. Beat them (more natural, sharper hook, no glitches):\n${floor.join('\n')}` : '');
  }

  async function failPost(post, error) {
    const eng = ENGINES[post.attempt_engine] || ENGINES[post.engine] || ENGINES[post.planned_engine];
    if (eng && BROKE.test(String(error))) {   // the account is empty: not this video's fault, so it doesn't use up a try
      const first = !accountDown(eng.provider);
      ACCOUNT_DOWN[eng.provider] = new Date(Date.parse(ctx.now()) + 12 * 3600e3).toISOString();
      if (first && ctx.notify) await ctx.notify('alert', `${eng.provider} is out of balance: videos switched to the next engine`, `Last error: ${L.str(error, 200)}. Top it up to use it again; until then the backup engine makes her videos.`, { key: `broke:${eng.provider}:${ctx.now().slice(0, 10)}` });
      await store.update(OFFICE, 'posts', post.id, { status: 'queued_render', error, errors: [...(post.errors || []), { at: ctx.now(), engine: post.attempt_engine || post.engine || null, error: L.str(error, 300) }].slice(-6) });
      return;
    }
    const tries = (post.tries || 0) + 1;
    const errors = [...(post.errors || []), { at: ctx.now(), engine: post.engine || post.planned_engine || null, error: L.str(error, 300) }].slice(-6);
    const max = post.bakeoff ? 2 : 4;
    await store.update(OFFICE, 'posts', post.id, tries < max ? { status: 'queued_render', tries, error, errors } : { status: 'failed', tries, error, errors });
    if (tries >= max && !post.bakeoff && ctx.notify) await ctx.notify('alert', `A video failed 4 times: "${L.str(post.hook, 60)}"`, `Last error: ${L.str(error, 300)}. Every backup engine was tried.`, { key: 'post-failed:' + post.id });
  }
  // Which video model the worker has loaded: the talking head (24 GB+) or the 5B clips (16 GB).
  async function workerMode(w) {
    try {
      const res = await fetchImpl(w.base + '/object_info/UNETLoader', { headers: w.auth });
      const names = JSON.stringify(await res.json());
      if (names.includes(S2V_FILE)) return 's2v';
      if (names.includes(I2V_FILE)) return 'i2v';
    } catch { /* unknown: fall back to the cheap one */ }
    return 'i2v';
  }
  async function submit(w, st, post) {
    const img = await getMedia(st.persona.image_media_id); if (!img) throw new Error('character image missing');
    const ref = await upload(w, img.buf, 'donna_ref' + extOf(img.mime), img.mime);
    if ((await workerMode(w)) === 'i2v') return submitI2V(w, st, post, ref);
    const graph = JSON.parse(fs.readFileSync(WF, 'utf8'));
    const jobs = [];
    const seed = parseInt(crypto.createHash('sha256').update('donna|' + st.persona.look).digest('hex').slice(0, 8), 16);
    for (const [i, text] of chunks(post.script).entries()) {
      const v = await speak(text, st.persona.voice);
      const audioName = await upload(w, v.buf, `donna_${post.id}_${i}${extOf(v.mime)}`, v.mime);
      const frames = Math.min(MAX_FRAMES, Math.floor(Math.max(1, Math.ceil(v.seconds)) * FPS / 4) * 4 + 1);
      const g = fill(graph, { prompt: `${st.persona.look}. ${sceneOf(post)}. Natural talking-head video, vertical, realistic, hands relaxed, eye contact.`.slice(0, 2000), negative: NEG, width: W, height: H, frames, fps: FPS, seed, ref_image: ref, audio_file: audioName });
      const res = await fetchImpl(w.base + '/prompt', { method: 'POST', headers: { ...w.auth, 'content-type': 'application/json' }, body: JSON.stringify({ prompt: g, client_id: 'donna-' + post.id }) });
      if (!res.ok) throw new Error('worker refused the job ' + res.status + ' ' + (await res.text()).slice(0, 200));
      jobs.push({ prompt_id: (await res.json()).prompt_id, seconds: v.seconds, done: false });
    }
    await store.update(OFFICE, 'posts', post.id, { status: 'rendering', mode: 's2v', jobs, submitted_at: ctx.now(), error: null });
  }
  async function submitI2V(w, st, post, ref) {
    const v = await speak(post.script, st.persona.voice);
    const voice_media_id = await putMedia(v.buf, v.mime, 'voice ' + post.id);
    const clips = Math.max(1, Math.min(6, Math.ceil(v.seconds / (I2V_FRAMES / I2V_FPS))));
    const graph = JSON.parse(fs.readFileSync(WF_I2V, 'utf8'));
    const gestures = ['talking to camera, warm smile', 'leaning in slightly, explaining with her hands', 'nodding, confident expression', 'glancing at a laptop then back to camera', 'relaxed, friendly, slight head tilt', 'pointing gently toward the camera, upbeat'];
    const jobs = [];
    for (let i = 0; i < clips; i++) {
      const g = fill(graph, { prompt: `${st.persona.look}. ${sceneOf(post)}. ${gestures[i % gestures.length]}. Vertical video, realistic, natural light, no phone in her hands.`.slice(0, 2000), negative: NEG, width: W, height: H, frames: I2V_FRAMES, fps: I2V_FPS, seed: 1000 + i, ref_image: ref });
      const res = await fetchImpl(w.base + '/prompt', { method: 'POST', headers: { ...w.auth, 'content-type': 'application/json' }, body: JSON.stringify({ prompt: g, client_id: 'donna-' + post.id }) });
      if (!res.ok) throw new Error('worker refused the job ' + res.status + ' ' + (await res.text()).slice(0, 200));
      jobs.push({ prompt_id: (await res.json()).prompt_id, done: false });
    }
    await store.update(OFFICE, 'posts', post.id, { status: 'rendering', mode: 'i2v', jobs, voice_media_id, voice_seconds: v.seconds, submitted_at: ctx.now(), error: null });
  }
  async function poll(w, post) {
    const jobs = post.jobs || []; let changed = false;
    for (const j of jobs) {
      if (j.done) continue;
      const res = await fetchImpl(`${w.base}/history/${j.prompt_id}`, { headers: w.auth }); if (!res.ok) continue;
      const h = (await res.json())[j.prompt_id]; if (!h) continue;
      if (h.status && h.status.status_str === 'error') throw new Error('render failed on the worker');
      const files = []; for (const node of Object.values(h.outputs || {})) for (const v of Object.values(node || {})) if (Array.isArray(v)) files.push(...v.filter(x => x && /\.(mp4|webm|mov)$/i.test(x.filename || '')));
      if (!files.length) continue;
      const f = files[0];
      const vr = await fetchImpl(`${w.base}/view?${new URLSearchParams({ filename: f.filename, subfolder: f.subfolder || '', type: 'output' })}`, { headers: w.auth });
      if (!vr.ok) throw new Error('could not download the render');
      j.media_id = await putMedia(Buffer.from(await vr.arrayBuffer()), 'video/mp4', `chunk of ${post.id}`); j.done = true; changed = true;
    }
    if (jobs.length && jobs.every(j => j.done)) {
      const parts = []; for (const j of jobs) parts.push((await getMedia(j.media_id)).buf);
      let final = parts.length === 1 ? parts[0] : await concat(parts);
      if (post.mode === 'i2v') final = await withVoice(final, (await getMedia(post.voice_media_id)).buf, post.voice_seconds);
      const media_id = await putMedia(await vertical(final), 'video/mp4', 'post ' + post.id);
      await store.update(OFFICE, 'posts', post.id, { status: 'ready', jobs, media_id, rendered_at: ctx.now() });
      const caption = `${post.caption}\n\n${(post.hashtags || []).map(h => '#' + h).join(' ')}`.trim();
      await queueForOwner(post, media_id, caption);
      return true;
    }
    if (changed) await store.update(OFFICE, 'posts', post.id, { jobs });
    return false;
  }
  // Join chunks with ffmpeg (bundled via ffmpeg-static). Same codec settings per chunk, so a stream copy is enough.
  function ffmpegPath() { try { return require('ffmpeg-static'); } catch { return null; } }
  // Lay the voice track over the joined clips and cut to the voice length (clips carry no audio of their own).
  async function withVoice(video, audio, seconds) {
    const bin = ffmpegPath(); if (!bin) throw new Error('ffmpeg not installed: cannot add the voice');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'donna-vo-'));
    const v = path.join(dir, 'v.mp4'), a = path.join(dir, 'a.audio'), out = path.join(dir, 'out.mp4');
    fs.writeFileSync(v, video); fs.writeFileSync(a, audio);
    await new Promise((res, rej) => execFile(bin, ['-y', '-i', v, '-i', a, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-t', String(Math.max(1, Math.ceil(seconds || 0) + 0.3)), '-movflags', '+faststart', out], { timeout: 120000 }, e => (e ? rej(new Error('adding the voice failed')) : res())));
    const buf = fs.readFileSync(out); fs.rmSync(dir, { recursive: true, force: true }); return buf;
  }
  // Owner (Dec 9): every post is a full-screen vertical 1080x1920 video (Reels, TikTok, Shorts). Engines that return a square or
  // landscape clip (OmniHuman follows the photo's shape) are cropped to 9:16 around the centre, where her face is. Already-vertical
  // clips pass through untouched. If ffmpeg is missing or fails, the original clip is kept rather than losing the post.
  const tallCache = new Map();
  async function tallImage(id) {
    if (tallCache.has(id)) return tallCache.get(id);
    const bin = ffmpegPath(); const m = bin && await getMedia(id); if (!m || !/^image\//.test(m.mime)) return id;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'donna-tall-'));
    try {
      const src = path.join(dir, 'in' + (extOf(m.mime) || '.jpg')), out = path.join(dir, 'out.jpg');
      fs.writeFileSync(src, m.buf);
      const info = await new Promise(res => execFile(bin, ['-hide_banner', '-i', src], { timeout: 30000 }, (e, so, se) => res(String(se || ''))));
      const d = /Video:.*?\b(\d{2,5})x(\d{2,5})\b/.exec(info);
      if (d && Math.abs(+d[1] / +d[2] - 9 / 16) < 0.02 && +d[1] >= 720) { tallCache.set(id, id); return id; }
      await new Promise((res, rej) => execFile(bin, ['-y', '-i', src, '-vf', 'scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920', '-q:v', '2', out], { timeout: 60000 }, e => (e ? rej(e) : res())));
      const nid = await putMedia(fs.readFileSync(out), 'image/jpeg', 'tall ' + id);
      tallCache.set(id, nid); return nid;
    } catch { return id; } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  ctx.studioVertical = (buf, info) => vertical(buf, info);   // for tests
  async function vertical(buf, info = {}) {
    const bin = ffmpegPath(); if (!bin || !buf) { info.format = 'unchecked (no ffmpeg)'; return buf; }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'donna-916-'));
    const v = path.join(dir, 'v.mp4'), out = path.join(dir, 'out.mp4');
    try {
      fs.writeFileSync(v, buf);
      const probe = await new Promise(res => execFile(bin, ['-hide_banner', '-i', v], { timeout: 30000 }, (e, so, se) => res(String(se || ''))));
      const m = /Video:.*?\b(\d{2,5})x(\d{2,5})\b/.exec(probe);
      if (!m) { info.format = 'unknown size'; return buf; }
      const w = +m[1], h = +m[2];
      if (Math.abs(w / h - 9 / 16) < 0.02) { info.format = `${w}x${h} (already 9:16)`; return buf; }
      await new Promise((res, rej) => execFile(bin, ['-y', '-i', v, '-vf', 'scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920,setsar=1', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-movflags', '+faststart', out], { timeout: 180000 }, e => (e ? rej(e) : res())));
      info.format = `${w}x${h} -> 1080x1920`;
      return fs.readFileSync(out);
    } catch (e) { info.format = 'kept original: ' + L.str(e && e.message, 120); return buf; } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  async function concat(parts) {
    const bin = ffmpegPath(); if (!bin) throw new Error('ffmpeg not installed: cannot join video chunks');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'donna-cat-'));
    const list = parts.map((b, i) => { const f = path.join(dir, `p${i}.mp4`); fs.writeFileSync(f, b); return `file '${f}'`; }).join('\n');
    fs.writeFileSync(path.join(dir, 'list.txt'), list);
    const out = path.join(dir, 'out.mp4');
    await new Promise((res, rej) => execFile(bin, ['-y', '-f', 'concat', '-safe', '0', '-i', path.join(dir, 'list.txt'), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', out], { timeout: 120000 }, e => (e ? rej(new Error('joining chunks failed')) : res())));
    const buf = fs.readFileSync(out); fs.rmSync(dir, { recursive: true, force: true }); return buf;
  }

  // ---- publishing (called by the office when a content_post is approved) -------------------------------------------
  const G = 'https://graph.facebook.com/v21.0';
  async function j(res) { const t = await res.text(); let b; try { b = JSON.parse(t); } catch { b = { raw: t.slice(0, 200) }; } if (!res.ok) { const d = Array.isArray(b.detail) ? b.detail.map(x => (x && (x.msg || x.message)) || '').filter(Boolean).join('; ') : (typeof b.detail === 'string' ? b.detail : ''); throw new Error(L.str(((b.error && (b.error.message || b.error)) || d || b.message || '') ? `HTTP ${res.status}: ${(b.error && (b.error.message || b.error)) || d || b.message}` : ('HTTP ' + res.status), 300)); } return b; }
  const PUB = {
    async facebook(c, url, caption) { const b = await j(await fetchImpl(`${G}/${c.page_id}/videos`, { method: 'POST', body: new URLSearchParams({ file_url: url, description: caption, access_token: c.page_token }) })); return b.id; },
    async instagram(c, url, caption) {
      const m = await j(await fetchImpl(`${G}/${c.ig_user_id}/media`, { method: 'POST', body: new URLSearchParams({ media_type: 'REELS', video_url: url, caption, access_token: c.page_token }) }));
      for (let i = 0; i < 40; i++) {
        const s = await j(await fetchImpl(`${G}/${m.id}?fields=status_code&access_token=${encodeURIComponent(c.page_token)}`));
        if (s.status_code === 'FINISHED') break; if (s.status_code === 'ERROR') throw new Error('Instagram could not process the video');
        await new Promise(r => setTimeout(r, ctx.env.NODE_ENV === 'test' ? 1 : 3000));
      }
      return (await j(await fetchImpl(`${G}/${c.ig_user_id}/media_publish`, { method: 'POST', body: new URLSearchParams({ creation_id: m.id, access_token: c.page_token }) }))).id;
    },
    async youtube(c, url, caption, post, buf) {
      const tok = await j(await fetchImpl('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({ client_id: c.client_id, client_secret: c.client_secret, refresh_token: c.refresh_token, grant_type: 'refresh_token' }) }));
      const meta = { snippet: { title: `${post.hook} #Shorts`.slice(0, 100), description: caption.slice(0, 4900), tags: (post.hashtags || []).slice(0, 10), categoryId: '22' }, status: { privacyStatus: 'public', selfDeclaredMadeForKids: false, containsSyntheticMedia: true } };
      const bnd = 'donna' + crypto.randomBytes(8).toString('hex');
      const body = Buffer.concat([Buffer.from(`--${bnd}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${bnd}\r\nContent-Type: video/mp4\r\n\r\n`), buf, Buffer.from(`\r\n--${bnd}--`)]);
      return (await j(await fetchImpl('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=multipart&part=snippet,status', { method: 'POST', headers: { authorization: 'Bearer ' + tok.access_token, 'content-type': `multipart/related; boundary=${bnd}` }, body }))).id;
    },
    async tiktok(c, url, caption) {
      // Access tokens last a day: refresh with the stored refresh token first (Connect stores both).
      if (c.refresh_token && c.client_key && c.client_secret && (!c.expires_at || Date.parse(c.expires_at) - Date.parse(ctx.now()) < 3600e3)) {
        const t = await j(await fetchImpl('https://open.tiktokapis.com/v2/oauth/token/', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_key: c.client_key, client_secret: c.client_secret, grant_type: 'refresh_token', refresh_token: c.refresh_token }) }));
        await ctx.integrations.save(OFFICE, 'tiktok', { expires_at: new Date(Date.parse(ctx.now()) + (t.expires_in || 86400) * 1000).toISOString() }, { access_token: t.access_token, refresh_token: t.refresh_token || c.refresh_token });
        c = { ...c, access_token: t.access_token };
      }
      const b = await j(await fetchImpl('https://open.tiktokapis.com/v2/post/publish/video/init/', { method: 'POST', headers: { authorization: 'Bearer ' + c.access_token, 'content-type': 'application/json; charset=UTF-8' },
        body: JSON.stringify({ post_info: { title: caption.slice(0, 2200), privacy_level: c.privacy || 'SELF_ONLY', is_aigc: true, disable_comment: false }, source_info: { source: 'PULL_FROM_URL', video_url: url } }) }));
      return (b.data || {}).publish_id;
    },
  };
  const NEEDS = { facebook: ['meta', ['page_id', 'page_token']], instagram: ['meta', ['ig_user_id', 'page_token']], youtube: ['youtube', ['client_id', 'client_secret', 'refresh_token']], tiktok: ['tiktok', ['access_token']] };
  async function connectedPlatforms() {
    const out = {};
    for (const [pl, [integ, keys]] of Object.entries(NEEDS)) { const c = await ctx.integrations.creds(OFFICE, integ); out[pl] = keys.every(k => c[k]) ? c : null; }
    return out;
  }
  // Platforms the owner posts by hand for now (Dec 13 2026: YouTube and TikTok keep API uploads private until each approves
  // the app). An approved video comes to his Telegram once, ready to share, with the caption as its own message to copy.
  async function handOff(post, a, platforms) {
    if (!platforms.length || post.handoff_at || !ctx.officeTelegram) return false;
    const names = platforms.map(p => ({ youtube: 'YouTube Shorts', tiktok: 'TikTok', instagram: 'Instagram', facebook: 'Facebook' }[p] || p)).join(' and ');
    const v = await ctx.officeTelegram('sendVideo', { video: publicUrl(a.meta.media_id || post.media_id, 7 * 86400), caption: `Approved. Post this on ${names}: save or share it, then paste the caption below.`, supports_streaming: true });
    if (!v.ok) return false;
    await ctx.officeTelegram('sendMessage', { text: a.body || post.caption || '' });
    await store.update(OFFICE, 'posts', post.id, { handoff_at: ctx.now(), handoff: platforms });
    return true;
  }
  ctx.publishContent = async (a) => {
    const post = await store.get(OFFICE, 'posts', a.meta && a.meta.post_id); if (!post) return { ok: false, error: 'post not found' };
    const st = await settings(); const conn = await connectedPlatforms();
    const manual = (st.content.manual || ['youtube', 'tiktok']).filter(p => (st.content.platforms || PLATFORMS).includes(p));
    const handed = await handOff(post, a, manual);
    const targets = (st.content.platforms || PLATFORMS).filter(p => conn[p] && !manual.includes(p));
    if (!targets.length) return { ok: false, not_connected: true, handed_off: handed || !!post.handoff_at, error: 'No social accounts connected yet for automatic posting (Instagram/Facebook).' };
    const media = await getMedia(a.meta.media_id || post.media_id); if (!media) return { ok: false, error: 'video file missing' };
    const url = publicUrl(a.meta.media_id || post.media_id);
    const published = {}, errors = {};
    for (const p of targets) { try { published[p] = await PUB[p](conn[p], url, a.body, post, media.buf); } catch (e) { errors[p] = e.message; } }
    await store.update(OFFICE, 'posts', post.id, { status: Object.keys(published).length ? 'published' : 'failed', published, publish_errors: errors, published_at: ctx.now(), caption_final: a.body });
    if (!Object.keys(published).length) return { ok: false, error: 'every platform refused: ' + JSON.stringify(errors).slice(0, 300) };
    return { ok: true, published, partial: Object.keys(errors).length ? 'some platforms failed: ' + JSON.stringify(errors).slice(0, 300) : null };
  };

  // ---- learning: pull each post's numbers, find what works, teach the writer ------------------------------------------
  async function num(x) { return L.num(x, 0); }
  async function fetchMetrics(post) {
    const pub = post.published || {}; const out = {};
    const meta = await ctx.integrations.creds(OFFICE, 'meta');
    const v = (arr, name) => { const r = (arr || []).find(x => x.name === name); return r && r.values && r.values[0] ? L.num(r.values[0].value, 0) : 0; };
    if (pub.instagram && meta.page_token) try {
      const m = await j(await fetchImpl(`${G}/${pub.instagram}?fields=like_count,comments_count&access_token=${encodeURIComponent(meta.page_token)}`));
      const ins = await j(await fetchImpl(`${G}/${pub.instagram}/insights?metric=views,reach,saved,shares&access_token=${encodeURIComponent(meta.page_token)}`));
      out.instagram = { views: v(ins.data, 'views'), reach: v(ins.data, 'reach'), likes: L.num(m.like_count, 0), comments: L.num(m.comments_count, 0), shares: v(ins.data, 'shares'), saves: v(ins.data, 'saved') };
    } catch (e) { out.instagram = { error: e.message.slice(0, 120) }; }
    if (pub.facebook && meta.page_token) try {
      const ins = await j(await fetchImpl(`${G}/${pub.facebook}/video_insights?metric=total_video_views,total_video_avg_time_watched&access_token=${encodeURIComponent(meta.page_token)}`));
      out.facebook = { views: v(ins.data, 'total_video_views'), avg_watch_ms: v(ins.data, 'total_video_avg_time_watched') };
    } catch (e) { out.facebook = { error: e.message.slice(0, 120) }; }
    const yt = await ctx.integrations.creds(OFFICE, 'youtube');
    if (pub.youtube && yt.refresh_token) try {
      const tok = await j(await fetchImpl('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({ client_id: yt.client_id, client_secret: yt.client_secret, refresh_token: yt.refresh_token, grant_type: 'refresh_token' }) }));
      const r = await j(await fetchImpl(`https://www.googleapis.com/youtube/v3/videos?part=statistics&id=${encodeURIComponent(pub.youtube)}`, { headers: { authorization: 'Bearer ' + tok.access_token } }));
      const s = ((r.items || [])[0] || {}).statistics || {};
      out.youtube = { views: L.num(s.viewCount, 0), likes: L.num(s.likeCount, 0), comments: L.num(s.commentCount, 0) };
    } catch (e) { out.youtube = { error: e.message.slice(0, 120) }; }
    const tt = await ctx.integrations.creds(OFFICE, 'tiktok');
    if (pub.tiktok && tt.access_token) try {
      const h = { authorization: 'Bearer ' + tt.access_token, 'content-type': 'application/json; charset=UTF-8' };
      let vid = post.tiktok_video_id;
      if (!vid) { const s = await j(await fetchImpl('https://open.tiktokapis.com/v2/post/publish/status/fetch/', { method: 'POST', headers: h, body: JSON.stringify({ publish_id: pub.tiktok }) })); vid = (((s.data || {}).publicaly_available_post_id) || [])[0]; if (vid) await store.update(OFFICE, 'posts', post.id, { tiktok_video_id: String(vid) }); }
      if (vid) { const q = await j(await fetchImpl('https://open.tiktokapis.com/v2/video/query/?fields=id,view_count,like_count,comment_count,share_count', { method: 'POST', headers: h, body: JSON.stringify({ filters: { video_ids: [String(vid)] } }) })); const x = ((q.data || {}).videos || [])[0] || {}; out.tiktok = { views: L.num(x.view_count, 0), likes: L.num(x.like_count, 0), comments: L.num(x.comment_count, 0), shares: L.num(x.share_count, 0) }; }
    } catch (e) { out.tiktok = { error: e.message.slice(0, 120) }; }
    const tot = { views: 0, likes: 0, comments: 0, shares: 0, saves: 0 };
    for (const m of Object.values(out)) if (!m.error) for (const k of Object.keys(tot)) tot[k] += m[k] || 0;
    tot.score = tot.views + 5 * (tot.likes + tot.comments + tot.shares + tot.saves);
    return { by_platform: out, total: tot };
  }
  function groupBy(posts, key) {
    const g = {};
    for (const p of posts) { const k = (typeof key === 'function' ? key(p) : p[key]) || 'unknown'; const x = g[k] = g[k] || { n: 0, views: 0, score: 0 }; x.n++; x.views += p.metrics.total.views; x.score += p.metrics.total.score; }
    return Object.entries(g).map(([k, x]) => ({ group: k, videos: x.n, avg_views: Math.round(x.views / x.n), avg_score: Math.round(x.score / x.n) })).sort((a, b) => b.avg_score - a.avg_score);
  }
  async function analyze() {
    const now = Date.parse(ctx.now());
    const published = (await store.find(OFFICE, 'posts', { status: 'published' }, { limit: 2000 })).filter(p => p.published_at);
    let synced = 0;
    for (const p of published) {
      const age = (now - Date.parse(p.published_at)) / 3600e3;
      if (age < 20 || age > 24 * 30) continue;
      const due = [24, 72, 168].find(h => age >= h && !(p.metrics_at || {})[h]);
      if (!due && p.metrics) continue;
      const m = await fetchMetrics(p);
      await store.insert(OFFICE, 'post_metrics', { post_id: p.id, age_h: Math.round(age), ...m });
      await store.update(OFFICE, 'posts', p.id, { metrics: m, metrics_at: { ...(p.metrics_at || {}), [due || Math.round(age)]: ctx.now() } });
      synced++;
    }
    const measured = (await store.find(OFFICE, 'posts', { status: 'published' }, { limit: 2000 })).filter(p => p.metrics && p.metrics.total);
    if (measured.length < 4) return { synced, measured: measured.length, note: 'need at least 4 measured videos before drawing conclusions' };
    const hourOf = p => { const h = +L.localParts(p.published_at).hm.slice(0, 2); return h < 11 ? 'morning' : h < 16 ? 'afternoon' : 'evening'; };
    const groups = { engine: groupBy(measured, 'engine'), pillar: groupBy(measured, 'pillar'), hook_type: groupBy(measured, 'hook_type'), length: groupBy(measured, p => (p.words || 0) <= 30 ? 'short' : (p.words || 0) <= 45 ? 'medium' : 'long'), time: groupBy(measured, hourOf) };
    const top = measured.slice().sort((a, b) => b.metrics.total.score - a.metrics.total.score);
    const res = await ctx.officeThink('analyst', 'You are Donna\'s content analyst. Find what actually drives views and engagement for her videos. Be concrete, use only the numbers given, say when a sample is too small (fewer than 3 videos in a group). Write 3-6 short lessons the script writer must follow next, and one line on the engine mix (is the expensive engine worth it vs the cheap one?).',
      `Groups (avg per video):\n${JSON.stringify(groups)}\nBest 3: ${JSON.stringify(top.slice(0, 3).map(p => ({ hook: p.hook, hook_type: p.hook_type, pillar: p.pillar, engine: p.engine, views: p.metrics.total.views })))}\nWorst 3: ${JSON.stringify(top.slice(-3).map(p => ({ hook: p.hook, hook_type: p.hook_type, pillar: p.pillar, engine: p.engine, views: p.metrics.total.views })))}\nReturn ONLY JSON: {"lessons":["..."],"engine_mix":"..."}`, 900);
    let lessons = [], mix = '';
    if (res.ok) { const m = res.text.match(/\{[\s\S]*\}/); try { const o = JSON.parse(m ? m[0] : '{}'); lessons = (o.lessons || []).map(x => L.str(x, 300)).filter(Boolean).slice(0, 6); mix = L.str(o.engine_mix, 300) || ''; } catch { /* keep the numbers */ } }
    for (const l of lessons) await ctx.officeRemember('lesson', 'Content lesson: ' + l, { topic: 'content', source: 'analyst' });
    const ins = await store.insert(OFFICE, 'content_insights', { day: ctx.now().slice(0, 10), measured: measured.length, groups, lessons, engine_mix: mix, best: top.slice(0, 3).map(p => p.id) });
    return { synced, measured: measured.length, lessons: lessons.length, insight_id: ins.id };
  }

  // ---- endpoints ------------------------------------------------------------------------------------------------
  r.get('/admin/studio/insights', async () => {
    const [last] = await store.find(OFFICE, 'content_insights', {}, { limit: 1 });
    const st = await settings();
    return { latest: last || null, warmup_until: st.content.warmup_until, spent_month_cents: await contentSpentMonth(), monthly_cents: L.num(st.content.monthly_cents, 25000) };
  }, 'admin');
  r.get('/admin/studio', async () => {
    const st = await settings(); const posts = await store.find(OFFICE, 'posts', {}, { limit: 500 });
    const conn = await connectedPlatforms();
    const voiceOk = st.persona.voice.provider === 'elevenlabs' ? !!(await ctx.integrations.connected(OFFICE, 'elevenlabs')) : true;
    const w = await worker(); const health = await workerHealth();
    return { ...st, engines: Object.fromEntries(Object.keys(ENGINES).map(k => { const e = engineFor(st, k); return [k, { label: e.label, cents_per_sec: e.cents_per_sec, sync_cents_per_sec: e.sync_cents_per_sec || 0, model: e.model || null, fallbacks: ((st.content.fallbacks || {})[k]) || FALLBACK[k] || [] }]; })), fal: { connected: !!(await falKey()) }, higgsfield: { connected: !!(await hfCreds()) }, scenes: { connected: !!(await ark()), cents_per_image: sceneCents() }, budget: { monthly_cents: L.num(st.content.monthly_cents, 25000), spent_month_cents: await contentSpentMonth() }, premium: { connected: !!(await heygen()), spent_today_cents: await premiumSpentToday(), cents_per_min: hgCentsPerMin() }, worker: { ...health, mode: w && health.up ? await workerMode(w) : null }, voice_ready: voiceOk, platforms: Object.fromEntries(PLATFORMS.map(p => [p, !!conn[p]])), ffmpeg: !!ffmpegPath(),
      counts: ['queued_render', 'rendering', 'waiting_approval', 'published', 'failed'].reduce((m, s) => ({ ...m, [s]: posts.filter(x => x.status === s).length }), {}) };
  }, 'admin');
  r.patch('/admin/studio/settings', async ({ body }) => {
    const cur = await settings(); const patch = {};
    if (body.content) {
      const c = { ...cur.content, ...L.pick(body.content, ['posts_per_day', 'platforms', 'pillars', 'tone', 'seconds', 'renderer', 'premium_daily_cents', 'monthly_cents']) };
      c.monthly_cents = Math.max(0, L.money(c.monthly_cents));
      c.renderer = c.renderer === 'gpu' ? 'gpu' : 'auto'; c.premium_daily_cents = Math.max(0, L.money(c.premium_daily_cents));
      if (body.content.engine) c.engine = ENGINES[body.content.engine] ? body.content.engine : (cur.content.engine || 'hero_veo');
      if (Array.isArray(body.content.manual)) c.manual = body.content.manual.filter(p => PLATFORMS.includes(p));   // posted by hand until the platform approves the app
      if (body.content.engage && typeof body.content.engage === 'object') c.engage = { ...(cur.content.engage || {}), ...L.pick(body.content.engage, ['on', 'keyword', 'promise', 'daily_dms', 'public_reply']) };
      if (Array.isArray(body.content.mix)) c.mix = body.content.mix.filter(m => m && ENGINES[m.engine]).slice(0, 6).map(m => (m.every_days ? { engine: m.engine, every_days: Math.max(1, Math.min(14, L.num(m.every_days, 2))) } : { engine: m.engine, per_day: Math.max(0, Math.min(6, L.num(m.per_day, 1))) }));
      if (body.content.engine_overrides && typeof body.content.engine_overrides === 'object') c.engine_overrides = Object.fromEntries(Object.entries(body.content.engine_overrides).filter(([k, v]) => ENGINES[k] && v && typeof v === 'object').map(([k, v]) => [k, Object.fromEntries(Object.entries({ label: L.str(v.label, 80), model: /^[a-z0-9-]+\/[a-z0-9./_-]+$/i.test(String(v.model || '')) ? v.model : null, sync_model: /^[a-z0-9-]+\/[a-z0-9./_-]+$/i.test(String(v.sync_model || '')) ? v.sync_model : null, cents_per_sec: v.cents_per_sec !== undefined && v.cents_per_sec !== '' ? Math.max(0, Math.min(500, Number(v.cents_per_sec) || 0)) : null, sync_cents_per_sec: v.sync_cents_per_sec !== undefined && v.sync_cents_per_sec !== '' ? Math.max(0, Math.min(500, Number(v.sync_cents_per_sec) || 0)) : null }).filter(([, x]) => x !== null && x !== ''))]));
      if (body.content.fallbacks && typeof body.content.fallbacks === 'object') c.fallbacks = Object.fromEntries(Object.entries(body.content.fallbacks).filter(([k, v]) => ENGINES[k] && Array.isArray(v)).map(([k, v]) => [k, v.filter(n => ENGINES[n] && !ENGINES[n].own_voice && n !== k).slice(0, 4)]));
      if (body.content.engine_models && typeof body.content.engine_models === 'object') c.engine_models = Object.fromEntries(Object.entries(body.content.engine_models).filter(([k, v]) => ENGINES[k] && /^[a-z0-9-]+\/[a-z0-9./_-]+$/i.test(String(v))));
      c.posts_per_day = Math.max(0, Math.min(6, L.num(c.posts_per_day, 2))); c.seconds = Math.max(6, Math.min(30, L.num(c.seconds, 15)));
      c.platforms = (c.platforms || []).filter(p => PLATFORMS.includes(p)); c.pillars = (c.pillars || []).map(x => L.str(x, 120)).filter(Boolean).slice(0, 12); c.tone = L.str(c.tone, 200);
      patch.content = c;
    }
    if (body.persona) patch.persona = { ...cur.persona, ...L.pick(body.persona, ['name', 'look', 'character']), voice: cur.persona.voice };
    await save(patch); return settings();
  }, 'admin');
  r.post('/admin/studio/persona/image', async ({ body }) => {
    L.need(body, 'data_base64');
    const mime = ['image/png', 'image/jpeg', 'image/webp'].includes(body.mime) ? body.mime : 'image/png';
    const buf = Buffer.from(String(body.data_base64).replace(/^data:[^,]+,/, ''), 'base64');
    if (buf.length < 1000 || buf.length > 12e6) throw L.bad('image must be between 1 KB and 12 MB');
    const id = await putMedia(buf, mime, 'Donna character');
    const cur = await settings();
    const base = body.replace ? [id] : [...new Set([...(cur.persona.base_media_ids || (cur.persona.image_media_id ? [cur.persona.image_media_id] : [])), id])].slice(-8);
    await save({ persona: { ...cur.persona, image_media_id: cur.persona.image_media_id && !body.replace ? cur.persona.image_media_id : id, base_media_ids: base } });
    await ctx.officeRemember('fact', `Donna's character image was set on ${ctx.now().slice(0, 10)} (media ${id}).`, { topic: 'content', source: 'owner' });
    return { image_media_id: id, base_media_ids: base };
  }, 'admin');
  // The owner's chosen character photo(s) shipped with the app (studio/seed/*.jpg): one click makes them her base photos.
  r.post('/admin/studio/persona/seed', async () => {
    const dir = path.join(__dirname, '..', '..', 'studio', 'seed');
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => /\.(jpe?g|png|webp)$/i.test(f)).sort() : [];
    if (!files.length) throw L.notFound('no seed photos in the app');
    const ids = [];
    for (const f of files) ids.push(await putMedia(fs.readFileSync(path.join(dir, f)), /\.png$/i.test(f) ? 'image/png' : /\.webp$/i.test(f) ? 'image/webp' : 'image/jpeg', 'Donna character'));
    const cur = await settings();
    await save({ persona: { ...cur.persona, image_media_id: ids[0], base_media_ids: ids } });
    await ctx.officeRemember('fact', `Donna's character photo was set from the owner's chosen image on ${ctx.now().slice(0, 10)}.`, { topic: 'content', source: 'owner' });
    return { image_media_id: ids[0], base_media_ids: ids };
  }, 'admin');
  r.post('/admin/studio/persona/base/remove', async ({ body }) => {
    const cur = await settings(); const base = (cur.persona.base_media_ids || []).filter(x => x !== body.media_id);
    await save({ persona: { ...cur.persona, base_media_ids: base, image_media_id: base.includes(cur.persona.image_media_id) ? cur.persona.image_media_id : (base[0] || null) } });
    return settings();
  }, 'admin');
  // Voice options from ElevenLabs voice design: three previews to listen to, the owner picks one.
  r.post('/admin/studio/voices/design', async ({ body }) => {
    const c = await ctx.integrations.connected(OFFICE, 'elevenlabs'); if (!c) throw new L.HttpError(503, 'Connect ElevenLabs first (ELEVENLABS_API_KEY)');
    const st = await settings();
    const desc = L.str(body.description, 1000) || 'Confident, warm, polished woman in her early 30s, North American accent, clear and friendly, sounds like a sharp executive assistant, natural not robotic';
    const text = `Hi, I'm ${st.persona.name}. I run the front desk for businesses like yours, so every call gets answered, even at two in the morning. Honestly? Most owners have no idea how many customers they lose to voicemail. Let me show you how we fix that.`;
    // newest voice-design model first (more natural, real breaths and pauses), older one as a fallback
    let out;
    for (const model_id of ['eleven_ttv_v3', 'eleven_multilingual_ttv_v2']) {
      try { out = await j(await fetchImpl('https://api.elevenlabs.io/v1/text-to-voice/design', { method: 'POST', headers: { 'xi-api-key': c.api_key, 'content-type': 'application/json' }, body: JSON.stringify({ voice_description: desc, text, model_id }) })); break; }
      catch (e) { if (model_id === 'eleven_multilingual_ttv_v2') throw e; }
    }
    const options = [];
    for (const pv of (out.previews || []).slice(0, 3)) options.push(await store.insert(OFFICE, 'voice_options', { generated_voice_id: pv.generated_voice_id, description: desc, media_id: await putMedia(Buffer.from(pv.audio_base_64, 'base64'), 'audio/mpeg', 'voice preview') }));
    return options;
  }, 'admin');
  r.get('/admin/studio/voices', async () => store.find(OFFICE, 'voice_options', {}, { limit: 30 }), 'admin');
  // Use a voice already saved in the owner's ElevenLabs account, by its name (e.g. "DONNA").
  r.post('/admin/studio/voices/use', async ({ body }) => {
    L.need(body, 'name');
    const c = await ctx.integrations.connected(OFFICE, 'elevenlabs'); if (!c) throw new L.HttpError(503, 'Connect ElevenLabs first');
    const list = await j(await fetchImpl('https://api.elevenlabs.io/v1/voices', { headers: { 'xi-api-key': c.api_key } }));
    const want = String(body.name).trim().toLowerCase();
    const v = (list.voices || []).find(x => String(x.name).trim().toLowerCase() === want) || (list.voices || []).find(x => String(x.name).toLowerCase().includes(want));
    if (!v) throw L.notFound(`no voice called "${body.name}" in your ElevenLabs account`);
    const st = await settings();
    await save({ persona: { ...st.persona, voice: { provider: 'elevenlabs', voice_id: v.voice_id, name: v.name } } });
    await ctx.officeRemember('fact', `Donna's voice is the owner's ElevenLabs voice "${v.name}" (set ${ctx.now().slice(0, 10)}).`, { topic: 'content', source: 'owner' });
    return { voice_id: v.voice_id, name: v.name };
  }, 'admin');
  r.post('/admin/studio/voices/choose', async ({ body }) => {
    const st = await settings();
    if (body.kokoro) { await save({ persona: { ...st.persona, voice: { provider: 'kokoro', voice_id: L.str(body.kokoro, 40) } } }); return settings(); }
    L.need(body, 'option_id');
    const opt = await store.get(OFFICE, 'voice_options', body.option_id); if (!opt) throw L.notFound('voice option not found');
    const c = await ctx.integrations.connected(OFFICE, 'elevenlabs'); if (!c) throw new L.HttpError(503, 'Connect ElevenLabs first');
    const v = await j(await fetchImpl('https://api.elevenlabs.io/v1/text-to-voice', { method: 'POST', headers: { 'xi-api-key': c.api_key, 'content-type': 'application/json' }, body: JSON.stringify({ voice_name: `${st.persona.name} (Donna.AI)`, voice_description: opt.description, generated_voice_id: opt.generated_voice_id }) }));
    await save({ persona: { ...st.persona, voice: { provider: 'elevenlabs', voice_id: v.voice_id } } });
    await ctx.officeRemember('fact', `Donna's voice was chosen on ${ctx.now().slice(0, 10)} (ElevenLabs voice ${v.voice_id}).`, { topic: 'content', source: 'owner' });
    return settings();
  }, 'admin');
  // Side-by-side test: the same script rendered by each engine, so the owner picks with his own eyes.
  r.post('/admin/studio/bakeoff', async ({ body }) => {
    const st = await settings();
    const haveFal = !!(await falKey()), haveHf = !!(await hfCreds()), haveHg = !!(await heygen());
    if (!haveFal && !haveHf && !haveHg) throw new L.HttpError(503, 'Connect fal.ai (FAL_KEY), HeyGen (HEYGEN_API_KEY) or Higgsfield (HF_CREDENTIALS) first');
    if (!st.persona.image_media_id) throw L.bad('upload her character image first');
    // consistent voice is a must (owner, Dec 8): engines that invent their own voice only run when asked for by name
    const engines = (body.engines && body.engines.length ? body.engines : Object.keys(ENGINES).filter(k => !ENGINES[k].own_voice)).filter(e => ENGINES[e] && (ENGINES[e].provider === 'higgsfield' ? haveHf : ENGINES[e].provider === 'heygen' ? haveHg : haveFal));
    const script = L.str(body.script, 400) || "Your phone rang at nine last night. Nobody picked up. That customer booked with someone else. I'm Donna, and I answer every call, day or night.";
    const made = [];
    for (const e of engines) made.push(await store.insert(OFFICE, 'posts', { hook: 'Engine test: ' + ENGINES[e].label, script, caption: '', hashtags: [], scene: 'modern office', engine: e, bakeoff: true, status: 'queued_render', day: ctx.now().slice(0, 10), tries: 0 }));
    return { queued: made.map(p => ({ id: p.id, engine: p.engine })) };
  }, 'admin');
  r.get('/admin/studio/posts', async ({ query }) => store.find(OFFICE, 'posts', query.status ? { status: query.status } : {}, { limit: 200 }), 'admin');
  r.post('/admin/studio/posts', async ({ body }) => writePosts(Math.max(1, Math.min(5, L.num(body.count, 1))), L.str(body.idea, 300)), 'admin');
  r.post('/admin/studio/posts/:id/retry', async ({ params }) => { const p = await store.update(OFFICE, 'posts', params.id, { status: 'queued_render', tries: 0, error: null, jobs: [] }); if (!p) throw L.notFound(); return p; }, 'admin');
  r.get('/admin/media/:id', async ({ params }) => { const m = await getMedia(params.id); if (!m) throw L.notFound('media not found'); return { __raw: true, body: m.buf, headers: { 'content-type': m.mime } }; }, 'admin');
  // Signed, expiring links so Meta/TikTok can pull the video. Nothing else is public.
  r.get('/public/media/:id', async ({ params, query }) => {
    const e = +query.e; const want = crypto.createHmac('sha256', signKey()).update(`media:${params.id}:${e}`).digest('hex').slice(0, 32);
    if (!e || e < Date.parse(ctx.now()) / 1000 || !L.eq(want, String(query.s || ''))) throw new L.HttpError(403, 'link expired or invalid');
    const m = await getMedia(params.id); if (!m) throw L.notFound();
    return { __raw: true, body: m.buf, headers: { 'content-type': m.mime } };
  }, 'public');

  // ---- Instagram engagement bot (Dec 13 2026) ---------------------------------------------------------------------------
  // Every 10 minutes: new comments on her Reels from the last 7 days. Each person who comments gets one private reply (Instagram's
  // comment-to-DM; only people who interacted can be messaged), up to engage.daily_dms a day. Keyword comments also get a short
  // public reply. Her own comments and anyone already messaged for that post are skipped. Off switch: content.engage.on.
  let lastEngage = 0;
  async function engage() {
    const st = await settings(); const e = st.content.engage || {};
    if (!e.on) return { skipped: 'off' };
    const c = await ctx.integrations.creds(OFFICE, 'meta');
    if (!c || !c.page_token || !c.ig_user_id) return { skipped: 'Instagram not connected' };
    const office = await ctx.officeSettings(); const link = (office.booking && office.booking.link) || '';
    const today = ctx.now().slice(0, 10);
    let sentToday = (await store.find(OFFICE, 'ig_engaged', { day: today }, { limit: 1000 })).length;
    const since = Date.parse(ctx.now()) - 7 * 864e5;
    const posts = (await store.find(OFFICE, 'posts', { status: 'published' }, { limit: 100 })).filter(p => p.published && p.published.instagram && Date.parse(p.published_at || p.updated_at || 0) > since);
    let dms = 0, replies = 0;
    const tok = encodeURIComponent(c.page_token);
    for (const p of posts) {
      let list; try { list = await j(await fetchImpl(`${G}/${p.published.instagram}/comments?fields=id,text,username,from&limit=50&access_token=${tok}`)); } catch { continue; }
      for (const cm of list.data || []) {
        if (sentToday >= (e.daily_dms || 40)) return { dms, replies, capped: true };
        const who = (cm.from && cm.from.id) || cm.username || '';
        if (!cm.id || (cm.from && cm.from.id === c.ig_user_id)) continue;
        if ((await store.find(OFFICE, 'ig_engaged', { comment_id: cm.id })).length) continue;
        if ((await store.find(OFFICE, 'ig_engaged', { post_id: p.id, who })).length) { await store.insert(OFFICE, 'ig_engaged', { comment_id: cm.id, post_id: p.id, who, day: today, skipped: 'already messaged' }); continue; }
        const asked = new RegExp(`\\b${String(e.keyword || 'DONNA').replace(/[^A-Za-z0-9]/g, '')}\\b`, 'i').test(cm.text || '');
        const hi = cm.username ? `Hey @${cm.username}!` : 'Hey!';
        const text = asked
          ? `${hi} Donna here 👋 As promised, ${e.promise}: tell me your business name and website and I'll run it for you.${link ? ` Or grab a free 20-min call: ${link}` : ''}`
          : `${hi} Donna here 👋 Thanks for the comment! We make sure local businesses never miss a call or a lead again. Want ${e.promise}? Reply with your business website.${link ? ` Or book a free 20-min call: ${link}` : ''}`;
        let ok = false;
        try { await j(await fetchImpl(`${G}/${c.page_id || c.ig_user_id}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ recipient: { comment_id: cm.id }, message: { text }, access_token: c.page_token }) })); ok = true; dms++; sentToday++; } catch (err) { await store.insert(OFFICE, 'ig_engaged', { comment_id: cm.id, post_id: p.id, who, day: today, error: L.str(err.message, 200) }); continue; }
        if (asked && e.public_reply) { try { await j(await fetchImpl(`${G}/${cm.id}/replies`, { method: 'POST', body: new URLSearchParams({ message: e.public_reply, access_token: c.page_token }) })); replies++; } catch { /* the DM matters, the public reply is a bonus */ } }
        await store.insert(OFFICE, 'ig_engaged', { comment_id: cm.id, post_id: p.id, who, username: cm.username || null, day: today, keyword: asked, dm: ok, text: L.str(cm.text, 300) });
      }
    }
    return { dms, replies };
  }
  // Replies in her DMs: someone sends their website -> they become an Instagram lead, Donna builds their Leak Report and DMs the link,
  // and the owner is pinged. Only answers people inside Instagram's 24-hour window (they just messaged), once per message.
  async function dmReplies() {
    const c = await ctx.integrations.creds(OFFICE, 'meta');
    if (!c || !c.page_token || !c.page_id) return { skipped: 'Instagram messaging not connected' };
    const tok = encodeURIComponent(c.page_token);
    let convs; try { convs = await j(await fetchImpl(`${G}/${c.page_id}/conversations?platform=instagram&fields=messages.limit(3){id,message,from,created_time}&limit=25&access_token=${tok}`)); } catch (err) { return { error: err.message }; }
    let leads = 0;
    for (const cv of convs.data || []) {
      const msgs = ((cv.messages || {}).data || []); const m = msgs[0];
      if (!m || !m.from || m.from.id === c.ig_user_id || m.from.id === c.page_id) continue;
      if (Date.parse(ctx.now()) - Date.parse(m.created_time || 0) > 23 * 3600e3) continue;
      if ((await store.find(OFFICE, 'ig_dm_handled', { message_id: m.id })).length) continue;
      await store.insert(OFFICE, 'ig_dm_handled', { message_id: m.id, from: m.from.id, username: m.from.username || null, at: ctx.now() });
      const site = (String(m.message || '').match(/\b((?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/\S*)?)/i) || [])[1];
      const say = async text => fetchImpl(`${G}/${c.page_id}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ recipient: { id: m.from.id }, message: { text }, access_token: c.page_token }) });
      if (!site) { if (ctx.notify) await ctx.notify('inquiry', `Instagram DM from @${m.from.username || 'someone'}`, L.str(m.message, 400), { key: 'igdm:' + m.id }); continue; }
      const url = /^https?:/i.test(site) ? site : 'https://' + site; const host = url.replace(/^https?:\/\/(www\.)?/i, '').split('/')[0].toLowerCase();
      let [ct] = await store.find(OFFICE, 'contacts', { website_host: host });
      if (!ct) ct = await store.insert(OFFICE, 'contacts', { name: m.from.username ? '@' + m.from.username : null, company: host, website: url, website_host: host, instagram: m.from.username || null, source: 'instagram', stage: 'New', tags: ['prospect', 'inbound', 'instagram'], customer: false, consent: { email: 'none', sms: 'none', instagram: 'they messaged first', source: 'instagram', at: ctx.now() }, memory: [], last_activity: ctx.now(), found_at: ctx.now() });
      await say("Got it! Running your leak check now, I'll send it right here in a few minutes.").catch(() => {});
      const lk = ctx.buildLeak ? await ctx.buildLeak(ct) : { ok: false };
      if (lk.ok) await say(`Here's your free Revenue Leak Report: ${lk.url}\nWant me to walk you through it?${((await ctx.officeSettings()).booking || {}).link ? ` Book a free 20-min call: ${(await ctx.officeSettings()).booking.link}` : ''}`).catch(() => {});
      if (ctx.notify) await ctx.notify('inquiry', `Instagram lead: @${m.from.username || 'someone'} sent ${host}`, lk.ok ? `Donna DM'd them their Leak Report: ${lk.url}` : `Leak Report didn't build (${lk.error || 'unknown'}); answer them in Instagram.`, { key: 'iglead:' + m.id });
      leads++;
    }
    return { leads };
  }
  async function tick() {
    if (Date.now() - lastEngage < 10 * 60e3) return { engage: 'later' };
    lastEngage = Date.now();
    const out = {};
    try { out.engage = await engage(); } catch (err) { out.engage = { error: err.message }; }
    try { out.dms = (await settings()).content.engage.on ? await dmReplies() : { skipped: 'off' }; } catch (err) { out.dms = { error: err.message }; }
    return out;
  }
  // ---- which video maker is best (Dec 13 2026: "what platform is creating the best content, so we know what to stick with") ----
  // Per engine: videos made and failed, the owner's approvals vs rejections, glitch rate from the check, cost per video and, once
  // posted, engagement. Ranked by his approval rate first (his taste is the judge), then fewer glitches, more engagement, lower cost.
  async function engineBoard() {
    const posts = (await store.find(OFFICE, 'posts', {}, { limit: 1000 })).filter(p => p.engine);
    const apprs = (await store.find(OFFICE, 'approvals', { kind: 'content_post' }, { limit: 2000 })).filter(a => a.meta && a.meta.post_id);
    const appr = new Map(apprs.map(a => [a.meta.post_id, a.status])); const rated = new Map(apprs.filter(a => a.rating).map(a => [a.meta.post_id, a.rating]));
    const metrics = {}; for (const m of await store.find(OFFICE, 'post_metrics', {}, { limit: 5000 })) if (!metrics[m.post_id] || (m.age_h || 0) > (metrics[m.post_id].age_h || 0)) metrics[m.post_id] = m;
    const OK = ['approved', 'approved_waiting', 'sent', 'auto_sent'];
    const rows = {};
    for (const p of posts) {
      const r = rows[p.engine] = rows[p.engine] || { engine: p.engine, label: (ENGINES[p.engine] || {}).label || p.engine, made: 0, failed: 0, approved: 0, rejected: 0, checked: 0, glitchy: 0, cost: [], score: [], ratings: [] };
      if (p.media_id) r.made++; if (p.status === 'failed') r.failed++; if (rated.has(p.id)) r.ratings.push(rated.get(p.id));
      const a = appr.get(p.id); if (OK.includes(a)) r.approved++; else if (a === 'rejected') r.rejected++;
      if (p.qa === 'clean' || p.qa === 'flagged') { r.checked++; if (p.qa === 'flagged' || p.qa_retries > 0) r.glitchy++; }
      if (p.est_cost_cents) r.cost.push(p.est_cost_cents); if (metrics[p.id] && metrics[p.id].score != null) r.score.push(metrics[p.id].score);
    }
    const avg = xs => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
    const list = Object.values(rows).map(r => ({ engine: r.engine, label: r.label, made: r.made, failed: r.failed, approved: r.approved, rejected: r.rejected,
      approval_rate: r.approved + r.rejected ? +(r.approved / (r.approved + r.rejected)).toFixed(2) : null, glitch_rate: r.checked ? +(r.glitchy / r.checked).toFixed(2) : null,
      cost_per_video_cents: avg(r.cost) == null ? null : Math.round(avg(r.cost)), rating: avg(r.ratings) == null ? null : +avg(r.ratings).toFixed(1), engagement: avg(r.score) == null ? null : Math.round(avg(r.score)) }));
    const desc = k => (a, b) => (b[k] == null ? -1 : b[k]) - (a[k] == null ? -1 : a[k]);
    const asc = k => (a, b) => (a[k] == null ? 1e9 : a[k]) - (b[k] == null ? 1e9 : b[k]);
    const order = [desc('rating'), desc('approval_rate'), asc('glitch_rate'), desc('engagement'), asc('cost_per_video_cents'), desc('made')];
    list.sort((a, b) => { for (const f of order) { const d = f(a, b); if (d) return d; } return 0; });
    const decided = list.reduce((s, x) => s + x.approved + x.rejected, 0);
    const best = list.find(x => x.approval_rate != null);
    const verdict = decided < 6 || !best ? `Not enough of your decisions yet to call it (${decided} of 6). Approve or reject a few more videos.`
      : `Stick with ${best.label}: you approved ${best.approved} of ${best.approved + best.rejected}${best.glitch_rate != null ? `, glitches in ${Math.round(best.glitch_rate * 100)}%` : ''}${best.cost_per_video_cents ? `, about $${(best.cost_per_video_cents / 100).toFixed(2)} a video` : ''}.`;
    return { verdict, decided, engines: list };
  }
  async function engineLines() {
    const b = await engineBoard(); if (!b.engines.length) return [];
    const pct = x => (x == null ? '–' : Math.round(x * 100) + '%');
    return ['', 'Best video maker: ' + b.verdict, ...b.engines.map(e => `• ${e.label}: ${e.made} made, ${e.rating != null ? `rated ${e.rating}/10, ` : ''}approved ${e.approved}/${e.approved + e.rejected} (${pct(e.approval_rate)}), glitches ${pct(e.glitch_rate)}${e.cost_per_video_cents ? `, $${(e.cost_per_video_cents / 100).toFixed(2)}/video` : ''}${e.engagement != null ? `, engagement ${e.engagement}` : ''}`)];
  }
  r.get('/admin/studio/engine-board', async () => engineBoard(), 'admin');
  r.get('/admin/studio/glitches', async () => ({ ...(await refreshGuard()), log: await store.find(OFFICE, 'glitch_log', {}, { limit: 100 }) }), 'admin');
  r.get('/admin/studio/engaged', async () => store.find(OFFICE, 'ig_engaged', {}, { limit: 200 }), 'admin');

  return { engineBoard, engineLines, refreshGuard, logGlitch, createPosts, renderQueue, writePosts, chunks, settings, saveSettings: save, analyze, fetchMetrics, pickEngine, failPost, engage, dmReplies, tick };
};
