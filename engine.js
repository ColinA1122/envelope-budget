// Envelope Budget engine: pure budget math (no DOM, no Firebase) so it can be tested on its own.
// Money is stored in integer cents. Months are 'YYYY-MM', dates 'YYYY-MM-DD'.

export const pad = n => String(n).padStart(2, '0');
export const ymOf = d => d.slice(0, 7);
export const addM = (ym, n) => { let [y, m] = ym.split('-').map(Number); m += n; while (m > 12) { m -= 12; y++ } while (m < 1) { m += 12; y-- } return `${y}-${pad(m)}` };
export const mDiff = (a, b) => { const [y1, m1] = a.split('-').map(Number), [y2, m2] = b.split('-').map(Number); return (y2 - y1) * 12 + (m2 - m1) };
export const dstr = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const todayStr = () => dstr(new Date());
export const parseD = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d) };
export const addDays = (s, n) => { const d = parseD(s); d.setDate(d.getDate() + n); return dstr(d) };
export const daysBetween = (a, b) => Math.round((parseD(b) - parseD(a)) / 864e5);
export const lastDay = ym => { const [y, m] = ym.split('-').map(Number); return new Date(y, m, 0).getDate() };
export const countWeekday = (ym, wd) => { const [y, m] = ym.split('-').map(Number); let n = 0; for (let d = 1; d <= lastDay(ym); d++) if (new Date(y, m - 1, d).getDay() === wd) n++; return n };
export const uid = () => Math.random().toString(36).slice(2, 10);

// ---------- accounts ----------
export const TYPES = ['Checking', 'Savings', 'Cash', 'Credit Card', 'Line of Credit', 'Asset', 'Liability'];
export const TRACKING = ['Asset', 'Liability'];
export const CREDIT = ['Credit Card', 'Line of Credit'];
export const normType = t => t === 'Credit card' ? 'Credit Card' : (TYPES.includes(t) ? t : 'Checking');
export const isCredit = a => !!a && CREDIT.includes(normType(a.type));
export const onBudget = a => !!a && !TRACKING.includes(normType(a.type));
export const ccId = accId => 'cc:' + accId;
export const isCC = id => typeof id === 'string' && id.startsWith('cc:');

// a transaction's category lines (split-aware)
export const lines = t => (t.splits && t.splits.length) ? t.splits.map(s => ({ catId: s.catId ?? null, amount: s.amount || 0, memo: s.memo || '' })) : [{ catId: t.catId ?? null, amount: t.amount || 0 }];

export const goalOf = c => c.goal || (c.target ? { kind: 'monthly', amount: c.target, mode: 'set', legacy: true } : null);

