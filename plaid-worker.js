// OTTO bank connection through Plaid: a small Cloudflare Worker.
// Paste this whole file into the Worker's code editor and click Deploy.
// Settings → Variables and Secrets needs: PLAID_CLIENT_ID (text), PLAID_SECRET (secret), PLAID_ENV (text: production or sandbox).
// Plaid's access tokens are encrypted with a key made from PLAID_SECRET and kept in your own budget; they only work
// through this Worker, and only for the person who linked them.
// Phone notifications (optional): bind a KV namespace as OTTO_KV and add a cron trigger (every 15 minutes). The Worker then
// keeps, per person, their phone's push address and a copy of their (still encrypted) bank tokens, checks the banks on that
// schedule and sends a notification for each new transaction. Its own push keys (VAPID) are made and kept in OTTO_KV.

const ORIGINS = ['https://colina1122.github.io', 'http://localhost:8773'];
const PROJECT = 'envelope-budget-a9b1d';
const ALLOWED = ['colin.alexander1122@gmail.com', 'justyne.kozak@gmail.com'];
const REDIRECT = 'https://colina1122.github.io/envelope-budget/';

export default {
  async scheduled(ev, env, ctx) { if (env.OTTO_KV && env.PLAID_SECRET) ctx.waitUntil(pushRound(env)) },
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const cors = { 'Access-Control-Allow-Origin': ORIGINS.includes(origin) ? origin : ORIGINS[0], 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Vary': 'Origin' };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    const reply = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
    if (req.method !== 'POST') return reply({ ok: true, msg: 'OTTO Plaid helper is running.' });
    try {
      if (!env.PLAID_CLIENT_ID || !env.PLAID_SECRET) return reply({ error: 'The Worker is missing PLAID_CLIENT_ID or PLAID_SECRET.' }, 500);
      const user = await verifyUser(req.headers.get('Authorization'));
      const body = await req.json().catch(() => ({}));
      const path = new URL(req.url).pathname.replace(/\/+$/, '');
      const plaid = (ep, data) => callPlaid(env, ep, data);
      const open = async tok => decrypt(env, tok, user.uid);

      if (path === '/link-token') {
        const data = { client_name: 'OTTO', language: 'en', country_codes: ['US'], user: { client_user_id: user.uid }, redirect_uri: REDIRECT };
        if (body.tok) data.access_token = await open(body.tok); // fix a connection that needs you to log in again
        else { data.products = ['transactions']; data.transactions = { days_requested: 365 } }
        const r = await plaid('/link/token/create', data);
        return reply({ link_token: r.link_token });
      }
      if (path === '/exchange') {
        const r = await plaid('/item/public_token/exchange', { public_token: body.public_token });
        return reply({ item_id: r.item_id, tok: await encrypt(env, r.access_token, user.uid) });
      }
      if (path === '/accounts') {
        const r = await plaid('/accounts/get', { access_token: await open(body.tok) });
        let org = body.institution || '';
        if (!org && r.item?.institution_id) { try { org = (await plaid('/institutions/get_by_id', { institution_id: r.item.institution_id, country_codes: ['US'] })).institution.name } catch (e) { } }
        return reply({ org, accounts: r.accounts.map(a => ({ id: a.account_id, name: a.name, mask: a.mask, type: a.type, subtype: a.subtype, current: a.balances.current, available: a.balances.available })) });
      }
      if (path === '/refresh') { await plaid('/transactions/refresh', { access_token: await open(body.tok) }); return reply({ ok: true }) }
      if (path === '/sync') {
        // all changes since the saved cursor; the app saves the new cursor only after it has imported them
        const access_token = await open(body.tok); let cursor = body.cursor || undefined; const out = { added: [], modified: [], removed: [] };
        for (let i = 0; i < 20; i++) {
          const r = await plaid('/transactions/sync', { access_token, cursor, count: 500, options: { include_original_description: true } });
          out.added.push(...r.added.map(slim)); out.modified.push(...r.modified.map(slim)); out.removed.push(...r.removed.map(x => x.transaction_id));
          cursor = r.next_cursor; if (!r.has_more) break;
        }
        return reply({ ...out, cursor });
      }
      if (path.startsWith('/push/')) return reply(await pushApi(env, user, path, body));
      if (path === '/remove') { try { await plaid('/item/remove', { access_token: await open(body.tok) }) } catch (e) { } return reply({ ok: true }) }
      return reply({ error: 'Unknown request' }, 404);
    } catch (e) {
      return reply({ error: e.message || String(e), code: e.code || '' }, e.status || 400);
    }
  }
};

const slim = t => ({ id: t.transaction_id, account: t.account_id, amount: t.amount, date: t.date, authorized: t.authorized_date, pending: t.pending, pendingId: t.pending_transaction_id, name: t.name, merchant: t.merchant_name, original: t.original_description });

