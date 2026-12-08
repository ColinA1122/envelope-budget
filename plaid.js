// Plaid bank connection, through OTTO's own small Cloudflare Worker (plaid-worker.js), which holds the Plaid keys.
// No Firebase in here. The only DOM use is loading Plaid's own "Link" window when you connect a bank.

const LINK_JS = 'https://cdn.plaid.com/link/v2/stable/link-initialize.js';

// POST to the Worker with your sign-in token; returns the JSON reply or throws a plain-language error
export async function api(base, path, body, idToken, fetchFn = fetch) {
  if (!base) throw new Error('Add your Plaid helper address first (Settings → Bank connection (Plaid)).');
  let res;
  try { res = await fetchFn(base.replace(/\/+$/, '') + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + idToken }, body: JSON.stringify(body || {}) }) }
  catch (e) { throw new Error("Couldn't reach the Plaid helper. Check your internet connection and the helper address.") }
  let j = {}; try { j = await res.json() } catch (e) { }
  if (!res.ok || j.error) { const err = new Error(j.error || `The Plaid helper said ${res.status}`); err.code = j.code || ''; throw err }
  return j;
}

// load Plaid's Link script once
let linkLoading = null;
export function loadLink() {
  if (window.Plaid) return Promise.resolve(window.Plaid);
  return linkLoading ||= new Promise((ok, bad) => { const s = document.createElement('script'); s.src = LINK_JS; s.onload = () => ok(window.Plaid); s.onerror = () => { linkLoading = null; bad(new Error("Couldn't load Plaid's connect window. Check your internet connection.")) }; document.head.appendChild(s) });
}

// open Plaid's connect window; resolves { public_token, institution } or null if you closed it
export async function openLink(linkToken, receivedRedirectUri) {
  const P = await loadLink();
  return new Promise((ok, bad) => {
    const opts = { token: linkToken, onSuccess: (public_token, meta) => ok({ public_token, institution: meta?.institution?.name || '' }), onExit: (err) => err ? bad(new Error(err.display_message || err.error_message || 'Plaid closed with an error')) : ok(null) };
    if (receivedRedirectUri) opts.receivedRedirectUri = receivedRedirectUri;
    const h = P.create(opts); h.open();
  });
}

const cents = v => Math.round((+v || 0) * 100);
// Plaid transactions for one bank account -> the same import rows the file and SimpleFIN imports make.
// Plaid counts money out as positive, OTTO as negative. Pending ones are marked; a posted one says which pending one it replaces.
export function toRows(txns) {
  return txns.filter(t => t.amount).map(t => {
    const r = { date: t.pending ? (t.authorized || t.date) : t.date, amount: -cents(t.amount), payee: String(t.original || t.name || t.merchant || '').trim(), memo: '', fitid: 'pl:' + t.id };
    if (t.pending) r.pending = true;
    if (t.pendingId) r.replaces = 'pl:' + t.pendingId;
    return r;
  }).sort((x, y) => x.date < y.date ? -1 : x.date > y.date ? 1 : 0);
}

// Plaid's balance for an account, in OTTO's sign (credit card debt is negative)
export const balanceOf = a => { const v = cents(a.current); return a.type === 'credit' || a.type === 'loan' ? -v : v };
export const keyOf = (itemId, accountId) => 'pl|' + itemId + '|' + accountId;
