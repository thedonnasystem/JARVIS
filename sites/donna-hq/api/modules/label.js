'use strict';
// B2B Records: the beat finder (owner, Dec 14 2026: first build for the label). It learns his taste from the beats he likes on
// YouTube (BPM, style, mood, "type beat" artists, all read from the title and description), searches YouTube for new beats that
// match, and every Monday sends ONE "record this beat this week" pick (+2 backups) to Telegram. Through Jarvis he can answer
// "beat: not feeling it", "beat: hard gangster rap today", "beat: love it", or paste beat / playlist links to teach it.
// Leasable check: a beat whose title or description says SOLD / exclusive sold / no longer available is never picked; a pick
// shows the buy/lease link the producer posted (BeatStars, Airbit, Traktrain...), and he confirms it's still available before
// recording (stores don't let us confirm that from here).
// YouTube access: his Google login (read-only, for his likes; also covers search) or a plain YouTube API key (search + playlists).
// Both are free (YouTube's daily quota). No downloads: everything comes from public titles and descriptions.
//   POST /admin/label/beat     { text }       the chat brain (Jarvis forwards "beat: ..." messages); returns { reply }
//   POST /admin/label/likes    { urls?, playlist? }   teach it beats he likes
//   GET  /admin/label/profile                 what it thinks his taste is
//   POST /admin/label/pick     { mood? }      picks now (also what the Monday run sends)
const L = require('../lib');

const T = 'label';
const YT = 'https://www.googleapis.com/youtube/v3';
const MOODS = {
  hard: ['hard', 'aggressive', 'gangster', 'gangsta', 'street', 'menacing', 'grimy', 'raw', 'gritty', 'violent', 'drill', 'rage'],
  dark: ['dark', 'evil', 'eerie', 'haunting', 'sinister', 'creepy', 'horror', 'ominous'],
  melodic: ['melodic', 'emotional', 'sad', 'piano', 'guitar', 'heartbreak', 'pain', 'love', 'smooth', 'soulful', 'vibe', 'vibes'],
  chill: ['chill', 'lofi', 'lo-fi', 'relax', 'calm', 'mellow', 'jazzy', 'laid back'],
  hype: ['hype', 'energetic', 'bounce', 'bouncy', 'club', 'party', 'turn up', 'banger', 'upbeat'],
};
const STYLES = ['uk drill', 'ny drill', 'drill', 'boom bap', 'old school', 'west coast', 'detroit', 'jersey club', 'trap', 'rage', 'plugg', 'pluggnb', 'r&b', 'rnb', 'afrobeat', 'afro', 'dancehall', 'phonk', 'pop', 'soul', 'g-funk', 'memphis', 'reggaeton', 'hyperpop', 'cloud'];
const BUY = /https?:\/\/[^\s)]*(beatstars\.com|bsta\.rs|airbit\.com|traktrain\.com|soundee\.com|beatbrokerz|bandcamp\.com|gumroad\.com|payhip\.com|haloseven|infinity\.beatstars|\.beatstars\.com|player\.beatstars)[^\s)]*/i;
const SOLD = /\b(sold|exclusively sold|exclusive rights sold|no longer available|not available for lease)\b/i;

