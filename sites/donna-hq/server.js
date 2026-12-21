const http = require('http'), zlib = require('zlib'), crypto = require('crypto');
const crypto0 = require('crypto');
const fs = require('fs'), path = require('path');
let tpl = '', bad = [];
const OFFICE_FILE = path.join(__dirname, 'office.html'), APP_FILE = path.join(__dirname, 'app.html');
const TPL_FILE = path.join(__dirname, 'template.html'), CFG_FILE = path.join(__dirname, 'hq_config.json');
if (fs.existsSync(TPL_FILE)) tpl = fs.readFileSync(TPL_FILE, 'utf8');   // deployed from the repo: the files win over the old env payload
else { const N = +process.env.NCH || 0, HS = (process.env.HS || '').split(','); let b = '';
  if (N) { for (let i = 0; i < N; i++) { const c = (process.env['P' + i] || '').replace(/\s+/g, ''); if (crypto0.createHash('sha1').update(c).digest('hex').slice(0, 8) !== HS[i]) bad.push(i); b += c; } }
  else b = process.env.APP_GZ || '';
  if (bad.length) { console.error('BAD CHUNKS ' + bad.join(',')); tpl = '<h1>payload error</h1>'; }
  else tpl = zlib.gunzipSync(Buffer.from(b.replace(/\(([A-Za-z0-9+\/]+)\*(\d+)\)/g,(m,u,n)=>u.repeat(+n)), 'base64')).toString(); }