async function callPlaid(env, ep, data) {
  const host = (env.PLAID_ENV || 'production') === 'sandbox' ? 'https://sandbox.plaid.com' : 'https://production.plaid.com';
  const res = await fetch(host + ep, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_id: env.PLAID_CLIENT_ID, secret: env.PLAID_SECRET, ...data }) });
  const j = await res.json();
  if (!res.ok) { const err = new Error(j.display_message || j.error_message || 'Plaid error'); err.code = j.error_code; err.status = 400; throw err }
  return j;
}

// ---------- Firebase sign-in check (Google's public keys, RS256) ----------
const b64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')), c => c.charCodeAt(0));
let keyCache = { at: 0, keys: [] };
async function verifyUser(h) {
  const fail = m => { const e = new Error(m); e.status = 401; return e };
  const tok = (h || '').replace(/^Bearer\s+/i, ''); const parts = tok.split('.'); if (parts.length !== 3) throw fail('Please sign in to OTTO again.');
  const head = JSON.parse(new TextDecoder().decode(b64u(parts[0]))), p = JSON.parse(new TextDecoder().decode(b64u(parts[1])));
  if (Date.now() - keyCache.at > 3600e3) { const r = await fetch('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'); keyCache = { at: Date.now(), keys: (await r.json()).keys } }
  const jwk = keyCache.keys.find(k => k.kid === head.kid); if (!jwk || head.alg !== 'RS256') throw fail('Please sign in to OTTO again.');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
  const now = Date.now() / 1000;
  if (!ok || p.aud !== PROJECT || p.iss !== 'https://securetoken.google.com/' + PROJECT || p.exp < now || !p.sub) throw fail('Please sign in to OTTO again.');
  if (!ALLOWED.includes((p.email || '').toLowerCase()) || p.email_verified === false) throw fail('This Google account is not allowed to use the bank connection.');
  return { uid: p.sub, email: p.email };
}

// ---------- access token encryption (AES-GCM, tied to the signed-in user) ----------
async function aesKey(env) { const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('otto-plaid-token|' + env.PLAID_SECRET)); return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']) }
const toB64 = u => btoa(String.fromCharCode(...u));
async function encrypt(env, text, uid) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(uid) }, await aesKey(env), new TextEncoder().encode(text)));
  return toB64(iv) + '.' + toB64(ct);
}
async function decrypt(env, tok, uid) {
  try { const [iv, ct] = String(tok || '').split('.').map(s => Uint8Array.from(atob(s), c => c.charCodeAt(0))); return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(uid) }, await aesKey(env), ct)) }
  catch (e) { const err = new Error('This bank connection needs to be set up again (Settings → Bank connection).'); err.status = 400; throw err }
}