// ---------- core monthly ledger ----------
// Returns {months:[...], m: {ym: {cats:{id:{carry,assigned,activity,available,cash,credit,cashOver,creditOver}}, income, cashOver, rta, assignedTotal, futureAssigned}}}
export function compute(S, upto) {
  const acc = new Map(S.accounts.map(a => [a.id, a]));
  const catIds = S.groups.flatMap(g => g.cats.map(c => c.id));
  const known = new Set(catIds);
  const cards = S.accounts.filter(isCredit);
  const income = {}, cash = {}, credit = {}, pay = {};
  let first = upto;
  const bump = (o, m, k, v) => { (o[m] ||= {})[k] = (o[m][k] || 0) + v };
  for (const t of S.txns) {
    const a = acc.get(t.accountId); if (!a || !onBudget(a) || !t.date) continue;
    const m = ymOf(t.date); if (m < first) first = m;
    const cr = isCredit(a);
    if (cr && t.payee === 'Starting balance' && t.catId !== 'rta') continue; // existing card debt: shows up as an underfunded payment category, not spending
    if (t.transferAcct) {
      const o = acc.get(t.transferAcct);
      if (o && onBudget(o)) { if (cr && !isCredit(o) && t.amount > 0) bump(pay, m, a.id, t.amount); continue }
    }
    for (const l of lines(t)) {
      if (l.catId === 'rta') { if (cr && t.payee === 'Starting balance' && l.amount < 0) continue; income[m] = (income[m] || 0) + l.amount; continue }
      if (isCC(l.catId)) { bump(cash, m, l.catId, l.amount); continue }
      const c = known.has(l.catId) ? l.catId : 'unc';
      if (cr) { const o = ((credit[m] ||= {})[c] ||= {}); o[a.id] = (o[a.id] || 0) + l.amount }
      else bump(cash, m, c, l.amount);
    }
  }
  for (const k in S.assigned) if (k < first && Object.values(S.assigned[k] || {}).some(v => v)) first = k;
  let totalAssigned = 0; for (const k in S.assigned) for (const id in S.assigned[k]) totalAssigned += S.assigned[k][id] || 0;
  const out = { first, months: [], m: {} };
  const ids = [...catIds, 'unc'];
  let prev = {}, cumIncome = 0, cumAssigned = 0, cumCashOver = 0;
  for (let m = first; m <= upto; m = addM(m, 1)) {
    const A = S.assigned[m] || {}, cats = {}; let monthCashOver = 0; const ccAct = {};
    for (const id of ids) {
      const carry = Math.max(0, prev[id]?.available || 0), a = A[id] || 0, cashA = cash[m]?.[id] || 0;
      const cr = credit[m]?.[id] || {}; let crTot = 0; for (const k in cr) crTot += cr[k];
      const avail = carry + a + cashA + crTot; let creditOver = 0, cashOver = 0;
      if (avail < 0) { const over = -avail; creditOver = Math.min(over, Math.max(0, -crTot)); cashOver = over - creditOver }
      let rem = creditOver;
      for (const k in cr) { let f = cr[k]; if (f < 0 && rem > 0) { const take = Math.min(rem, -f); f += take; rem -= take } ccAct[k] = (ccAct[k] || 0) - f }
      monthCashOver += cashOver;
      cats[id] = { carry, assigned: a, activity: cashA + crTot, available: avail, cash: cashA, credit: crTot, cashOver, creditOver };
    }
    for (const c of cards) {
      const id = ccId(c.id), carry = Math.max(0, prev[id]?.available || 0), a = A[id] || 0;
      const act = (ccAct[c.id] || 0) - (pay[m]?.[c.id] || 0) + (cash[m]?.[id] || 0);
      const avail = carry + a + act, cashOver = avail < 0 ? -avail : 0;
      monthCashOver += cashOver;
      cats[id] = { carry, assigned: a, activity: act, available: avail, cash: act, credit: 0, cashOver, creditOver: 0, moved: ccAct[c.id] || 0, payments: -(pay[m]?.[c.id] || 0) };
    }
    cumIncome += income[m] || 0;
    let asg = 0; for (const id in A) asg += A[id] || 0; cumAssigned += asg;
    out.m[m] = { cats, income: income[m] || 0, assignedMonth: asg, cashOverPrev: cumCashOver, rta: cumIncome - totalAssigned - cumCashOver, futureAssigned: totalAssigned - cumAssigned, leftoverRta: cumIncome - (income[m] || 0) - (cumAssigned - asg) - cumCashOver };
    cumCashOver += monthCashOver;
    out.m[m].cashOver = monthCashOver;
    out.months.push(m);
    prev = cats;
  }
  return out;
}

export const cell = (L, m, id) => L.m[m]?.cats[id] || { carry: 0, assigned: 0, activity: 0, available: 0, cash: 0, credit: 0, cashOver: 0, creditOver: 0 };

// ---------- account balances ----------
export function balances(S, upto) {
  const r = {}; for (const a of S.accounts) r[a.id] = { cleared: 0, uncleared: 0, working: 0 };
  for (const t of S.txns) { const b = r[t.accountId]; if (!b || (upto && t.date > upto)) continue; if (t.cleared === 'c' || t.cleared === 'r') b.cleared += t.amount; else b.uncleared += t.amount; b.working += t.amount }
  return r;
}

