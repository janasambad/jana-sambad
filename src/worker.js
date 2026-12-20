// Jana Sambad API — Cloudflare Worker + D1
// Static files in /public are served by Workers Assets; this script only handles /api/*.
//
// Runtime secrets (Worker → Settings → Variables and Secrets, type "Secret"):
//   ADMIN_PIN     Super Admin PIN (always works, even if no admin account exists)
//   TOKEN_SECRET  any long random text (signs login sessions)
//   LEAD_PINS     optional: "kmc:482913,pkr:771204" (palika PIN logins for leads)

const COLLS = new Set(['fb', 'help', 'donors', 'volunteers', 'articles', 'committees', 'members', 'tasks', 'settings']);
const PUBLIC_READ = new Set(['donors', 'articles', 'committees', 'members', 'settings']);
const PUBLIC_CREATE = new Set(['fb', 'help', 'donors', 'volunteers']);
const STAFF = new Set(['superadmin', 'lead']);
const MAX_BODY = 256 * 1024;

const json = (d, s = 200) => new Response(JSON.stringify(d), {
  status: s, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const enc = new TextEncoder();
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function hmac(secret, msg) {
  const k = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
}
function safeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function hashPw(pw, salt, iter) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  return b64(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: iter }, key, 256));
}
const iterOf = env => Math.min(100000, Math.max(5000, +(env.PBKDF2_ITER || 10000)));

async function makeToken(env, role, palika, uid = '') {
  const exp = Date.now() + 30 * 864e5;
  const body = `${role}|${palika || ''}|${exp}|${uid}`;
  return { token: body + '|' + await hmac(env.TOKEN_SECRET, body), exp };
}

let ready = null;
function init(env) {
  ready ??= env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS records (coll TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (coll, id))'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS records_updated ON records (updated)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated INTEGER NOT NULL)'),
  ]).catch(e => { ready = null; throw e; });
  return ready;
}

const UPSERT = 'INSERT INTO records (coll, id, data, updated) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (coll, id) DO UPDATE SET data = excluded.data, updated = excluded.updated';
const okId = id => typeof id === 'string' && /^[\w-]{1,64}$/.test(id);
const okUser = u => typeof u === 'string' && /^[a-z0-9_.]{3,30}$/.test(u);

async function getRec(env, coll, id) {
  const r = await env.DB.prepare('SELECT data FROM records WHERE coll = ?1 AND id = ?2').bind(coll, id).first();
  return r ? JSON.parse(r.data) : null;
}
async function putRec(env, coll, id, data) {
  await env.DB.prepare(UPSERT).bind(coll, id, JSON.stringify(data), Date.now()).run();
}
async function getUser(env, id) {
  const r = await env.DB.prepare('SELECT data FROM users WHERE id = ?1').bind(id).first();
  return r ? JSON.parse(r.data) : null;
}
async function saveUser(env, u) {
  await env.DB.prepare('INSERT INTO users (id, data, updated) VALUES (?1, ?2, ?3) ON CONFLICT (id) DO UPDATE SET data = excluded.data, updated = excluded.updated')
    .bind(u.id, JSON.stringify(u), Date.now()).run();
}
const pubUser = u => ({ id: u.id, name: u.name, phone: u.phone, role: u.role, palika: u.palika || '', status: u.status, request: u.request || null, created: u.created });

// Token → current user. Account roles are re-read from the database on every request,
// so an approval, role change or disable takes effect immediately.
async function readToken(env, req) {
  const t = (req.headers.get('authorization') || '').replace(/^Bearer /, '');
  const p = t.split('|');
  if (p.length !== 5 || !env.TOKEN_SECRET) return null;
  const body = p.slice(0, 4).join('|');
  if (!safeEq(await hmac(env.TOKEN_SECRET, body), p[4]) || +p[2] < Date.now()) return null;
  if (!p[3]) return { role: p[0], palika: p[1], uid: '', name: p[0] === 'superadmin' ? 'Super Admin' : 'Committee Lead' };
  const u = await getUser(env, p[3]);
  if (!u || u.status !== 'active') return null;
  return { role: u.role, palika: u.palika || '', uid: u.id, name: u.name, phone: u.phone, user: u };
}

