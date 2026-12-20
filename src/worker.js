// Jana Sambad API — Cloudflare Worker + D1
// Static files in /public are served by Workers Assets; this script only handles /api/*.
//
// Secrets (Cloudflare dashboard → Worker → Settings → Variables and Secrets, type "Secret"):
//   ADMIN_PIN     Super Admin PIN, e.g. a 6–8 digit number
//   LEAD_PINS     Committee Lead PINs per palika: "kmc:482913,pkr:771204"
//   TOKEN_SECRET  any long random text (used to sign login tokens)

const COLLS = new Set(['fb', 'help', 'donors', 'volunteers', 'articles', 'committees', 'members', 'tasks', 'settings']);
const PUBLIC_READ = new Set(['donors', 'articles', 'committees', 'members', 'settings']);
const PUBLIC_CREATE = new Set(['fb', 'help', 'donors', 'volunteers']);
const MAX_BODY = 256 * 1024;

const json = (d, s = 200) => new Response(JSON.stringify(d), {
  status: s, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const enc = new TextEncoder();

async function hmac(secret, msg) {
  const k = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
  return btoa(String.fromCharCode(...sig)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function safeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function makeToken(env, role, palika) {
  const exp = Date.now() + 7 * 864e5;
  const body = `${role}|${palika || ''}|${exp}`;
  return { token: body + '|' + await hmac(env.TOKEN_SECRET, body), exp };
}
async function readToken(env, req) {
  const t = (req.headers.get('authorization') || '').replace(/^Bearer /, '');
  const p = t.split('|');
  if (p.length !== 4 || !env.TOKEN_SECRET) return null;
  const body = p.slice(0, 3).join('|');
  if (!safeEq(await hmac(env.TOKEN_SECRET, body), p[3]) || +p[2] < Date.now()) return null;
  return { role: p[0], palika: p[1] };
}

let ready = null;
function init(env) {
  ready ??= env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS records (coll TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (coll, id))'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS records_updated ON records (updated)'),
  ]).catch(e => { ready = null; throw e; });
  return ready;
}

const UPSERT = 'INSERT INTO records (coll, id, data, updated) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (coll, id) DO UPDATE SET data = excluded.data, updated = excluded.updated';
const okId = id => typeof id === 'string' && /^[\w-]{1,64}$/.test(id);

function publicView(coll, d) {
  if (coll === 'members') { const { phone, ...r } = d; return r; }          // member phones only for staff
  if (coll === 'articles' && d.status !== 'published') return null;
  if (coll === 'donors' && d.consent === false) return null;
  return d;
}
const prefixSame = (oldArr = [], newArr = []) =>
  newArr.length >= oldArr.length && JSON.stringify(newArr.slice(0, oldArr.length)) === JSON.stringify(oldArr);

async function getRec(env, coll, id) {
  const r = await env.DB.prepare('SELECT data FROM records WHERE coll = ?1 AND id = ?2').bind(coll, id).first();
  return r ? JSON.parse(r.data) : null;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    const path = url.pathname.slice(5);

    if (path === 'health') {
      if (!env.DB) return json({ app: 'jana-sambad', ok: false, error: 'D1 binding "DB" is missing — check wrangler.toml' });
      try { await init(env); } catch (e) { return json({ app: 'jana-sambad', ok: false, error: String(e.message || e) }); }
      const missing = ['ADMIN_PIN', 'TOKEN_SECRET'].filter(k => !env[k]);
      return json({ app: 'jana-sambad', ok: missing.length === 0, error: missing.length ? 'Missing secrets: ' + missing.join(', ') : undefined });
    }
    if (!env.DB) return json({ error: 'database not configured' }, 500);
    await init(env);

    const len = +(req.headers.get('content-length') || 0);
    if (len > MAX_BODY * 4) return json({ error: 'too large' }, 413);
    const user = await readToken(env, req);
    const staff = !!user && (user.role === 'superadmin' || user.role === 'lead');

    // ---- login with PIN
    if (path === 'login' && req.method === 'POST') {
      if (!env.TOKEN_SECRET) return json({ error: 'TOKEN_SECRET secret is not set in Cloudflare' }, 500);
      if (!env.ADMIN_PIN && !env.LEAD_PINS) return json({ error: 'ADMIN_PIN secret is not set in Cloudflare' }, 500);
      const { pin } = await req.json().catch(() => ({}));
      const p = String(pin || '').trim();
      let role = null, palika = '';
      if (env.ADMIN_PIN && safeEq(p, String(env.ADMIN_PIN).trim())) role = 'superadmin';
      else for (const pair of String(env.LEAD_PINS || '').split(',')) {
        const [pal, lp] = pair.split(':').map(x => (x || '').trim());
        if (pal && lp && safeEq(p, lp)) { role = 'lead'; palika = pal; break; }
      }
      if (!role) { await new Promise(r => setTimeout(r, 800)); return json({ error: 'wrong pin' }, 401); }
      return json({ role, palika, ...(await makeToken(env, role, palika)) });
    }

    // ---- changes since a timestamp
    if (path === 'sync' && req.method === 'GET') {
      const since = Math.max(0, +url.searchParams.get('since') || 0);
      const now = Date.now();
      const { results } = await env.DB.prepare('SELECT coll, id, data FROM records WHERE updated > ?1').bind(since).all();
      const items = [];
      for (const r of results) {
        let d = JSON.parse(r.data);
        if (!staff) { if (!PUBLIC_READ.has(r.coll)) continue; d = publicView(r.coll, d); if (!d) continue; }
        items.push({ coll: r.coll, id: r.id, data: d });
      }
      return json({ now, items });
    }

    // ---- a citizen's own help requests (id:key pairs kept on their phone)
    if (path === 'mine' && req.method === 'GET') {
      const pairs = (url.searchParams.get('pairs') || '').split(',').slice(0, 50).map(x => x.split(':')).filter(([i, k]) => okId(i) && k);
      if (!pairs.length) return json({ items: [] });
      const { results } = await env.DB.prepare(`SELECT data FROM records WHERE coll = 'help' AND id IN (${pairs.map((_, i) => '?' + (i + 1)).join(',')})`).bind(...pairs.map(p => p[0])).all();
      const want = Object.fromEntries(pairs);
      return json({ items: results.map(r => JSON.parse(r.data)).filter(d => d.key && safeEq(d.key, want[d.id] || '')) });
    }

    // ---- create / update one record
    if (path === 'put' && req.method === 'POST') {
      const text = await req.text();
      if (text.length > MAX_BODY) return json({ error: 'too large' }, 413);
      let body; try { body = JSON.parse(text); } catch { return json({ error: 'bad json' }, 400); }
      const { coll, item } = body || {};
      if (!COLLS.has(coll) || !item || !okId(item.id)) return json({ error: 'bad record' }, 400);
      const existing = await getRec(env, coll, item.id);
      let data;
      if (staff) data = item;
      else if (!existing && PUBLIC_CREATE.has(coll)) {
        data = { ...item, ts: Date.now() };
        if (coll === 'fb' && !['new', 'assigned'].includes(data.status)) data.status = 'new';
        if (coll === 'help') { if (!data.key) return json({ error: 'missing key' }, 400); data.status = 'new'; data.thread = []; }
        if (coll === 'volunteers') data.status = 'pending';
      } else if (existing && coll === 'help' && item.key && safeEq(String(item.key), existing.key || '')) {
        if (!prefixSame(existing.thread, item.thread)) return json({ error: 'thread conflict' }, 409);
        data = { ...existing, thread: item.thread.slice(0, existing.thread.length + 3).map((m, i) => i < existing.thread.length ? m : { ...m, side: 'c', ts: Date.now() }) };
      } else if (existing && coll === 'articles' && existing.status === 'published') {
        const cap = (o, n) => Math.min(Math.max(o, +n || 0), o + 20);
        if (!prefixSame(existing.comments, item.comments)) return json({ error: 'comment conflict' }, 409);
        data = { ...existing, views: cap(existing.views, item.views), comments: item.comments.slice(0, existing.comments.length + 3),
          sent: Object.fromEntries(['support', 'neutral', 'oppose'].map(k => [k, cap(existing.sent?.[k] || 0, item.sent?.[k])])) };
      } else return json({ error: 'not allowed — log in as staff' }, 403);
      await env.DB.prepare(UPSERT).bind(coll, item.id, JSON.stringify(data), Date.now()).run();
      return json({ ok: true });
    }

    // ---- bulk import (Super Admin only), used by "Load sample data"
    if (path === 'bulk' && req.method === 'POST') {
      if (user?.role !== 'superadmin') return json({ error: 'super admin only' }, 403);
      const { items } = await req.json().catch(() => ({}));
      if (!Array.isArray(items) || items.length > 200) return json({ error: 'bad items' }, 400);
      const now = Date.now();
      const stmts = items.filter(x => COLLS.has(x.coll) && okId(x.item?.id))
        .map(x => env.DB.prepare(UPSERT).bind(x.coll, x.item.id, JSON.stringify(x.item), now));
      if (stmts.length) await env.DB.batch(stmts);
      return json({ ok: true, n: stmts.length });
    }

    return json({ error: 'not found' }, 404);
  },
};