const CF = fs.existsSync(CFG_FILE) ? JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')) : JSON.parse(process.env.CONFIGS || '{}');
const DEF = process.env.DEFAULT || '';
const PASS = process.env.HQ_PASS || '';
const tok = s => crypto.createHmac('sha256', PASS || 'x').update('donna:' + s).digest('hex').slice(0, 40);
const safe = s => s.replace(/</g, '\\u003c').split(String.fromCharCode(8232)).join('\\u2028').split(String.fromCharCode(8233)).join('\\u2029');
const H = { 'x-robots-tag': 'noindex, nofollow', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' };
const cookie = (req, n) => ((req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith(n + '=')) || '').slice(n.length + 1);

const login = (slug, bad) => `<!doctype html><html lang=en><meta charset=utf8><meta name=viewport content="width=device-width,initial-scale=1"><meta name=robots content=noindex><title>Donna</title>
<link rel=preconnect href=https://fonts.googleapis.com><link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@500;600&family=Inter:wght@400;500;600&display=swap" rel=stylesheet>
<style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(900px 500px at 50% -10%,#3a0c18 0%,#0a0708 60%);color:#f4ede6;font:15px Inter,system-ui,sans-serif}
form{width:min(360px,88vw);text-align:center}h1{font:600 44px 'Cormorant Garamond',Georgia,serif;margin:0 0 4px;letter-spacing:.02em}h1 b{background:linear-gradient(120deg,#e8cf8a,#c9a24a 55%,#9c7a2e);-webkit-background-clip:text;color:transparent;font-weight:600}
p{color:#9b8f8a;margin:0 0 22px}input{width:100%;padding:14px 16px;border-radius:12px;border:1px solid rgba(201,162,74,.25);background:#120d0f;color:#f4ede6;font:inherit;outline:0}input:focus{border-color:#c9a24a}
button{margin-top:12px;width:100%;padding:14px;border:0;border-radius:12px;background:linear-gradient(120deg,#e3c776,#c9a24a);color:#1a1205;font:600 15px Inter;cursor:pointer}.e{color:#e87a8a;margin-top:12px;min-height:18px;font-size:13px}</style>
<form method=POST action="/${slug}/login"><h1>Donna<b>.</b></h1><p>HQ</p><input type=password name=p placeholder=Passphrase autofocus autocomplete=current-password><button>Enter</button><div class=e>${bad ? 'Wrong passphrase' : ''}</div></form></html>`;

// ---- Donna App API (/api/...) ----------------------------------------------------------------
const { createApi } = require('./api');
const api = createApi({
  // The HQ login cookie also unlocks the admin API, so the HQ screen can call it directly.
  adminCheck: req => !!(DEF && CF[DEF] && CF[DEF].gated && PASS && cookie(req, 'dn_' + DEF) === tok(DEF)),
  store: require('./api/store').fromEnv({ ...process.env, DONNA_DATA_FILE: process.env.DONNA_DATA_FILE || path.join(require('os').tmpdir(), 'donna-app.json') }),
});
api.ctx.ensureDonna().then(made => made && console.log('created Donna.AI as the first business')).catch(e => console.error('ensureDonna failed', e.message));
api.start(60000);

http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'); let path = u.pathname.replace(/\/+$/, '') || '/';
  if (path === '/healthz') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok'); }
  if (path === '/api' || path.startsWith('/api/')) {
    let raw = '', size = 0;
    req.setEncoding('utf8');
    req.on('data', d => { size += d.length; if (size > (path.startsWith('/api/admin/') ? 16e6 : 1e6)) { res.writeHead(413); res.end('too large'); req.destroy(); } else raw += d; });
    return req.on('end', () => { if (!res.writableEnded) api.handle(req, res, raw); });
  }
  // Joseph's calculator helper (public: holds no secrets, each fill link carries its own one-time key).
  if (path === '/joseph-filler.user.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' }); return res.end(fs.readFileSync(require('path').join(__dirname, 'joseph-filler.user.js'), 'utf8')); }
  // Joseph (AI sales agent): HQ login unlocks /joseph/*, passed to Joseph's server with the private link key.
  if (path === '/joseph' || path.startsWith('/joseph/')) {
    const okHq = !!(DEF && CF[DEF] && CF[DEF].gated && PASS && cookie(req, 'dn_' + DEF) === tok(DEF));
    const JU = (process.env.JOSEPH_URL || '').replace(/\/+$/, ''), JK = process.env.JOSEPH_LINK || '';
    if (!okHq) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":"signed out"}'); }
    if (!JU || !JK) { res.writeHead(503, { 'content-type': 'application/json' }); return res.end('{"error":"Joseph link not set"}'); }
    const chunks = []; let size = 0;
    req.on('data', d => { size += d.length; if (size > 8e6) { res.writeHead(413); res.end(); req.destroy(); } else chunks.push(d); });
    return req.on('end', async () => {
      if (res.writableEnded) return;
      try {
        const target = JU + '/admin/' + path.slice('/joseph/'.length) + u.search;
        const r = await fetch(target, { method: req.method, headers: { 'x-admin-secret': JK, 'content-type': req.headers['content-type'] || 'application/json' }, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) });
        res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/octet-stream', 'cache-control': 'no-store' });
        if (r.body) { const rd = r.body.getReader(); for (;;) { const { done, value } = await rd.read(); if (done) break; res.write(Buffer.from(value)); } }
        res.end();
      } catch (e) { if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'Joseph server unreachable' })); }
    });
  }
  // Client business app: public page, every bit of data behind the business's own access code.
  if (path === '/app') { res.writeHead(200, { ...H, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }); return res.end(fs.readFileSync(APP_FILE, 'utf8')); }
  let slug = path === '/' ? DEF : path.slice(1).split('/')[0];
  const isLogin = /\/login$/.test(path);
  const cfg = CF[slug];
  if (!cfg) { res.writeHead(404, { ...H, 'content-type': 'text/plain' }); return res.end('Not found'); }
  if (cfg.gated) {
    if (isLogin && req.method === 'POST') {
      let b = ''; req.on('data', d => { b += d; if (b.length > 2e3) req.destroy(); });
      return req.on('end', () => {
        const p = new URLSearchParams(b).get('p') || '';
        const ok = PASS && p.length === PASS.length && crypto.timingSafeEqual(Buffer.from(p), Buffer.from(PASS));
        if (ok) { res.writeHead(303, { ...H, 'set-cookie': `dn_${slug}=${tok(slug)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000`, location: path === '/login' ? '/' : '/' + slug }); return res.end(); }
        res.writeHead(401, { ...H, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(login(slug, true));
      });
    }
    if (cookie(req, 'dn_' + slug) !== tok(slug)) { res.writeHead(200, { ...H, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); return res.end(login(slug, false)); }
  }
  // Donna HQ is the live office app (office.html, talks to /api). The earlier 3-tab screen stays at /<slug>/classic.
  if (cfg.gated && slug === DEF && !/\/classic$/.test(u.pathname) && fs.existsSync(OFFICE_FILE)) {
    res.writeHead(200, { ...H, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(fs.readFileSync(OFFICE_FILE, 'utf8'));
  }
  const html = tpl.replace('/*__CONFIG__*/null', () => safe(JSON.stringify(cfg)));
  res.writeHead(200, { ...H, 'content-type': 'text/html; charset=utf-8', 'cache-control': cfg.gated ? 'no-store' : 'no-cache' });
  res.end(html);
}).listen(process.env.PORT || 8080, '0.0.0.0');
