'use strict';
// Record store for the Donna App. Every record belongs to one business (tenant) and one collection.
// Two backends with the same interface:
//   MemoryStore   - in-process, optionally saved to a JSON file (demo mode, tests, no database needed)
//   SupabaseStore - one table, ws_donna_app_records(collection, id, tenant_id, data jsonb, created_at, updated_at), over PostgREST
// Tenant isolation lives here: every read and write takes a tenant id, and no call can reach across tenants.
const fs = require('fs');
const crypto = require('crypto');

const newId = (p = '') => p + crypto.randomBytes(9).toString('base64url');
const now = () => new Date().toISOString();
const SYSTEM = '_system';   // tenant id for platform-level records (businesses, plans)

function matches(rec, filter) {
  for (const [k, v] of Object.entries(filter || {})) {
    const have = rec[k];
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if ('in' in v && !v.in.includes(have)) return false;
      if ('lte' in v && !(have <= v.lte)) return false;
      if ('gte' in v && !(have >= v.gte)) return false;
      if ('ne' in v && have === v.ne) return false;
      if ('has' in v && !(Array.isArray(have) && have.includes(v.has))) return false;
    } else if (have !== v) return false;
  }
  return true;
}

class MemoryStore {
  constructor(file) {
    this.file = file || null; this.rows = new Map(); this._t = null;
    if (this.file && fs.existsSync(this.file)) {
      try { for (const r of JSON.parse(fs.readFileSync(this.file, 'utf8'))) this.rows.set(r._key, r); } catch (e) { console.error('store file unreadable, starting empty'); }
    }
    this.kind = this.file ? 'file' : 'memory';
  }
  _k(t, c, id) { return `${t}\u0000${c}\u0000${id}`; }
  _save() {
    if (!this.file || this._t) return;
    this._t = setTimeout(() => { this._t = null; const tmp = this.file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify([...this.rows.values()])); fs.renameSync(tmp, this.file); }, 50);
    if (this._t.unref) this._t.unref();
  }
  flush() { if (this._t) { clearTimeout(this._t); this._t = null; } if (this.file) fs.writeFileSync(this.file, JSON.stringify([...this.rows.values()])); }
  _strip(r) { if (!r) return null; const { _key, _t, _c, ...rest } = r; return { ...rest }; }
  async insert(t, c, data) {
    if (!t) throw new Error('tenant required');
    const id = data.id || newId(c.slice(0, 2) + '_');
    const r = { ...data, id, tenant_id: t, created_at: data.created_at || now(), updated_at: now() };
    const k = this._k(t, c, id);
    if (this.rows.has(k)) throw Object.assign(new Error('duplicate id'), { status: 409 });
    this.rows.set(k, { ...r, _key: k, _t: t, _c: c }); this._save(); return this._strip(r);
  }
  async get(t, c, id) { return this._strip(this.rows.get(this._k(t, c, id))); }
  async find(t, c, filter = {}, opt = {}) {
    let out = [];
    for (const r of this.rows.values()) if (r._t === t && r._c === c && matches(r, filter)) out.push(this._strip(r));
    const ord = opt.order || 'created_at', desc = opt.desc !== false && !opt.asc;
    out.sort((a, b) => (a[ord] > b[ord] ? 1 : a[ord] < b[ord] ? -1 : 0) * (desc ? -1 : 1));
    return out.slice(opt.offset || 0, (opt.offset || 0) + (opt.limit || 500));
  }
  async update(t, c, id, patch) {
    const k = this._k(t, c, id), r = this.rows.get(k); if (!r) return null;
    const { id: _i, tenant_id: _tt, created_at: _ca, ...p } = patch;
    Object.assign(r, p, { updated_at: now() }); this._save(); return this._strip(r);
  }
  async remove(t, c, id) { const ok = this.rows.delete(this._k(t, c, id)); this._save(); return ok; }
  async tenants() { const s = new Set(); for (const r of this.rows.values()) if (r._t !== SYSTEM) s.add(r._t); return [...s]; }
}