// ---------- phone notifications (Web Push, RFC 8291 + VAPID) ----------
// KV 'vapid' = { pub, jwk }   KV 'u:<uid>' = { uid, subs:[{ endpoint, keys:{ p256dh, auth } }], items:[{ id, tok, org, accts:{ plaidAccountId: name }, cursor }] }
const enc = s => new TextEncoder().encode(s);
const b64url = u => toB64(typeof u === 'string' ? enc(u) : u).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length } return o };
async function vapidKeys(env) {
  let v = await env.OTTO_KV.get('vapid', 'json');
  if (!v) {
    const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    v = { pub: b64url(new Uint8Array(await crypto.subtle.exportKey('raw', k.publicKey))), jwk: await crypto.subtle.exportKey('jwk', k.privateKey) };
    await env.OTTO_KV.put('vapid', JSON.stringify(v));
  }
  return v;
}
async function hkdf(salt, ikm, info, bytes) { const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']); return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, bytes * 8)) }
// send one notification; returns the push service's HTTP status
async function sendPush(env, sub, msg) {
  const v = await vapidKeys(env), u = new URL(sub.endpoint);
  const head = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' })), claims = b64url(JSON.stringify({ aud: u.origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'mailto:' + ALLOWED[0] }));
  const sk = await crypto.subtle.importKey('jwk', v.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const jwt = head + '.' + claims + '.' + b64url(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, sk, enc(head + '.' + claims))));
  // encrypt the message for this phone (aes128gcm)
  const uaPub = b64u(sub.keys.p256dh), auth = b64u(sub.keys.auth);
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));
  const ikm = await hkdf(auth, shared, cat(enc('WebPush: info\0'), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc('Content-Encoding: aes128gcm\0'), 16), nonce = await hkdf(salt, ikm, enc('Content-Encoding: nonce\0'), 12);
  const ck = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, ck, cat(enc(JSON.stringify(msg)), new Uint8Array([2]))));
  const body = cat(salt, new Uint8Array([0, 0, 16, 0, 65]), asPub, ct);
  const r = await fetch(sub.endpoint, { method: 'POST', headers: { Authorization: `vapid t=${jwt}, k=${v.pub}`, 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'normal' }, body });
  return r.status;
}
// read all changes after a cursor (max 10 pages); returns { added, cursor }
async function syncAll(env, access_token, cursor) {
  const added = [];
  for (let i = 0; i < 10; i++) {
    const r = await callPlaid(env, '/transactions/sync', { access_token, cursor: cursor || undefined, count: 500 });
    added.push(...r.added); cursor = r.next_cursor; if (!r.has_more) break;
  }
  return { added, cursor };
}
// keep the cursor of items we already watch; start new ones at "now" so old transactions don't all notify at once
async function mergeItems(env, uid, old, items) {
  const out = [];
  for (const it of (items || []).slice(0, 10)) {
    if (!it?.id || !it.tok) continue;
    const prev = (old || []).find(x => x.id === it.id && x.tok === it.tok);
    let cursor = prev?.cursor || '';
    if (!cursor) { try { cursor = (await syncAll(env, await decrypt(env, it.tok, uid), '')).cursor } catch (e) { } }
    out.push({ id: String(it.id), tok: String(it.tok), org: String(it.org || '').slice(0, 60), accts: Object.fromEntries(Object.entries(it.accts || {}).slice(0, 20).map(([k, n]) => [String(k), String(n).slice(0, 40)])), cursor });
  }
  return out;
}
async function pushApi(env, user, path, body) {
  if (!env.OTTO_KV) { const e = new Error("Notifications aren't set up on the Plaid helper yet (it needs its OTTO_KV storage)."); e.status = 400; throw e }
  const key = 'u:' + user.uid, rec = (await env.OTTO_KV.get(key, 'json')) || { uid: user.uid, subs: [], items: [] };
  if (path === '/push/key') return { key: (await vapidKeys(env)).pub };
  if (path === '/push/subscribe') {
    const s = body.sub;
    if (s) {
      if (!/^https:\/\//.test(s.endpoint || '') || !s.keys?.p256dh || !s.keys?.auth) { const e = new Error('That phone subscription looks wrong.'); e.status = 400; throw e }
      rec.subs = [...rec.subs.filter(x => x.endpoint !== s.endpoint), { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } }].slice(-6);
    }
    if (body.items) rec.items = await mergeItems(env, user.uid, rec.items, body.items);
    await env.OTTO_KV.put(key, JSON.stringify(rec));
    return { ok: true, phones: rec.subs.length, banks: rec.items.length };
  }
  if (path === '/push/unsubscribe') {
    rec.subs = rec.subs.filter(x => x.endpoint !== body.endpoint);
    if (rec.subs.length) await env.OTTO_KV.put(key, JSON.stringify(rec)); else await env.OTTO_KV.delete(key);
    return { ok: true, phones: rec.subs.length };
  }
  if (path === '/push/test') {
    const subs = body.endpoint ? rec.subs.filter(x => x.endpoint === body.endpoint) : rec.subs;
    if (!subs.length) { const e = new Error('This phone is not signed up for notifications yet. Turn them on first.'); e.status = 400; throw e }
    const st = []; for (const s of subs) st.push(await sendPush(env, s, { title: 'OTTO', body: 'Notifications are working ✓ You\'ll get one when a new transaction shows up.', tag: 'otto-test' }));
    return { ok: st.every(x => x < 300), status: st };
  }
  const e = new Error('Unknown request'); e.status = 404; throw e;
}
const money = c => '$' + Math.abs(c).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function lineFor(t, acctName) {
  const who = String(t.merchant_name || t.name || 'Bank').slice(0, 40), amt = Math.round(t.amount * 100) / 100;
  return (amt > 0 ? `${money(amt)} at ${who}` : `+${money(amt)} from ${who}`) + ` · ${acctName}${t.pending ? ' (pending)' : ''}`;
}
// the cron: check every watched bank and notify about new transactions
async function pushRound(env) {
  const list = await env.OTTO_KV.list({ prefix: 'u:' });
  for (const k of list.keys) {
    const rec = await env.OTTO_KV.get(k.name, 'json'); if (!rec?.subs?.length) continue;
    let changed = false; const lines = [];
    for (const it of rec.items || []) {
      try {
        const r = await syncAll(env, await decrypt(env, it.tok, rec.uid), it.cursor);
        // a posted charge that replaces a pending one was already announced
        if (it.cursor) for (const t of r.added) if (it.accts[t.account_id] && !t.pending_transaction_id && t.amount) lines.push(lineFor(t, it.accts[t.account_id]));
        if (r.cursor && r.cursor !== it.cursor) { it.cursor = r.cursor; changed = true }
      } catch (e) { }
    }
    if (lines.length) {
      const msg = lines.length <= 3 ? null : { title: `OTTO · ${lines.length} new transactions`, body: lines.slice(0, 4).join('\n') + (lines.length > 4 ? `\n…and ${lines.length - 4} more` : ''), tag: 'otto-tx' };
      const keep = [];
      for (const s of rec.subs) {
        let gone = false;
        for (const m of msg ? [msg] : lines.map(l => ({ title: 'OTTO · New transaction', body: l }))) { try { const st = await sendPush(env, s, m); if (st === 404 || st === 410) { gone = true; break } } catch (e) { } }
        if (!gone) keep.push(s); else changed = true;
      }
      rec.subs = keep;
    }
    if (changed) await env.OTTO_KV.put(k.name, JSON.stringify(rec));
  }
}