// ---------- targets ----------
// Returns {required, need, progress (0-1), overfunded, snoozed, label}
export function goalCalc(S, L, c, m, extra = {}) {
  const g = goalOf(c); if (!g) return null;
  const x = cell(L, m, c.id), a = x.assigned, carry = x.carry;
  if (c.snooze === m) return { required: 0, need: 0, progress: 1, overfunded: false, snoozed: true, label: 'Snoozed this month' };
  const amt = g.amount || 0; if (!amt && g.kind !== 'payoff') return null;
  const monthly = per => {
    const required = g.mode === 'refill' ? Math.max(0, per - carry) : per;
    const need = Math.max(0, required - a);
    const progress = per ? Math.min(1, (g.mode === 'refill' ? carry + a : a) / per) : 1;
    return { required, need, progress, per };
  };
  let r;
  if (g.kind === 'weekly') { const per = amt * countWeekday(m, g.wd ?? 0); r = monthly(per); r.label = `${g.mode === 'refill' ? 'Refill up to' : 'Set aside'} ${fmt(amt)} each ${WD[g.wd ?? 0]}` }
  else if (g.kind === 'monthly') { r = monthly(amt); r.label = `${g.mode === 'refill' ? 'Refill up to' : 'Set aside'} ${fmt(amt)} each month${g.day ? ` by the ${ord(g.day)}` : ''}` }
  else if (g.kind === 'payoff') {
    const owed = Math.max(0, -(extra.cardBalance || 0));
    if (g.mode === 'full') { const required = Math.max(0, owed - carry); r = { required, need: Math.max(0, required - a), progress: owed ? Math.min(1, (carry + a) / owed) : 1, label: 'Pay off the balance each month' } }
    else { r = monthly(amt); r.label = `Pay ${fmt(amt)} each month` }
  } else {
    let D = g.due ? ymOf(g.due) : null; const interval = g.kind === 'yearly' ? 12 * (g.every || 1) : g.repeat === 'monthly' ? (g.every || 1) : g.repeat === 'yearly' ? 12 * (g.every || 1) : 0;
    let start = g.start || m;
    if (D && interval) { while (D < m) D = addM(D, interval); start = addM(D, -interval + 1) }
    if (g.mode === 'have' && !D) { const required = Math.max(0, amt - carry); r = { required, need: Math.max(0, required - a), progress: Math.min(1, Math.max(0, x.available) / amt), label: `Have a balance of ${fmt(amt)}` } }
    else {
      const left = D ? Math.max(1, mDiff(m, D) + 1) : 1;
      let before = 0;
      if (g.mode === 'set') { if (start < m) for (let k = start; k < m; k = addM(k, 1)) before += (S.assigned[k] || {})[c.id] || 0 }
      else before = carry;
      const remaining = Math.max(0, amt - before);
      const required = Math.ceil(remaining / left);
      const progress = Math.min(1, Math.max(0, (g.mode === 'set' ? before + a : carry + a)) / amt);
      r = { required, need: Math.max(0, required - a), progress, label: `${g.mode === 'set' ? 'Set aside' : g.mode === 'have' ? 'Have a balance of' : g.mode === 'refill' ? 'Refill up to' : 'Fill up to'} ${fmt(amt)}${D ? ` by ${monthName(D)}` : ''}${interval ? (g.kind === 'yearly' ? ' every year' : interval % 12 === 0 ? (interval === 12 ? ' every year' : ` every ${interval / 12} years`) : interval === 1 ? ' every month' : ` every ${interval} months`) : ''}` };
      r.monthsLeft = left; r.dueMonth = D;
    }
  }
  r.overfunded = a > r.required && (r.required > 0 || g.mode === 'set');
  r.extra = Math.max(0, a - r.required);
  if ((g.kind === 'monthly' || g.kind === 'weekly') && g.mode === 'refill') { r.extra = Math.max(0, carry + a - (r.per || amt)); r.overfunded = r.extra > 0 }
  return r;
}

const WD = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const WEEKDAYS = WD;
export const ord = n => n === 31 ? 'last day' : n + (['th', 'st', 'nd', 'rd'][(n % 100 - 20) % 10] || ['th', 'st', 'nd', 'rd'][n % 100] || 'th');
const F = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
export const fmt = c => F.format((c || 0) / 100);
export const monthName = (ym, short) => { const [y, m] = ym.split('-').map(Number); return new Date(y, m - 1, 1).toLocaleString('en-US', short ? { month: 'short', year: 'numeric' } : { month: 'long', year: 'numeric' }) };

// upcoming scheduled outflows per category inside month m (from `from` date onward)
export function upcoming(S, m, from) {
  const out = {};
  for (const s of S.scheduled || []) {
    let d = s.date, guard = 0;
    while (d && ymOf(d) <= m && guard++ < 400) {
      if (ymOf(d) === m && d >= from) for (const l of lines(s)) if (l.amount < 0 && l.catId && l.catId !== 'rta') out[l.catId] = (out[l.catId] || 0) - l.amount;
      d = nextDate(d, s.freq, s.dom);
    }
  }
  return out;
}

// what a category still needs this month (target need, or upcoming scheduled + overspending)
export function needOf(S, L, c, m, today, extra) {
  const x = cell(L, m, c.id);
  const g = goalCalc(S, L, c, m, extra);
  let need = g ? g.need : 0;
  if (!g && m >= ymOf(today)) { const up = (extra && extra.up || {})[c.id] || 0; if (up) need = Math.max(0, up - Math.max(0, x.available)) }
  if (x.available < 0) need = Math.max(need, -x.available);
  return need;
}