function publicView(coll, d, me) {
  if (coll === 'members') { const { phone, ...r } = d; return r; }      // member phones only for staff
  if (coll === 'articles' && d.status !== 'published' && !(me?.uid && d.authorUid === me.uid)) return null;
  if (coll === 'donors' && d.consent === false) return null;
  return d;
}
const prefixSame = (oldArr = [], newArr = []) =>
  Array.isArray(newArr) && newArr.length >= oldArr.length && JSON.stringify(newArr.slice(0, oldArr.length)) === JSON.stringify(oldArr);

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
    if (!env.TOKEN_SECRET) return json({ error: 'TOKEN_SECRET secret is not set in Cloudflare' }, 500);
    await init(env);
    if (+(req.headers.get('content-length') || 0) > MAX_BODY * 4) return json({ error: 'too large' }, 413);

    const me = await readToken(env, req);
    const staff = !!me && STAFF.has(me.role);
    const body = req.method === 'POST' ? await req.text().then(t => {
      if (t.length > MAX_BODY) throw new Error('too large');
      try { return JSON.parse(t || '{}'); } catch { return null; }
    }).catch(() => null) : null;
    if (req.method === 'POST' && !body) return json({ error: 'bad request' }, 400);

    // ---------- accounts ----------
    if (path === 'signup' && req.method === 'POST') {
      const id = String(body.username || '').trim().toLowerCase();
      const pw = String(body.password || '');
      const name = String(body.name || '').trim().slice(0, 80);
      const phone = String(body.phone || '').replace(/\D/g, '').slice(-10);
      if (!okUser(id)) return json({ error: 'Username: 3–30 letters, numbers, _ or . (small letters)' }, 400);
      if (pw.length < 6) return json({ error: 'Password must be at least 6 characters' }, 400);
      if (!name) return json({ error: 'Name is required' }, 400);
      if (await getUser(env, id)) return json({ error: 'This username is already taken' }, 409);
      const salt = crypto.randomUUID(), iter = iterOf(env);
      const u = { id, name, phone, role: 'citizen', palika: '', status: 'active', created: Date.now(), salt, iter, hash: await hashPw(pw, salt, iter), request: null };
      if (body.member) {
        const r = body.member;
        u.request = { status: 'pending', ts: Date.now(), palika: String(r.palika || '').slice(0, 10), ward: +r.ward || 0, cid: String(r.cid || '').slice(0, 64), mrole: String(r.mrole || 'member').slice(0, 20), note: String(r.note || '').slice(0, 300) };
      }
      await saveUser(env, u);
      return json({ me: pubUser(u), ...(await makeToken(env, u.role, u.palika, u.id)) });
    }

    if (path === 'login' && req.method === 'POST') {
      if (body.pin != null) {
        const p = String(body.pin).trim();
        let role = null, palika = '';
        if (env.ADMIN_PIN && safeEq(p, String(env.ADMIN_PIN).trim())) role = 'superadmin';
        else for (const pair of String(env.LEAD_PINS || '').split(',')) {
          const [pal, lp] = pair.split(':').map(x => (x || '').trim());
          if (pal && lp && safeEq(p, lp)) { role = 'lead'; palika = pal; break; }
        }
        if (!role) { await sleep(800); return json({ error: 'wrong pin' }, 401); }
        return json({ me: { id: '', name: role === 'superadmin' ? 'Super Admin' : 'Committee Lead', role, palika, status: 'active' }, ...(await makeToken(env, role, palika)) });
      }
      const id = String(body.username || '').trim().toLowerCase();
      const u = okUser(id) ? await getUser(env, id) : null;
      if (!u || !safeEq(await hashPw(String(body.password || ''), u.salt, u.iter), u.hash)) { await sleep(800); return json({ error: 'Wrong username or password' }, 401); }
      if (u.status !== 'active') return json({ error: 'This account is disabled. Contact the admin.' }, 403);
      return json({ me: pubUser(u), ...(await makeToken(env, u.role, u.palika, u.id)) });
    }

    if (path === 'me' && req.method === 'GET') {
      if (!me) return json({ error: 'not logged in' }, 401);
      return json({ me: me.user ? pubUser(me.user) : { id: '', name: me.name, role: me.role, palika: me.palika, status: 'active' } });
    }

    if (path === 'password' && req.method === 'POST') {
      if (!me?.user) return json({ error: 'not logged in' }, 401);
      const u = me.user;
      if (!safeEq(await hashPw(String(body.old || ''), u.salt, u.iter), u.hash)) { await sleep(800); return json({ error: 'Current password is wrong' }, 403); }
      if (String(body.new || '').length < 6) return json({ error: 'Password must be at least 6 characters' }, 400);
      u.salt = crypto.randomUUID(); u.iter = iterOf(env); u.hash = await hashPw(String(body.new), u.salt, u.iter);
      await saveUser(env, u);
      return json({ ok: true });
    }

    if (path === 'users') {
      if (me?.role !== 'superadmin') return json({ error: 'super admin only' }, 403);
      if (req.method === 'GET') {
        const { results } = await env.DB.prepare('SELECT data FROM users ORDER BY updated DESC').all();
        return json({ users: results.map(r => pubUser(JSON.parse(r.data))) });
      }
      const u = await getUser(env, String(body.id || ''));
      if (!u) return json({ error: 'user not found' }, 404);
      if (body.action === 'approve' && u.request) {
        const r = u.request;
        u.role = STAFF.has(body.role) ? body.role : 'lead';
        u.palika = r.palika; r.status = 'approved'; r.by = me.name; r.at = Date.now();
        if (r.cid) await putRec(env, 'members', 'm-' + u.id, { id: 'm-' + u.id, cid: r.cid, name: u.name, role: r.mrole || 'member', phone: u.phone, uid: u.id });
      } else if (body.action === 'reject' && u.request) {
        u.request.status = 'rejected'; u.request.at = Date.now();
      } else if (body.action === 'set') {
        if (['superadmin', 'lead', 'citizen'].includes(body.role)) u.role = body.role;
        if (typeof body.palika === 'string') u.palika = body.palika.slice(0, 10);
        if (['active', 'disabled'].includes(body.status)) u.status = body.status;
        if (body.password) {
          if (String(body.password).length < 6) return json({ error: 'Password must be at least 6 characters' }, 400);
          u.salt = crypto.randomUUID(); u.iter = iterOf(env); u.hash = await hashPw(String(body.password), u.salt, u.iter);
        }
      } else return json({ error: 'bad action' }, 400);
      await saveUser(env, u);
      return json({ ok: true, user: pubUser(u) });
    }

    // ---------- data ----------
    if (path === 'sync' && req.method === 'GET') {
      const since = Math.max(0, +url.searchParams.get('since') || 0);
      const now = Date.now();
      const { results } = await env.DB.prepare('SELECT coll, id, data FROM records WHERE updated > ?1').bind(since).all();
      const items = [];
      for (const r of results) {
        let d = JSON.parse(r.data);
        if (!staff) { if (!PUBLIC_READ.has(r.coll)) continue; d = publicView(r.coll, d, me); if (!d) continue; }
        items.push({ coll: r.coll, id: r.id, data: d });
      }
      return json({ now, items });
    }

    // a citizen's own help requests: by secret key kept on the phone, and by account
    if (path === 'mine' && req.method === 'GET') {
      const pairs = (url.searchParams.get('pairs') || '').split(',').slice(0, 50).map(x => x.split(':')).filter(([i, k]) => okId(i) && k);
      const out = new Map();
      if (pairs.length) {
        const { results } = await env.DB.prepare(`SELECT data FROM records WHERE coll = 'help' AND id IN (${pairs.map((_, i) => '?' + (i + 1)).join(',')})`).bind(...pairs.map(p => p[0])).all();
        const want = Object.fromEntries(pairs);
        for (const r of results) { const d = JSON.parse(r.data); if (d.key && safeEq(d.key, want[d.id] || '')) out.set(d.id, d); }
      }
      if (me?.uid) {
        const { results } = await env.DB.prepare(`SELECT data FROM records WHERE coll = 'help' AND json_extract(data, '$.uid') = ?1`).bind(me.uid).all();
        for (const r of results) { const d = JSON.parse(r.data); out.set(d.id, d); }
      }
      return json({ items: [...out.values()] });
    }

    if (path === 'put' && req.method === 'POST') {
      const { coll, item } = body;
      if (!COLLS.has(coll) || !item || typeof item !== 'object' || !okId(item.id)) return json({ error: 'bad record' }, 400);
      const existing = await getRec(env, coll, item.id);
      let data;
      if (staff) data = item;
      else if (!existing && PUBLIC_CREATE.has(coll)) {
        data = { ...item, ts: Date.now() };
        if (me?.uid) data.uid = me.uid; else delete data.uid;
        if (coll === 'fb' && !['new', 'assigned'].includes(data.status)) data.status = 'new';
        if (coll === 'help') { if (!data.key) return json({ error: 'missing key' }, 400); data.status = 'new'; data.thread = []; }
        if (coll === 'volunteers') data.status = 'pending';
      } else if (!existing && coll === 'articles' && me?.uid) {
        // any account can write a suggestion article; it waits for review
        data = { ...item, status: 'review', author: me.name, authorUid: me.uid, ts: Date.now(), views: 0,
          sent: { support: 0, neutral: 0, oppose: 0 }, comments: [] };
      } else if (existing && coll === 'articles' && me?.uid && existing.authorUid === me.uid && existing.status !== 'published') {
        data = { ...existing, title: item.title, body: item.body, topic: item.topic, status: 'review' };
      } else if (existing && coll === 'help' && ((item.key && safeEq(String(item.key), existing.key || '')) || (me?.uid && existing.uid === me.uid))) {
        if (!prefixSame(existing.thread, item.thread)) return json({ error: 'thread conflict' }, 409);
        data = { ...existing, thread: item.thread.slice(0, existing.thread.length + 3).map((m, i) => i < existing.thread.length ? m : { ...m, side: 'c', ts: Date.now() }) };
      } else if (existing && coll === 'articles' && existing.status === 'published') {
        const cap = (o, n) => Math.min(Math.max(o, +n || 0), o + 20);
        if (!prefixSame(existing.comments, item.comments)) return json({ error: 'comment conflict' }, 409);
        data = { ...existing, views: cap(existing.views, item.views), comments: item.comments.slice(0, existing.comments.length + 3),
          sent: Object.fromEntries(['support', 'neutral', 'oppose'].map(k => [k, cap(existing.sent?.[k] || 0, item.sent?.[k])])) };
      } else return json({ error: me ? 'not allowed for your account' : 'please log in' }, 403);
      await putRec(env, coll, item.id, data);
      return json({ ok: true });
    }

    if (path === 'bulk' && req.method === 'POST') {
      if (me?.role !== 'superadmin') return json({ error: 'super admin only' }, 403);
      const { items } = body;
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
