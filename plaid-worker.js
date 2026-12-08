// OTTO bank connection through Plaid: a small Cloudflare Worker.
// Paste this whole file into the Worker's code editor and click Deploy.
// Settings → Variables and Secrets needs: PLAID_CLIENT_ID (text), PLAID_SECRET (secret), PLAID_ENV (text: production or sandbox).
// Nothing is stored here. Plaid's access tokens are encrypted with a key made from PLAID_SECRET and kept in your own
// budget; they only work through this Worker, and only for the person who linked them.

const ORIGINS = ['https://colina1122.github.io', 'http://localhost:8773'];
const PROJECT = 'envelope-budget-a9b1d';
const ALLOWED = ['colin.alexander1122@gmail.com', 'justyne.kozak@gmail.com'];
const REDIRECT = 'https://colina1122.github.io/envelope-budget/';

export default {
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