// ---------- scheduled transactions ----------
export const FREQS = [['once', 'Never (one time)'], ['daily', 'Daily'], ['weekly', 'Weekly'], ['biweekly', 'Every other week'], ['twiceMonth', 'Twice a month'], ['every4weeks', 'Every 4 weeks'], ['monthly', 'Monthly'], ['every2months', 'Every other month'], ['every3months', 'Every 3 months'], ['every4months', 'Every 4 months'], ['twiceYear', 'Twice a year'], ['yearly', 'Yearly'], ['every2years', 'Every other year']];
export function nextDate(d, freq, dom) {
  const day = dom || +d.slice(8, 10);
  const mon = n => { const ym = addM(ymOf(d), n); return `${ym}-${pad(Math.min(day, lastDay(ym)))}` };
  switch (freq) {
    case 'daily': return addDays(d, 1); case 'weekly': return addDays(d, 7); case 'biweekly': return addDays(d, 14); case 'every4weeks': return addDays(d, 28);
    case 'twiceMonth': { const dd = +d.slice(8, 10), ym = ymOf(d), ld = lastDay(ym); if (dd < 15) return `${ym}-15`; if (dd < ld) return `${ym}-${pad(ld)}`; return `${addM(ym, 1)}-15` }
    case 'monthly': return mon(1); case 'every2months': return mon(2); case 'every3months': return mon(3); case 'every4months': return mon(4); case 'twiceYear': return mon(6); case 'yearly': return mon(12); case 'every2years': return mon(24);
    default: return null;
  }
}
// turn due scheduled transactions into real ones. Ids are deterministic so two devices never double-enter.
export function enterDue(S, today) {
  let changed = false; const have = new Set(S.txns.map(t => t.id)); const keep = [];
  for (const s of S.scheduled || []) {
    let guard = 0;
    while (s.date && s.date <= today && guard++ < 400) {
      const id = 's' + s.id + s.date.replace(/-/g, '');
      if (!have.has(id)) { for (const t of materialize(S, s, s.date, id)) { S.txns.push(t); have.add(t.id) } }
      s.date = nextDate(s.date, s.freq, s.dom); changed = true;
    }
    if (s.date) keep.push(s); else changed = true;
  }
  if (changed) S.scheduled = keep;
  return changed;
}
export function materialize(S, s, date, id) {
  const acc = S.accounts.find(a => a.id === s.accountId);
  const base = { id, date, accountId: s.accountId, payee: s.payee || '', catId: s.catId ?? null, memo: s.memo || '', amount: s.amount, cleared: acc && normType(acc.type) === 'Cash' ? 'c' : 'u', approved: true, flag: s.flag || '' };
  if (s.splits && s.splits.length) base.splits = s.splits.map(x => ({ ...x })), base.catId = 'split';
  if (s.transferAcct) { const [a, b] = transferPair(S, base, s.transferAcct, id + 'x'); return [a, b] }
  return [base];
}
export function transferPair(S, t, toAcc, otherId) {
  const from = S.accounts.find(a => a.id === t.accountId), to = S.accounts.find(a => a.id === toAcc);
  const needsCat = onBudget(from) !== onBudget(to);
  const a = { ...t, transferAcct: toAcc, transferId: otherId, payee: 'Transfer : ' + (to?.name || ''), catId: needsCat && onBudget(from) ? (t.catId && t.catId !== 'rta' ? t.catId : null) : null };
  delete a.splits;
  const b = { id: otherId, date: t.date, accountId: toAcc, payee: 'Transfer : ' + (from?.name || ''), memo: t.memo || '', amount: -t.amount, cleared: 'u', approved: true, flag: '', transferAcct: t.accountId, transferId: t.id, catId: needsCat && onBudget(to) ? (t.catId && t.catId !== 'rta' ? t.catId : null) : null };
  return [a, b];
}

// ---------- age of money (first in, first out across on-budget cash) ----------
export function ageOfMoney(S, uptoDate) {
  const acc = new Map(S.accounts.map(a => [a.id, a]));
  const ins = [], outs = [];
  for (const t of S.txns) {
    const a = acc.get(t.accountId); if (!a || !onBudget(a) || isCredit(a) || (uptoDate && t.date > uptoDate)) continue;
    if (t.transferAcct) { const o = acc.get(t.transferAcct); if (o && onBudget(o) && !isCredit(o)) continue; if (t.amount < 0) outs.push({ d: t.date, v: -t.amount }); continue }
    let inc = 0, sp = 0; for (const l of lines(t)) { if (l.catId === 'rta' && l.amount > 0) inc += l.amount; else if (l.amount < 0) sp -= l.amount; else if (l.amount > 0) sp -= l.amount }
    if (inc > 0) ins.push({ d: t.date, v: inc }); if (sp > 0) outs.push({ d: t.date, v: sp });
  }
  ins.sort((a, b) => a.d < b.d ? -1 : 1); outs.sort((a, b) => a.d < b.d ? -1 : 1);
  const ages = []; let i = 0, left = ins[0]?.v || 0;
  for (const o of outs) {
    let need = o.v, w = 0, got = 0;
    while (need > 0 && i < ins.length) { if (ins[i].d > o.d) break; const take = Math.min(need, left); w += take * daysBetween(ins[i].d, o.d); got += take; need -= take; left -= take; if (left <= 0) { i++; left = ins[i]?.v || 0 } }
    if (got > 0) ages.push({ d: o.d, age: w / got });
  }
  if (!ages.length) return null;
  const last = ages.slice(-10); return Math.round(last.reduce((s, x) => s + x.age, 0) / last.length);
}

