'use strict';
// Shared helpers: errors, validation, secrets sealing, tokens, phone/time utilities, webhook signatures.
const crypto = require('crypto');

class HttpError extends Error { constructor(status, msg, extra) { super(msg); this.status = status; this.extra = extra; } }
const bad = (msg, extra) => new HttpError(400, msg, extra);
const notFound = (what = 'not found') => new HttpError(404, what);

// ---- validation -------------------------------------------------------------------------------
const str = (v, max = 500) => (v === undefined || v === null ? undefined : String(v).trim().slice(0, max));
function need(obj, ...keys) { for (const k of keys) if (obj[k] === undefined || obj[k] === null || obj[k] === '') throw bad(`${k} is required`); }
function pick(obj, keys) { const o = {}; for (const k of keys) if (obj && obj[k] !== undefined) o[k] = obj[k]; return o; }
const num = (v, d = 0) => (v === undefined || v === null || v === '' || isNaN(+v) ? d : +v);
const money = c => Math.round(num(c));   // all money in cents

// North American numbers to E.164; anything else kept if it already starts with +.
function phone(v) {
  if (!v) return undefined;
  const s = String(v).trim(), d = s.replace(/\D/g, '');
  if (s.startsWith('+') && d.length >= 8 && d.length <= 15) return '+' + d;
  if (d.length === 10) return '+1' + d;
  if (d.length === 11 && d[0] === '1') return '+' + d;
  return undefined;
}
const email = v => { const s = str(v, 200); return s && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s.toLowerCase() : undefined; };

// ---- secrets ------------------------------------------------------------------------------------
// Integration keys (a client's Setmore token, Twilio auth token...) are sealed with DONNA_APP_KEY (32 bytes, base64).
// Without that key the app refuses to store secrets rather than storing them readable.
function appKey(env = process.env) {
  const raw = String(env.DONNA_APP_KEY || '').trim(); if (!raw) return null;
  const k = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (k.length === 32 && /^[A-Za-z0-9+/_=-]{43,44}$/.test(raw)) return k;
  // any long random string works too (e.g. Railway's ${{secret(48)}}): stretched to 32 bytes
  return raw.length >= 32 ? crypto.createHash('sha256').update('donna-app-key:' + raw).digest() : null;
}
function seal(key, aad, value) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv); c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(String(value), 'utf8'), c.final()]);
  return 'v1.' + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}
function unseal(key, aad, blob) {
  const raw = Buffer.from(String(blob).replace(/^v1\./, ''), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12)); d.setAAD(Buffer.from(aad)); d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}
const token = (prefix) => prefix + crypto.randomBytes(24).toString('base64url');
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const eq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// ---- webhook signatures ------------------------------------------------------------------------
// Twilio: base64(HMAC-SHA1(authToken, url + sorted(key+value)))
function twilioSig(authToken, url, params) {
  const s = url + Object.keys(params).sort().map(k => k + params[k]).join('');
  return crypto.createHmac('sha1', authToken).update(s, 'utf8').digest('base64');
}
// Retell: header x-retell-signature "v=<ms>,d=<hex hmac-sha256(apiKey, body + ms)>"
function retellSigOk(apiKey, raw, header, nowMs = Date.now()) {
  const m = /v=(\d+),d=([0-9a-f]+)/.exec(header || ''); if (!m) return false;
  if (Math.abs(nowMs - +m[1]) > 5 * 60 * 1000) return false;
  const want = crypto.createHmac('sha256', apiKey).update(raw + m[1]).digest('hex');
  return eq(want, m[2]);
}
// Meta: x-hub-signature-256 "sha256=<hex hmac(appSecret, raw)>"
function metaSigOk(appSecret, raw, header) {
  const want = 'sha256=' + crypto.createHmac('sha256', appSecret).update(raw).digest('hex');
  return !!header && eq(want, header);
}
// Stripe: "t=<s>,v1=<hex hmac(secret, t.raw)>"
function stripeSigOk(secret, raw, header, nowS = Math.floor(Date.now() / 1000)) {
  const parts = Object.fromEntries(String(header || '').split(',').map(p => p.split('=')));
  if (!parts.t || !parts.v1 || Math.abs(nowS - +parts.t) > 300) return false;
  return eq(crypto.createHmac('sha256', secret).update(parts.t + '.' + raw).digest('hex'), parts.v1);
}

// ---- time ---------------------------------------------------------------------------------------
const addMin = (iso, m) => new Date(new Date(iso).getTime() + m * 60000).toISOString();
// Local wall-clock parts for a timezone (default America/Toronto).
function localParts(iso, tz = 'America/Toronto') {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false });
  const p = Object.fromEntries(f.formatToParts(new Date(iso)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour === '24' ? '00' : p.hour}:${p.minute}`, dow: p.weekday.toLowerCase().slice(0, 3) };
}
// ISO instant for a local date + HH:MM in tz.
function zoned(date, hm, tz = 'America/Toronto') {
  const guess = new Date(`${date}T${hm}:00Z`);
  for (let i = 0; i < 3; i++) {
    const lp = localParts(guess.toISOString(), tz);
    const diff = (new Date(`${lp.date}T${lp.hm}:00Z`) - new Date(`${date}T${hm}:00Z`));
    if (!diff) break; guess.setTime(guess.getTime() - diff);
  }
  return guess.toISOString();
}
const fmtWhen = (iso, tz = 'America/Toronto') => new Date(iso).toLocaleString('en-CA', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

module.exports = { HttpError, bad, notFound, str, need, pick, num, money, phone, email, appKey, seal, unseal, token, sha, eq,
  twilioSig, retellSigOk, metaSigOk, stripeSigOk, addMin, localParts, zoned, fmtWhen };