function features(title = '', desc = '') {
  const text = `${title}\n${desc}`; const low = text.toLowerCase();
  const b = (text.match(/\b(\d{2,3})\s*bpm\b/i) || text.match(/\bbpm\s*[:\-]?\s*(\d{2,3})\b/i) || [])[1];
  const bpm = b && +b >= 55 && +b <= 200 ? +b : null;
  const k = (text.match(/\bkey\s*[:\-]?\s*([A-G][#b♯♭]?\s*(?:m|min|minor|maj|major)?)\b/i) || text.match(/\b([A-G][#b]?(?:m|min))\b(?=[^a-z])/) || [])[1];
  const styles = STYLES.filter(s => low.includes(s)).filter((s, i, a) => !a.some(o => o !== s && o.includes(s)));   // "uk drill" beats "drill"
  const moods = Object.entries(MOODS).filter(([, ws]) => ws.some(w => new RegExp(`\\b${w}\\b`, 'i').test(low))).map(([m]) => m);
  const artists = [...String(title).matchAll(/([A-Z0-9][\w$.'&-]*(?:\s+[A-Z0-9][\w$.'&-]*){0,2})\s*(?:x\s+([A-Z0-9][\w$.'&-]*(?:\s+[A-Z0-9][\w$.'&-]*){0,2})\s*)?type\s+beat/gi)]
    .flatMap(m => [m[1], m[2]]).filter(Boolean).map(a => a.replace(/^((free|\[free\]|hard|dark|melodic|sad|chill|drill|trap|uk|ny|rage)\s+)+/i, '').trim()).filter(a => a.length > 1 && !STYLES.includes(a.toLowerCase()) && !Object.keys(MOODS).includes(a.toLowerCase()) && !/^(free|sad|new|\d{4})$/i.test(a));
  const buy = (desc.match(BUY) || [])[0] || null;
  return { bpm, key: k ? k.replace(/\s+/g, '') : null, styles, moods, artists: [...new Set(artists)].slice(0, 4), buy_url: buy, sold: SOLD.test(title) || /\(sold\)|\[sold\]|sold out|exclusive sold/i.test(desc), free: /\[?free\]?\s|free for (non-)?profit|free beat/i.test(title) };
}

function profileOf(likes) {
  const count = arr => { const m = {}; for (const x of arr) m[x] = (m[x] || 0) + 1; return Object.entries(m).sort((a, b) => b[1] - a[1]); };
  const bpms = likes.map(x => x.bpm).filter(Boolean).sort((a, b) => a - b);
  const q = p => bpms.length ? bpms[Math.min(bpms.length - 1, Math.floor(p * bpms.length))] : null;
  return { beats: likes.length, bpm: bpms.length ? { median: q(0.5), low: q(0.25), high: q(0.75), known: bpms.length } : null,
    styles: count(likes.flatMap(x => x.styles || [])).slice(0, 6), moods: count(likes.flatMap(x => x.moods || [])).slice(0, 5), artists: count(likes.flatMap(x => x.artists || [])).slice(0, 8) };
}

module.exports = (r, ctx) => {
  const { store } = ctx;
  const fetchImpl = (...a) => ctx.integrations.fetch(...a);
  async function j(res) { const t = await res.text(); let b; try { b = JSON.parse(t); } catch { b = {}; } if (!res.ok) throw new Error(L.str(((b.error || {}).message) || 'HTTP ' + res.status, 200)); return b; }

  // ---- YouTube access ------------------------------------------------------------------------------------------------
  async function auth() {
    const c = await ctx.integrations.creds(T, 'ytlabel');
    if (c.refresh_token) {
      const app = await ctx.integrations.creds('donna', 'youtube');
      try {
        const t = await j(await fetchImpl('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({ client_id: app.client_id, client_secret: app.client_secret, refresh_token: c.refresh_token, grant_type: 'refresh_token' }) }));
        return { headers: { authorization: 'Bearer ' + t.access_token }, q: '', oauth: true };
      } catch (e) { if (!c.api_key) throw e; }
    }
    if (c.api_key) return { headers: {}, q: `&key=${encodeURIComponent(c.api_key)}`, oauth: false };
    return null;
  }
  async function yt(path, a) { return j(await fetchImpl(`${YT}/${path}${a.q}`, { headers: a.headers })); }
  async function details(ids, a) {
    const out = [];
    for (let i = 0; i < ids.length; i += 50) {
      const b = await yt(`videos?part=snippet,statistics,contentDetails&id=${ids.slice(i, i + 50).join(',')}`, a);
      for (const v of b.items || []) out.push(beatOf(v));
    }
    return out;
  }
  const seconds = d => { const m = String(d || '').match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/) || []; return (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0); };
  function beatOf(v) {
    const s = v.snippet || {};
    return { video_id: v.id, url: `https://www.youtube.com/watch?v=${v.id}`, title: L.str(s.title, 200), channel: L.str(s.channelTitle, 100), published: (s.publishedAt || '').slice(0, 10),
      views: +((v.statistics || {}).viewCount || 0), seconds: seconds((v.contentDetails || {}).duration), ...features(s.title || '', s.description || '') };
  }
  const isBeat = b => /type beat|instrumental|\bbeat\b|prod\.?\s|\bbpm\b/i.test(b.title) && (!b.seconds || (b.seconds >= 60 && b.seconds <= 420));

  // ---- his taste -------------------------------------------------------------------------------------------------------
  const likes = async () => store.find(T, 'beat_likes', {}, { limit: 2000 });
  async function addLikes(beats, source) {
    const have = new Set((await likes()).map(x => x.video_id)); let n = 0;
    for (const b of beats) if (b && b.video_id && !have.has(b.video_id)) { await store.insert(T, 'beat_likes', { ...b, source, at: ctx.now() }); have.add(b.video_id); n++; }
    return n;
  }
  const idOf = u => (String(u).match(/(?:v=|youtu\.be\/|shorts\/|embed\/)([\w-]{11})/) || [])[1];
  const listOf = u => (String(u).match(/[?&]list=([\w-]{10,})/) || [])[1];
  async function learnFrom({ urls = [], playlist = null }) {
    const a = await auth(); let added = 0;
    const ids = [...new Set(urls.map(idOf).filter(Boolean))];
    if (ids.length) {
      if (a) added += await addLikes(await details(ids, a), 'link');
      else {   // no YouTube access yet: the public oEmbed still gives the title (no key needed)
        const bs = [];
        for (const id of ids) { try { const o = await j(await fetchImpl(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + id)}`)); bs.push({ video_id: id, url: `https://www.youtube.com/watch?v=${id}`, title: L.str(o.title, 200), channel: L.str(o.author_name, 100), ...features(o.title || '', '') }); } catch { /* skip */ } }
        added += await addLikes(bs, 'link');
      }
    }
    if (playlist && a) {
      let page = '', vids = [];
      for (let i = 0; i < 6; i++) { const b = await yt(`playlistItems?part=contentDetails&maxResults=50&playlistId=${encodeURIComponent(playlist)}${page ? '&pageToken=' + page : ''}`, a); vids.push(...(b.items || []).map(x => x.contentDetails.videoId)); page = b.nextPageToken; if (!page) break; }
      added += await addLikes((await details(vids, a)).filter(isBeat), 'playlist');
    }
    return { added, needs_youtube: !!(playlist && !a) };
  }
  async function syncLikes() {
    const a = await auth(); if (!a || !a.oauth) return { skipped: 'his YouTube login is not connected' };
    let page = '', out = [];
    for (let i = 0; i < 6; i++) { const b = await yt(`videos?part=snippet,statistics,contentDetails&myRating=like&maxResults=50${page ? '&pageToken=' + page : ''}`, a); out.push(...(b.items || []).map(beatOf)); page = b.nextPageToken; if (!page) break; }
    return { added: await addLikes(out.filter(isBeat), 'youtube likes') };
  }

  // ---- finding beats -------------------------------------------------------------------------------------------------
  function queries(p, want) {
    const qs = [];
    if (want && want.query) qs.push(want.query);
    const moods = (want && want.moods && want.moods.length ? want.moods : p.moods.map(x => x[0])).slice(0, 2);
    const styles = (want && want.styles && want.styles.length ? want.styles : p.styles.map(x => x[0])).slice(0, 2);
    const artists = (want && want.artists && want.artists.length ? want.artists : p.artists.map(x => x[0])).slice(0, 2);
    if (artists[0]) qs.push(`${moods[0] ? moods[0] + ' ' : ''}${artists[0]} type beat`);
    if (moods[0] || styles[0]) qs.push(`${moods[0] || ''} ${styles[0] || 'rap'} type beat`.trim());
    if (artists[1]) qs.push(`${artists[1]} type beat`);
    if (!qs.length) qs.push('hard rap type beat');
    return [...new Set(qs)].slice(0, 3);
  }
  function score(b, p, want) {
    if (b.sold || !isBeat(b)) return -1;
    const ov = (a, list) => a.filter(x => list.includes(x)).length;
    const wantMoods = want && want.moods && want.moods.length ? want.moods : p.moods.slice(0, 2).map(x => x[0]);
    const wantStyles = want && want.styles && want.styles.length ? want.styles : p.styles.slice(0, 3).map(x => x[0]);
    const lowArt = p.artists.map(x => x[0].toLowerCase());
    let s = 3 * ov(b.moods, wantMoods) + 2 * ov(b.styles, wantStyles) + 2 * b.artists.filter(a => lowArt.includes(a.toLowerCase())).length;
    const range = want && want.bpm ? want.bpm : p.bpm;
    if (b.bpm && range) s += b.bpm >= range.low - 4 && b.bpm <= range.high + 4 ? 2 : Math.abs(b.bpm - range.median) <= 15 ? 1 : -1;
    if (b.buy_url) s += 2; else if (b.free) s -= 1;
    if (b.published && Date.parse(ctx.now()) - Date.parse(b.published) < 45 * 864e5) s += 1;
    if (b.views > 200 && b.views < 300000) s += 1;    // real producer, not already everywhere
    return s;
  }
  async function find(want = null, n = 3) {
    const a = await auth(); if (!a) return { error: 'no YouTube access yet' };
    const p = profileOf(await likes());
    const seen = new Set([...(await likes()).map(x => x.video_id), ...(await store.find(T, 'beat_picks', {}, { limit: 5000 })).map(x => x.video_id)]);
    const after = new Date(Date.parse(ctx.now()) - 120 * 864e5).toISOString();
    let ids = [];
    for (const q of queries(p, want)) {
      const b = await yt(`search?part=id&type=video&videoCategoryId=10&maxResults=25&order=relevance&publishedAfter=${encodeURIComponent(after)}&q=${encodeURIComponent(q)}`, a);
      ids.push(...(b.items || []).map(x => x.id && x.id.videoId).filter(Boolean));
    }
    ids = [...new Set(ids)].filter(id => !seen.has(id));
    const beats = (await details(ids, a)).map(b => ({ ...b, score: score(b, p, want) })).filter(b => b.score >= 0).sort((x, y) => y.score - x.score);
    const picks = []; const chans = new Set();
    for (const b of beats) { if (chans.has(b.channel)) continue; picks.push(b); chans.add(b.channel); if (picks.length === n) break; }   // 3 different producers
    return { picks, profile: p };
  }
  function why(b, p) {
    const bits = [];
    if (b.bpm) bits.push(`${b.bpm} BPM${p.bpm ? ` (your range ${p.bpm.low}-${p.bpm.high})` : ''}`);
    if (b.key) bits.push(`key ${b.key}`);
    if (b.moods.length || b.styles.length) bits.push([...b.moods, ...b.styles].slice(0, 3).join(' / '));
    const lowArt = p.artists.map(x => x[0].toLowerCase()); const hit = b.artists.find(a => lowArt.includes(a.toLowerCase()));
    if (hit) bits.push(`${hit} type, like beats you saved`);
    return bits.join(' · ');
  }
  const lease = b => b.buy_url ? `Lease: ${b.buy_url} (check it's still available before you record)` : b.free ? 'Free for non-profit only: no lease link found, check the description before releasing' : 'No lease link found: check the description';
  function card(b, p, head) { return [`${head}${b.title}`, `by ${b.channel}`, b.url, why(b, p), lease(b)].filter(Boolean).join('\n'); }
  async function record(picks, kind, mood) { for (const [i, b] of picks.entries()) await store.insert(T, 'beat_picks', { ...b, kind, mood: mood || null, rank: i, status: 'sent', at: ctx.now() }); }

  // ---- the chat brain (via Jarvis) -----------------------------------------------------------------------------------
  function wantFrom(text) {
    const low = text.toLowerCase();
    const moods = Object.entries(MOODS).filter(([m, ws]) => low.includes(m) || ws.some(w => new RegExp(`\\b${w}\\b`).test(low))).map(([m]) => m);
    const styles = STYLES.filter(s => low.includes(s));
    const artists = [...text.matchAll(/(?:like|type|vibe of)\s+([A-Z][\w$.'&-]*(?:\s+[A-Z][\w$.'&-]*){0,2})/g)].map(m => m[1]);
    const b = (low.match(/(\d{2,3})\s*bpm/) || [])[1];
    return { moods, styles, artists, bpm: b ? { low: +b - 5, high: +b + 5, median: +b } : null, query: moods.length || styles.length || artists.length ? null : L.str(text.replace(/\b(today|i'?m|feeling|in the mood for|give me|some|beats?|please)\b/gi, ' ').replace(/\s+/g, ' ').trim(), 80) + ' type beat' };
  }
  async function chat(textIn) {
    const text = L.str(textIn, 500).replace(/^\s*beats?\s*[:\-]?\s*/i, '').trim();
    const urls = text.match(/https?:\/\/\S+/g) || [];
    if (urls.length) {
      const pl = urls.map(listOf).find(Boolean);
      const x = await learnFrom({ urls, playlist: pl });
      if (x.needs_youtube) return { reply: 'Got the playlist, but I need YouTube access to read it (a YouTube API key or your Google login). I saved any single beat links.' };
      const p = profileOf(await likes());
      return { reply: `Learned ${x.added} beat${x.added === 1 ? '' : 's'}. I now know ${p.beats}. ${p.bpm ? `Your range: ${p.bpm.low}-${p.bpm.high} BPM. ` : ''}${p.moods.length ? `Mostly ${p.moods.slice(0, 2).map(m => m[0]).join(' + ')}.` : ''}` };
    }
    const last = (await store.find(T, 'beat_picks', { status: 'sent' }, { limit: 500 })).sort((a, b) => String(b.at).localeCompare(String(a.at)) || a.rank - b.rank)[0];
    if (/\b(love|fire|recording|record it|yes|this one|hard af|go)\b/i.test(text) && !/\bnot\b/i.test(text) && last) {
      await store.update(T, 'beat_picks', last.id, { status: 'liked', answered_at: ctx.now() });
      await addLikes([last], 'liked pick');
      return { reply: `Locked in: "${last.title}". I'll lean further into that sound next week.\n${lease(last)}` };
    }
    let want = null;
    if (/\b(not feeling|nah|skip|pass|next|another|something else|don'?t like)\b/i.test(text)) {
      if (last) await store.update(T, 'beat_picks', last.id, { status: 'passed', answered_at: ctx.now() });
      const rest = text.replace(/\b(not feeling (it|this|that)?|nah|skip|pass|next|another one|something else|don'?t like (it|this))\b/gi, '').trim();
      want = rest.length > 2 ? wantFrom(rest) : (last && last.mood ? wantFrom(last.mood) : null);
    } else want = wantFrom(text);
    const got = await find(want, 3);
    if (got.error) return { reply: 'I need YouTube access to search for beats: a YouTube API key, or connect your Google login from the link Jarvis sends.' };
    if (!got.picks.length) return { reply: 'Nothing new matched that today. Try another mood, an artist ("beat: like Rod Wave"), or a BPM ("beat: 140 bpm").' };
    await record(got.picks, 'on request', text);
    return { reply: got.picks.map((b, i) => card(b, got.profile, i ? `Or #${i + 1}: ` : '🎙️ Try this: ')).join('\n\n') + '\n\nReply "beat: love it" to lock one in, or tell me what you\'re not feeling.' };
  }

  // ---- Monday pick -----------------------------------------------------------------------------------------------------
  async function weekly(force = false) {
    const { hm, dow, date: wk } = L.localParts(ctx.now());
    if (!force && (dow !== 'mon' || hm < '10:00' || hm >= '20:00')) return { idle: 'not Monday daytime' };
    const sent = await store.find(T, 'events', { type: 'label.weekly' }, { limit: 500 });
    if (!force && sent.some(e => (Date.parse(ctx.now()) - Date.parse(e.at)) < 6 * 864e5)) return { idle: 'already sent this week' };
    await syncLikes().catch(() => null);
    const got = await find(null, 3);
    if (got.error) {
      if (!force && !sent.some(e => e.no_access && (Date.parse(ctx.now()) - Date.parse(e.at)) < 6 * 864e5)) {
        const link = ctx.connectLink ? ctx.connectLink('ytlabel') : null;
        if (ctx.officeTelegram) await ctx.officeTelegram('sendMessage', { text: `B2B Records beat finder is ready but can't reach YouTube yet.\nEither connect your Google login (read-only): ${link}\nor give Jarvis a YouTube API key (/setkey YOUTUBE_API_KEY ...). Both are free.`, disable_web_page_preview: true });
        await store.insert(T, 'events', { type: 'label.weekly', no_access: true, at: ctx.now(), day: wk });
      }
      return { held: 'no YouTube access' };
    }
    if (!got.picks.length) return { held: 'nothing matched' };
    await record(got.picks, 'weekly', null);
    const [top, ...backups] = got.picks;
    const msg = [card(top, got.profile, '🎙️ B2B Records: record this beat this week\n\n'), ...backups.map((b, i) => `Backup ${i + 1}: ${b.title} (${b.channel})\n${b.url}`),
      got.profile.beats < 10 ? `I only know ${got.profile.beats} beats you like so far. Send Jarvis "beat: <links or a playlist>" to sharpen this.` : '',
      'Tell Jarvis "beat: love it", "beat: not feeling it", or your mood ("beat: melodic today").'].filter(Boolean).join('\n\n');
    if (ctx.officeTelegram) await ctx.officeTelegram('sendMessage', { text: msg, disable_web_page_preview: false });
    await store.insert(T, 'events', { type: 'label.weekly', at: ctx.now(), day: wk, video_id: top.video_id });
    return { sent: top.video_id };
  }

  r.post('/admin/label/beat', async ({ body }) => chat((body && body.text) || ''), 'admin');
  r.post('/admin/label/likes', async ({ body }) => learnFrom({ urls: (body && body.urls) || [], playlist: body && body.playlist ? listOf(body.playlist) || body.playlist : null }), 'admin');
  r.get('/admin/label/profile', async () => ({ ...profileOf(await likes()), youtube: !!(await auth().catch(() => null)) }), 'admin');
  r.post('/admin/label/pick', async ({ body }) => find(body && body.mood ? wantFrom(body.mood) : null, 3), 'admin');
  r.post('/admin/label/weekly', async () => weekly(true), 'admin');

  async function tick() { return weekly(false); }
  return { tick, chat, syncLikes, learnFrom, find, weekly, features, profileOf };
};
module.exports.features = features;
module.exports.profileOf = profileOf;