// ---------- auto-assign ----------
// returns {catId: newAssignedCents} for the chosen option, limited to ids
export function autoAssign(S, L, m, opt, ids, today, extra) {
  const res = {}; const cats = allCats(S, true).filter(c => ids.includes(c.id));
  const prevM = addM(m, -1), A = id => (S.assigned[m] || {})[id] || 0;
  const hist = (id, n, f) => { let s = 0, k = 0; for (let i = 1; i <= n; i++) { const mm = addM(m, -i); if (mm < L.first) break; s += f(mm, id); k++ } return k ? Math.round(s / k) : 0 };
  if (opt === 'underfunded') {
    let left = Math.max(0, L.m[m].rta);
    // like YNAB: overspending first, then whatever is due soonest
    const list = cats.map(c => ({ c, n: needOf(S, L, c, m, today, { ...extra, cardBalance: extra?.cards?.[c.id] }), due: cell(L, m, c.id).available < 0 ? '0000' : dueDateOf(S, c, m, today) })).filter(x => x.n > 0).sort((a, b) => a.due < b.due ? -1 : a.due > b.due ? 1 : 0);
    for (const x of list) { const v = Math.min(x.n, left); if (v > 0) { res[x.c.id] = A(x.c.id) + v; left -= v } }
  }
  else if (opt === 'lastAssigned') for (const c of cats) res[c.id] = (S.assigned[prevM] || {})[c.id] || 0;
  else if (opt === 'lastSpent') for (const c of cats) res[c.id] = Math.max(0, -(cell(L, prevM, c.id).activity));
  else if (opt === 'avgAssigned') for (const c of cats) res[c.id] = hist(c.id, 12, (mm, id) => (S.assigned[mm] || {})[id] || 0);
  else if (opt === 'avgSpent') for (const c of cats) res[c.id] = Math.max(0, hist(c.id, 12, (mm, id) => -cell(L, mm, id).activity));
  else if (opt === 'reduceOver') for (const c of cats) { const g = goalCalc(S, L, c, m, { cardBalance: extra?.cards?.[c.id] }); if (g && g.overfunded) res[c.id] = Math.max(g.required, A(c.id) - Math.max(0, cell(L, m, c.id).available)) }
  else if (opt === 'resetAvail') for (const c of cats) { const av = cell(L, m, c.id).available; if (av > 0) res[c.id] = A(c.id) - av }
  else if (opt === 'resetAssigned') for (const c of cats) res[c.id] = 0;
  for (const k in res) if (res[k] === A(k)) delete res[k];
  return res;
}
// when a category's money is next needed in month m (YYYY-MM-DD). Used to fill the soonest bills first when money is short.
export function dueDateOf(S, c, m, today) {
  const end = `${m}-${pad(lastDay(m))}`, from = today && ymOf(today) === m ? today : `${m}-01`;
  const day = d => `${m}-${pad(Math.min(d, lastDay(m)))}`;
  const g = goalOf(c);
  if (g && c.snooze !== m) {
    if (g.kind === 'monthly' || (g.kind === 'payoff' && g.day)) return g.day ? day(g.day) : end;
    if (g.kind === 'weekly') { for (let d = from; ymOf(d) === m; d = addDays(d, 1)) if (parseD(d).getDay() === (g.wd ?? 0)) return d; return end }
    if (g.due) {
      const interval = g.kind === 'yearly' ? 12 * (g.every || 1) : g.repeat === 'monthly' ? (g.every || 1) : g.repeat === 'yearly' ? 12 * (g.every || 1) : 0;
      let D = ymOf(g.due); if (interval) while (D < m) D = addM(D, interval);
      return D === m ? day(+g.due.slice(8, 10) || 31) : D < m ? `${m}-01` : `${D}-${g.due.slice(8, 10) || '28'}`;
    }
    return end;
  }
  // no target: the next scheduled payment for this category this month
  let best = null;
  for (const s of S.scheduled || []) {
    if (!lines(s).some(l => l.catId === c.id && l.amount < 0)) continue;
    let d = s.date, guard = 0; while (d && d < from && guard++ < 400) d = nextDate(d, s.freq, s.dom);
    if (d && ymOf(d) === m && (!best || d < best)) best = d;
  }
  return best || end;
}
export function allCats(S, includeCC) {
  const r = S.groups.flatMap(g => g.cats.map(c => ({ ...c, group: g.id })));
  if (includeCC) for (const a of S.accounts.filter(a => isCredit(a) && !a.closed)) r.unshift({ id: ccId(a.id), name: a.name + ' Payment', cc: a.id, ...(S.ccMeta?.[a.id] || {}) });
  return r;
}

