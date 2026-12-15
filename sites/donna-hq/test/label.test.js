'use strict';
// B2B Records beat finder: learns from liked beats, never picks a SOLD beat, 3 different producers, Monday-only weekly pick,
// and the "beat: ..." chat (not feeling it / mood / love it / links).
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { createApi } = require('../api/index.js');
const { MemoryStore } = require('../api/store.js');

const VIDS = {
  AAAAAAAAAAA: { title: 'Hard Drill x Central Cee Type Beat "Smoke" | 142 BPM', ch: 'ProdA', desc: 'Lease: https://www.beatstars.com/beat/smoke Key: C#m dark gangster' },
  BBBBBBBBBBB: { title: 'Dark Central Cee Type Beat "Night" 140 BPM', ch: 'ProdB', desc: 'https://bsta.rs/night' },
  CCCCCCCCCCC: { title: 'Hard Drill Type Beat "Sold Out" (SOLD)', ch: 'ProdC', desc: 'exclusive sold' },
  DDDDDDDDDDD: { title: 'Hard UK Drill x Central Cee Type Beat "Opps" 144 BPM', ch: 'ProdD', desc: 'buy https://www.beatstars.com/beat/opps' },
  EEEEEEEEEEE: { title: 'Hard Central Cee Type Beat "Again" 143 BPM', ch: 'ProdD', desc: 'https://www.beatstars.com/beat/again' },
  FFFFFFFFFFF: { title: 'Sad Melodic Piano Type Beat "Tears" 90 BPM', ch: 'ProdF', desc: 'https://www.airbit.com/x/tears' },
};

async function boot(env = {}) {
  let clock = '2026-12-21T15:30:00.000Z';   // Monday 10:30 Toronto
  const sent = [], calls = [];
  const reply = (b, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(b), json: async () => b });
  const fetchImpl = async (url, opt = {}) => {
    calls.push(url);
    if (url.includes('api.telegram.org')) { sent.push(JSON.parse(opt.body)); return reply({ ok: true }); }
    if (url.includes('/youtube/v3/search')) {
      const q = decodeURIComponent((url.match(/[?&]q=([^&]+)/) || [])[1] || '');
      return reply({ items: (/melodic|sad/i.test(q) ? ['FFFFFFFFFFF'] : ['AAAAAAAAAAA', 'BBBBBBBBBBB', 'CCCCCCCCCCC', 'DDDDDDDDDDD', 'EEEEEEEEEEE']).map(v => ({ id: { videoId: v } })) });
    }
    if (url.includes('/youtube/v3/videos')) {
      const ids = decodeURIComponent((url.match(/[?&]id=([^&]+)/) || [])[1] || '').split(',');
      return reply({ items: ids.filter(i => VIDS[i]).map(i => ({ id: i, snippet: { title: VIDS[i].title, channelTitle: VIDS[i].ch, description: VIDS[i].desc, publishedAt: '2026-12-10T00:00:00Z' }, statistics: { viewCount: '5400' }, contentDetails: { duration: 'PT2M45S' } })) });
    }
    if (url.includes('youtube.com/oembed')) return reply({ title: 'Hard Drill Type Beat 141 BPM', author_name: 'X' });
    return reply({});
  };
  const api = createApi({ store: new MemoryStore(), fetchImpl, clock: () => clock,
    env: { NODE_ENV: 'test', PUBLIC_URL: 'https://hq.test', DONNA_ADMIN_TOKEN: 'admin', DONNA_APP_KEY: crypto.randomBytes(32).toString('base64'), TELEGRAM_BOT_TOKEN: 'tg', DONNA_OWNER_CHAT_ID: '42', ...env } });
  await api.ctx.ensureDonna();
  return { api, sent, calls, B: api.ctx.mod.label, setNow: v => (clock = v) };
}

test('no YouTube access: says what it needs; links still learn via the public title lookup', async () => {
  const t = await boot();
  const r = await t.B.chat('beat: hard drill today');
  assert.match(r.reply, /YouTube access/);
  const l = await t.B.chat('beat: https://youtu.be/AAAAAAAAAAA');
  assert.match(l.reply, /Learned 1 beat/);
  assert.deepEqual(await t.B.weekly(true), { held: 'no YouTube access' });
});

test('learns taste, weekly pick: never SOLD, one beat per producer, lease link, Monday only', async () => {
  const t = await boot({ YOUTUBE_API_KEY: 'ytk' });
  const l = await t.B.chat('beat: https://www.youtube.com/watch?v=AAAAAAAAAAA https://youtu.be/BBBBBBBBBBB');
  assert.match(l.reply, /Learned 2 beats/); assert.match(l.reply, /140-142 BPM|Your range/);
  t.setNow('2026-12-22T15:30:00.000Z');   // Tuesday
  assert.match(String((await t.B.weekly(false)).idle), /Monday/);
  t.setNow('2026-12-21T15:30:00.000Z');
  const w = await t.B.weekly(false);
  assert.ok(w.sent, JSON.stringify(w));
  assert.ok(!['CCCCCCCCCCC', 'AAAAAAAAAAA', 'BBBBBBBBBBB'].includes(w.sent), 'never sold, never one he already likes');
  const msg = t.sent.at(-1).text;
  assert.match(msg, /record this beat this week/); assert.match(msg, /beatstars\.com\/beat\/(opps|again)/); assert.match(msg, /Lease:/);
  assert.ok(!/Sold Out/.test(msg)); assert.ok(!(/opps/.test(msg) && /again/.test(msg)), 'one beat per producer');
  assert.match(String((await t.B.weekly(false)).idle), /already sent/);
});

test('chat: not feeling it + mood brings new picks; love it locks one in and teaches the taste', async () => {
  const t = await boot({ YOUTUBE_API_KEY: 'ytk' });
  await t.B.chat('beat: https://youtu.be/AAAAAAAAAAA');
  await t.B.weekly(true);
  const r = await t.B.chat('beat: not feeling it, melodic sad today');
  assert.match(r.reply, /Tears/); assert.match(r.reply, /airbit/);
  const picks = await t.api.ctx.store.find('label', 'beat_picks', {});
  assert.ok(picks.some(p => p.status === 'passed'));
  const love = await t.B.chat('beat: love it');
  assert.match(love.reply, /Locked in: "Sad Melodic Piano/);
  const likes = await t.api.ctx.store.find('label', 'beat_likes', {});
  assert.ok(likes.some(x => x.video_id === 'FFFFFFFFFFF'));
});