// PostgREST over Supabase with the service key. Table: ws_donna_app_records (see migrations/donna_app_v1.sql).
class SupabaseStore {
  constructor(url, key, table = 'ws_donna_app_records', fetchImpl = fetch) {
    this.base = url.replace(/\/+$/, '') + '/rest/v1/' + table; this.key = key; this.fetch = fetchImpl; this.kind = 'supabase';
  }
  async _req(method, qs, body, prefer) {
    const r = await this.fetch(this.base + (qs ? '?' + qs : ''), {
      method, body: body ? JSON.stringify(body) : undefined,
      headers: { apikey: this.key, authorization: 'Bearer ' + this.key, 'content-type': 'application/json', ...(prefer ? { prefer } : {}) },
    });
    if (!r.ok) throw Object.assign(new Error('database ' + r.status + ': ' + (await r.text()).slice(0, 200)), { status: r.status === 409 ? 409 : 502 });
    return r.status === 204 ? null : r.json();
  }
  _row(x) { return x ? { ...x.data, id: x.id, tenant_id: x.tenant_id, created_at: x.created_at, updated_at: x.updated_at } : null; }
  _q(t, c) { return `tenant_id=eq.${encodeURIComponent(t)}&collection=eq.${encodeURIComponent(c)}`; }
  async insert(t, c, data) {
    if (!t) throw new Error('tenant required');
    const { id: _i, tenant_id: _t, created_at, updated_at, ...d } = data;
    const id = data.id || newId(c.slice(0, 2) + '_');
    const rows = await this._req('POST', '', { id, tenant_id: t, collection: c, data: d, ...(created_at ? { created_at } : {}) }, 'return=representation');
    return this._row(rows[0]);
  }
  async get(t, c, id) { const rows = await this._req('GET', this._q(t, c) + '&id=eq.' + encodeURIComponent(id)); return this._row(rows[0]); }
  async find(t, c, filter = {}, opt = {}) {
    let q = this._q(t, c);
    for (const [k, v] of Object.entries(filter)) {
      const col = ['id', 'created_at', 'updated_at'].includes(k) ? k : `data->>${k}`;
      const lit = x => encodeURIComponent(typeof x === 'boolean' || typeof x === 'number' ? String(x) : x);
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        if ('in' in v) q += `&${col}=in.(${v.in.map(x => '"' + String(x).replace(/"/g, '') + '"').join(',')})`;
        if ('lte' in v) q += `&${col}=lte.${lit(v.lte)}`;
        if ('gte' in v) q += `&${col}=gte.${lit(v.gte)}`;
        if ('ne' in v) q += `&${col}=neq.${lit(v.ne)}`;
        if ('has' in v) q += `&data->${k}=cs.${encodeURIComponent(JSON.stringify([v.has]))}`;
      } else if (v === null) q += `&${col}=is.null`;
      else q += `&${col}=eq.${lit(v)}`;
    }
    const ord = opt.order || 'created_at', col = ['id', 'created_at', 'updated_at'].includes(ord) ? ord : `data->>${ord}`;
    q += `&order=${col}.${opt.desc !== false && !opt.asc ? 'desc' : 'asc'}&limit=${opt.limit || 500}&offset=${opt.offset || 0}`;
    return (await this._req('GET', q)).map(x => this._row(x));
  }
  async update(t, c, id, patch) {
    const cur = await this.get(t, c, id); if (!cur) return null;
    const { id: _i, tenant_id: _t, created_at: _c, updated_at: _u, ...data } = { ...cur, ...patch };
    const rows = await this._req('PATCH', this._q(t, c) + '&id=eq.' + encodeURIComponent(id), { data, updated_at: now() }, 'return=representation');
    return this._row(rows[0]);
  }
  async remove(t, c, id) { await this._req('DELETE', this._q(t, c) + '&id=eq.' + encodeURIComponent(id)); return true; }
  async tenants() { const rows = await this._req('GET', 'select=tenant_id&collection=eq.settings&limit=1000'); return [...new Set(rows.map(r => r.tenant_id))].filter(t => t !== SYSTEM); }
}

function fromEnv(env = process.env) {
  if (env.DONNA_SUPABASE_URL && env.DONNA_SUPABASE_KEY) return new SupabaseStore(env.DONNA_SUPABASE_URL, env.DONNA_SUPABASE_KEY);
  return new MemoryStore(env.DONNA_DATA_FILE || null);
}

module.exports = { MemoryStore, SupabaseStore, fromEnv, newId, now, SYSTEM, matches };
