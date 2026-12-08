// SimpleFIN: read-only bank connection (https://www.simplefin.org/protocol.html).
// How it works:
//   1. You sign up at the SimpleFIN Bridge, connect your bank there, and copy a "setup token".
//   2. claim(token) trades that one-time token for an "access URL" (it has a username and password in it). Keep it private.
//   3. fetchAccounts(accessUrl, ...) returns your accounts, balances and posted transactions.
//   4. toRows(account) turns one account's transactions into the same rows a bank file import makes,
//      so they go through the same rules, review and duplicate checks.
// No DOM and no Firebase in here, so it can be tested on its own.

// The old bridge host redirects to the new one without CORS headers, so always talk to the new host.
const fixHost = u => u.replace('://bridge.simplefin.org', '://beta-bridge.simplefin.org');

export function decodeSetupToken(token) {
  const t = String(token || '').trim().replace(/\s+/g, '');
  let url; try { url = atob(t) } catch (e) { throw new Error("That doesn't look like a SimpleFIN setup token") }
  if (!/^https:\/\/\S+$/.test(url)) throw new Error("That doesn't look like a SimpleFIN setup token");
  return fixHost(url);
}

// POST to the claim URL; the reply body is the access URL. A token works only once.
export async function claim(token, fetchFn = fetch) {
  const res = await fetchFn(decodeSetupToken(token), { method: 'POST', headers: { 'Content-Length': '0' } });
  if (res.status === 403) throw new Error('That setup token was already used or is not valid. Make a new one in SimpleFIN Bridge.');
  if (!res.ok) throw new Error(`SimpleFIN said ${res.status}. Try again in a minute.`);
  const access = (await res.text()).trim();
  if (!/^https:\/\/[^:@/]+:[^@/]+@/.test(access)) throw new Error('SimpleFIN sent back something unexpected. Try a new setup token.');
  return fixHost(access);
}

// Browsers won't send a user:password inside a URL, so split it into a plain URL + an Authorization header.
export function splitAccess(accessUrl) {
  const u = new URL(fixHost(accessUrl));
  const auth = 'Basic ' + btoa(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`);
  u.username = ''; u.password = '';
  return { base: u.toString().replace(/\/$/, ''), auth };
}

const epoch = d => Math.floor(new Date(d + 'T00:00:00').getTime() / 1000);
export const dateOf = sec => { const d = new Date(sec * 1000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` };

// GET /accounts. SimpleFIN recommends at most 45 days per request and asks apps to stay under ~24 requests a day,
// so a longer range is split into 45-day pieces and merged.
// opts: { start: 'YYYY-MM-DD', end?: 'YYYY-MM-DD', balancesOnly?: bool, accounts?: [ids] }
export async function fetchAccounts(accessUrl, opts = {}, fetchFn = fetch) {
  const { base, auth } = splitAccess(accessUrl);
  const get = async (start, end) => {
    const q = new URLSearchParams({ version: '2' });
    if (start) q.set('start-date', String(epoch(start)));
    if (end) q.set('end-date', String(epoch(end)));
    if (opts.balancesOnly) q.set('balances-only', '1');
    for (const a of opts.accounts || []) q.append('account', a);
    let res;
    try { res = await fetchFn(`${base}/accounts?${q}`, { headers: { Authorization: auth } }) }
    catch (e) { throw new Error("Couldn't reach SimpleFIN. Check your internet connection.") }
    if (res.status === 403) throw new Error('SimpleFIN refused the connection. It may have been turned off in SimpleFIN Bridge; connect again with a new setup token.');
    if (res.status === 402) throw new Error('Your SimpleFIN Bridge subscription needs attention (payment required).');
    if (!res.ok) throw new Error(`SimpleFIN said ${res.status}. Try again later.`);
    return res.json();
  };
  const today = dateOf(Date.now() / 1000), end = opts.end || null;
  const chunks = [];
  if (!opts.start || opts.balancesOnly) chunks.push([opts.start || null, end]);
  else { let s = opts.start; const stop = end || addDay(today, 1); while (s < stop) { const e = minD(addDay(s, 45), stop); chunks.push([s, e]); s = e } }
  const out = { accounts: [], errors: [], connections: [] }, byId = new Map();
  for (const [s, e] of chunks) {
    const j = await get(s, e);
    out.errors.push(...errorsOf(j));
    for (const c of j.connections || []) if (!out.connections.some(x => x.conn_id === c.conn_id)) out.connections.push(c);
    for (const a of j.accounts || []) {
      const k = (a.conn_id || '') + '|' + a.id, have = byId.get(k);
      if (!have) { const copy = { ...a, transactions: [...(a.transactions || [])] }; byId.set(k, copy); out.accounts.push(copy) }
      else { const seen = new Set(have.transactions.map(t => t.id)); for (const t of a.transactions || []) if (!seen.has(t.id)) have.transactions.push(t); if (+a['balance-date'] >= +have['balance-date']) Object.assign(have, { balance: a.balance, 'available-balance': a['available-balance'], 'balance-date': a['balance-date'] }) }
    }
  }
  out.errors = [...new Set(out.errors)];
  return out;
}
const addDay = (d, n) => { const x = new Date(d + 'T12:00:00'); x.setDate(x.getDate() + n); return dateOf(x / 1000) };
const minD = (a, b) => a < b ? a : b;

// v2 uses errlist [{code,msg}], v1 used errors [string]
export function errorsOf(j) {
  const list = (j && j.errlist || []).map(e => e.msg || e.code).filter(Boolean);
  for (const e of (j && j.errors) || []) if (typeof e === 'string' && !list.includes(e)) list.push(e);
  return list;
}

const cents = v => Math.round(parseFloat(String(v ?? '0').replace(/[$,]/g, '')) * 100) || 0;
export const balanceOf = a => cents(a.balance);

// one SimpleFIN account -> import rows {date, amount (cents), payee, memo, fitid, pending?}.
// Pending ones come in too (marked pending, dated when the purchase happened); they turn into the posted version later.
export function toRows(a) {
  const rows = [];
  for (const t of a.transactions || []) {
    const pend = !!t.pending || !+t.posted, when = +t.transacted_at || +t.posted;
    if (!when) continue;
    const amount = cents(t.amount); if (!amount) continue;
    // the bank's own description is what your rename and category rules were written against
    const payee = String(t.description || t.payee || '').trim();
    const row = { date: dateOf(pend ? when : +t.posted), amount, payee, memo: String(t.memo || '').trim(), fitid: 'sf:' + t.id };
    if (pend) row.pending = true;
    rows.push(row);
  }
  return rows.sort((x, y) => x.date < y.date ? -1 : x.date > y.date ? 1 : 0);
}

// short info about each account, saved so the link screen can show them without asking SimpleFIN again
export const summary = (j) => (j.accounts || []).map(a => {
  const conn = (j.connections || []).find(c => c.conn_id === a.conn_id);
  return { id: a.id, conn: a.conn_id || '', name: a.name, org: conn?.name || a.org?.name || '', balance: balanceOf(a), date: dateOf(+a['balance-date']), currency: a.currency };
});
export const keyOf = a => (a.conn_id ?? a.conn ?? '') + '|' + a.id;