// ---------- file import (CSV / OFX / QFX) ----------
export function parseCSV(text) {
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { f += '"'; i++ } else q = false } else f += ch }
    else if (ch === '"') q = true; else if (ch === ',' || ch === ';' && !text.includes(',')) { row.push(f); f = '' }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(f); if (row.some(x => x.trim())) rows.push(row); row = []; f = '' }
    else f += ch;
  }
  row.push(f); if (row.some(x => x.trim())) rows.push(row);
  return rows.map(r => r.map(x => x.trim()));
}
export function guessColumns(header) {
  const h = header.map(x => x.toLowerCase());
  const find = (...keys) => h.findIndex(x => keys.some(k => x.includes(k)));
  let date = h.findIndex(x => /post|transaction date|^date/.test(x)); if (date < 0) date = find('date');
  return { date, payee: find('payee', 'description', 'merchant', 'name', 'details'), memo: find('memo', 'note', 'reference'), amount: h.findIndex(x => /amount/.test(x) && !/balance/.test(x)), out: find('debit', 'withdraw', 'outflow', 'payment'), in: find('credit', 'deposit', 'inflow') };
}
export function parseAmount(s) {
  if (s == null) return NaN; s = String(s).trim(); if (!s) return 0;
  let neg = /^\(.*\)$/.test(s) || /^-/.test(s) || /-$/.test(s) || /\bDR\b/i.test(s);
  s = s.replace(/[()$€£\s,]|CR|DR/gi, '').replace(/-/g, '');
  const v = Math.round(parseFloat(s) * 100); if (isNaN(v)) return NaN; return neg ? -v : v;
}
export function parseDate(s, fmtHint) {
  s = (s || '').trim(); let m;
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/))) return `${m[1]}-${pad(+m[2])}-${pad(+m[3])}`;
  if ((m = s.match(/^(\d{4})(\d{2})(\d{2})/))) return `${m[1]}-${m[2]}-${m[3]}`;
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/))) { let y = +m[3]; if (y < 100) y += 2000; const [a, b] = fmtHint === 'dmy' ? [+m[2], +m[1]] : [+m[1], +m[2]]; if (a > 12) return `${y}-${pad(b)}-${pad(a)}`; return `${y}-${pad(a)}-${pad(b)}` }
  const d = new Date(s); return isNaN(d) ? null : dstr(d);
}
// bank JSON exports, e.g. {"PostedTransactions":[{"Date","Description","Withdrawal","Deposit"}], "PendingTransactions":[...]}
// pending transactions are left out: they come in once they post.
export function parseBankJSON(text) {
  let o; try { o = JSON.parse(text) } catch (e) { return null }
  const isTx = x => x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).some(k => /date/i.test(k));
  let list = Array.isArray(o) ? o : null;
  if (!list && o && typeof o === 'object') { const ks = Object.keys(o).filter(k => Array.isArray(o[k]) && o[k].some(isTx)); const k = ks.find(k => /posted|transactions|items|data/i.test(k) && !/pending/i.test(k)) || ks.find(k => !/pending/i.test(k)); list = k ? o[k] : null }
  if (!list) return null;
  const pick = (x, re) => { const k = Object.keys(x).find(k => re.test(k)); return k == null ? '' : x[k] };
  const out = [];
  for (const x of list) {
    if (!isTx(x)) continue;
    const date = parseDate(String(pick(x, /^(posted ?date|transaction ?date|date)$/i) || pick(x, /date/i) || '')); if (!date) continue;
    const amtRaw = pick(x, /^amount$/i); let amount;
    if (amtRaw !== '' && amtRaw != null) amount = typeof amtRaw === 'number' ? Math.round(amtRaw * 100) : parseAmount(amtRaw);
    else { const w = pick(x, /withdraw|debit|outflow/i), d = pick(x, /deposit|credit|inflow/i); amount = Math.abs(parseAmount(String(d ?? '')) || 0) - Math.abs(parseAmount(String(w ?? '')) || 0) }
    if (!amount || isNaN(amount)) continue;
    const payee = String(pick(x, /^(description|payee|name|merchant|merchant ?name)$/i) || pick(x, /desc|payee|merchant/i) || '').trim();
    const memo = String(pick(x, /^(memo|note|notes)$/i) || '').trim(); const id = pick(x, /^(id|transaction ?id|fitid|reference)$/i);
    out.push({ date, amount, payee, memo, ...(id ? { fitid: String(id) } : {}) });
  }
  return out;
}
export function parseOFX(text) {
  const out = []; const re = /<STMTTRN>([\s\S]*?)(?:<\/STMTTRN>|(?=<STMTTRN>)|(?=<\/BANKTRANLIST>))/gi; let m;
  const tag = (b, t) => { const r = new RegExp('<' + t + '>([^<\\r\\n]*)', 'i').exec(b); return r ? r[1].trim() : '' };
  while ((m = re.exec(text))) { const b = m[1]; out.push({ date: parseDate(tag(b, 'DTPOSTED')), amount: parseAmount(tag(b, 'TRNAMT')), payee: decode(tag(b, 'NAME') || tag(b, 'PAYEE')), memo: decode(tag(b, 'MEMO')), fitid: tag(b, 'FITID') }) }
  return out.filter(x => x.date && !isNaN(x.amount));
}
const decode = s => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
export const cleanPayee = s => (s || '').replace(/\s+/g, ' ').trim();
// rows: [{date,amount,payee,memo,fitid}] -> {add:[txns], matched:n, dupes:n}
export function planImport(S, accountId, rows) {
  const mine = S.txns.filter(t => t.accountId === accountId);
  const ids = new Set(mine.flatMap(t => [t.importId, t.importAlt]).filter(Boolean));
  const free = mine.filter(t => !t.importId);
  // the same transaction can arrive from a bank file, SimpleFIN and Plaid; match them across sources (same amount, within 3 days)
  const src = id => /^f:sf:/.test(id || '') ? 'sf' : /^f:pl:/.test(id || '') ? 'pl' : 'file';
  const srcs = t => [t.importId, t.importAlt].filter(Boolean).map(src);
  const other = mine.filter(t => t.importId);
  const seen = {}; const add = [], match = []; let dupes = 0;
  const memory = payeeMemory(S);
  for (const r of rows) {
    const key = `${r.date}|${r.amount}|${r.payee}`; seen[key] = (seen[key] || 0) + 1;
    const importId = r.fitid ? 'f:' + r.fitid : 'h:' + key + '|' + seen[key];
    if (ids.has(importId)) { dupes++; continue }
    const i = free.findIndex(t => t.amount === r.amount && Math.abs(daysBetween(t.date, r.date)) <= 10);
    if (i >= 0) { match.push({ id: free[i].id, importId, pending: !!r.pending }); free.splice(i, 1); continue }
    let j = -1, best = 99; other.forEach((t, k) => { const dd = Math.abs(daysBetween(t.date, r.date)); if (t.amount === r.amount && !srcs(t).includes(src(importId)) && dd <= 3 && dd < best) { j = k; best = dd } });
    if (j >= 0) { match.push({ id: other[j].id, importId, alt: true, pending: !!r.pending }); other.splice(j, 1); continue }
    const payee = applyRules(S, cleanPayee(r.payee));
    const mem = memory[payee.toLowerCase()];
    const nt = { id: uid(), date: r.date, accountId, payee, memo: r.memo || '', amount: r.amount, catId: mem ? mem : null, cleared: r.pending ? 'u' : 'c', approved: false, flag: '', importId, importPayee: r.payee };
    if (r.pending) nt.sfPending = true;
    add.push(nt);
  }
  return { add, match, dupes };
}

