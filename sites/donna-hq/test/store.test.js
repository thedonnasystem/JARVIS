'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { SupabaseStore, MemoryStore } = require('../api/store');

test('SupabaseStore builds tenant-scoped PostgREST queries', async () => {
  const seen = [];
  const fake = async (url, opt) => { seen.push({ url, opt }); const body = opt.method === 'GET' ? [] : [{ id: 'x', tenant_id: 'zo', data: { a: 1 }, created_at: 'c', updated_at: 'u' }]; return { ok: true, status: 200, json: async () => body, text: async () => '' }; };
  const s = new SupabaseStore('https://p.supabase.co', 'svc', 'ws_donna_app_records', fake);
  const row = await s.insert('zo', 'contacts', { name: 'A' });
  assert.equal(row.a, 1);
  assert.equal(JSON.parse(seen[0].opt.body).tenant_id, 'zo');
  await s.find('zo', 'contacts', { stage: 'New', status: { in: ['a', 'b'] }, start: { gte: '2026-01-01' } }, { order: 'start', asc: true, limit: 5 });
  const u = decodeURIComponent(seen[1].url);
  assert.match(u, /tenant_id=eq\.zo&collection=eq\.contacts/);
  assert.match(u, /data->>stage=eq\.New/); assert.match(u, /data->>status=in\.\("a","b"\)/); assert.match(u, /data->>start=gte\.2026-01-01/);
  assert.match(u, /order=data->>start\.asc&limit=5/);
  assert.equal(seen[1].opt.headers.authorization, 'Bearer svc');
});

test('MemoryStore persists to its file and keeps tenants apart', async () => {
  const f = require('path').join(require('os').tmpdir(), 'donna-store-test-' + process.pid + '.json');
  const a = new MemoryStore(f);
  await a.insert('t1', 'contacts', { id: 'c1', name: 'One' });
  await a.insert('t2', 'contacts', { id: 'c1', name: 'Two' });
  a.flush();
  const b = new MemoryStore(f);
  assert.equal((await b.get('t1', 'contacts', 'c1')).name, 'One');
  assert.equal((await b.get('t2', 'contacts', 'c1')).name, 'Two');
  assert.deepEqual((await b.find('t1', 'contacts')).map(x => x.name), ['One']);
  require('fs').unlinkSync(f);
});
