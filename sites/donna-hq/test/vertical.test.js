'use strict';
// Every finished video is 1080x1920: a square clip is cropped to 9:16 (audio kept), a vertical one passes through untouched.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const { createApi } = require('../api');
const { MemoryStore } = require('../api/store');
const bin = require('ffmpeg-static');
const clip = (w, h) => { const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vt-')), 'c.mp4'); execFileSync(bin, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=size=${w}x${h}:rate=25`, '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', f]); return fs.readFileSync(f); };
const dims = buf => { const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vd-')), 'o.mp4'); fs.writeFileSync(f, buf); let e = ''; try { execFileSync(bin, ['-hide_banner', '-i', f], { stdio: 'pipe' }); } catch (x) { e = String(x.stderr); } return { v: (/Video:.*?\b(\d{2,5}x\d{2,5})\b/.exec(e) || [])[1], audio: /Audio:/.test(e) }; };

test('finished videos are 1080x1920 vertical', { skip: !bin }, async () => {
  const api = createApi({ store: new MemoryStore(), fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }), clock: () => '2026-12-09T15:00:00.000Z',
    env: { DONNA_ADMIN_TOKEN: 'x', DONNA_APP_KEY: crypto.randomBytes(32).toString('base64') } });
  const sq = {}; const out = await api.ctx.studioVertical(clip(640, 640), sq);
  assert.deepEqual(dims(out), { v: '1080x1920', audio: true }); assert.equal(sq.format, '640x640 -> 1080x1920');
  const vt = {}; const tall = clip(540, 960); const same = await api.ctx.studioVertical(tall, vt);
  assert.equal(same, tall, 'already vertical: untouched'); assert.match(vt.format, /already 9:16/);
});