// Pending bank charges already in the budget (sfPending) vs. a fresh bank feed for that account.
// - still pending: amount/date follow the bank
// - posted (same id, or a new posted charge with the same amount, or same store within 30% for tips): becomes that posted charge, keeping your category and notes
// - gone from the feed with nothing posted: the hold was dropped, so it is removed (only if the feed covers its date)
// Returns { update: [{id, set}], remove: [ids], rows: feed rows still to import }
export function planPending(S, accountId, rows, coveredFrom) {
  const pend = S.txns.filter(t => t.accountId === accountId && t.sfPending);
  const known = new Set(S.txns.filter(t => t.accountId === accountId).flatMap(t => [t.importId, t.importAlt]).filter(Boolean));
  let left = [...rows]; const update = [], remove = [];
  const fid = r => 'f:' + r.fitid, key = p => String(p || '').toLowerCase().replace(/[^a-z]/g, '').slice(0, 6);
  const take = r => { left = left.filter(x => x !== r) };
  const posted = (t, r, alt) => { const set = { amount: r.amount, date: r.date, cleared: t.cleared === 'r' ? 'r' : 'c', sfPending: false, importId: fid(r) }; if (alt) set.importAlt = t.importId; if (t.splits && r.amount !== t.amount) delete set.amount; update.push({ id: t.id, set }); take(r) };
  for (const t of pend) {
    const same = left.find(r => fid(r) === t.importId);
    if (same && !same.pending) { posted(t, same, false); continue }
    if (same) { const set = {}; if (same.amount !== t.amount && !t.splits) set.amount = same.amount; if (same.date !== t.date) set.date = same.date; if (Object.keys(set).length) update.push({ id: t.id, set }); take(same); continue }
    const cands = left.filter(r => !r.pending && r.fitid && !known.has(fid(r)) && Math.sign(r.amount) === Math.sign(t.amount) && daysBetween(t.date, r.date) >= -2 && daysBetween(t.date, r.date) <= 10);
    const near = (a, b) => Math.abs(daysBetween(t.date, a.date)) - Math.abs(daysBetween(t.date, b.date));
    let m = cands.filter(r => r.amount === t.amount).sort(near)[0];
    if (!m) m = cands.filter(r => key(r.payee) && key(r.payee) === key(t.importPayee) && Math.abs(r.amount - t.amount) <= Math.abs(t.amount) * 0.3).sort(near)[0];
    if (m) { posted(t, m, true); continue }
    if (!coveredFrom || t.date >= coveredFrom) remove.push(t.id);
  }
  return { update, remove, rows: left };
}
// Plaid sends changes only (added / modified / removed). Posted charges name the pending one they replace.
// - a posted charge that replaces a pending one here: becomes it, keeping your category and notes
// - modified: amount and date follow the bank (not for reconciled or split ones)
// - removed: a pending charge the bank dropped is deleted (posted ones are left alone)
// Returns { update: [{id, set}], remove: [ids], rows: added rows still to import }
export function planPlaid(S, accountId, added, modified, removedIds) {
  const mine = S.txns.filter(t => t.accountId === accountId), update = [], remove = [], rows = [];
  const byId = id => mine.find(t => t.importId === 'f:' + id || t.importAlt === 'f:' + id);
  const done = new Set();
  for (const r of added) {
    const t = r.replaces ? mine.find(x => x.importId === 'f:' + r.replaces && x.sfPending && !done.has(x.id)) : null;
    if (!t) { rows.push(r); continue }
    const set = { date: r.date, cleared: t.cleared === 'r' ? 'r' : 'c', sfPending: false, importId: 'f:' + r.fitid, importAlt: t.importId };
    if (!t.splits) set.amount = r.amount;
    update.push({ id: t.id, set }); done.add(t.id);
  }
  for (const r of modified) {
    const t = byId(r.fitid); if (!t || done.has(t.id) || t.cleared === 'r') continue;
    const set = {}; if (!t.splits && t.amount !== r.amount) set.amount = r.amount; if (t.date !== r.date) set.date = r.date;
    if (Object.keys(set).length) update.push({ id: t.id, set });
  }
  for (const id of removedIds) { const t = byId('pl:' + id); if (t && t.sfPending && !done.has(t.id)) remove.push(t.id) }
  return { update, remove, rows };
}
export function applyRules(S, p) { for (const r of S.payeeRules || []) if (r.match && p.toLowerCase().includes(r.match.toLowerCase())) return r.to; return p }
export function payeeMemory(S) {
  const m = {}; const sorted = [...S.txns].sort((a, b) => a.date < b.date ? -1 : 1);
  for (const t of sorted) if (t.payee && t.catId && t.catId !== 'split' && !t.transferAcct && t.payee !== 'Starting balance') m[t.payee.toLowerCase()] = t.catId;
  return m;
}

// ---------- reflect helpers ----------
export function spendingBy(S, from, to) { // {catId: cents spent (positive)} in [from,to] months, on-budget, excluding transfers between budget accts
  const acc = new Map(S.accounts.map(a => [a.id, a])); const r = {};
  for (const t of S.txns) {
    const a = acc.get(t.accountId); if (!a || !onBudget(a)) continue; const m = ymOf(t.date); if (m < from || m > to) continue;
    if (t.transferAcct && onBudget(acc.get(t.transferAcct))) continue;
    for (const l of lines(t)) if (l.catId && l.catId !== 'rta' && !isCC(l.catId)) r[l.catId] = (r[l.catId] || 0) - l.amount;
  }
  return r;
}
export function netWorthSeries(S, months) {
  // an account added with a starting balance already existed before that day: count it at that balance in earlier months, not $0
  const sb = {}; for (const t of S.txns) if (t.payee === 'Starting balance' && (!sb[t.accountId] || t.date < sb[t.accountId].date)) sb[t.accountId] = t;
  const first = {}; for (const t of S.txns) if (!first[t.accountId] || t.date < first[t.accountId]) first[t.accountId] = t.date;
  return months.map(m => { const end = `${m}-31`; let assets = 0, debts = 0; const b = {}; for (const t of S.txns) if (t.date <= end) b[t.accountId] = (b[t.accountId] || 0) + t.amount; for (const a of S.accounts) { let v = b[a.id] || 0; const s = sb[a.id]; if (s && s.date > end && first[a.id] === s.date) v = s.amount; if (v >= 0) assets += v; else debts += v } return { m, assets, debts, net: assets + debts } });
}
