// OTTO: finds recurring bills and subscriptions in your transaction history. No DOM; testable in Node.
import { daysBetween, addDays, onBudget, lines } from './engine.js';
import { normPayee } from './categorize.js';

// [key, label, min gap, max gap, months per charge (for the monthly cost)]
const CADENCE = [
  ['weekly', 'Weekly', 5, 9, 12 / 52],
  ['biweekly', 'Every 2 weeks', 12, 17, 12 / 26],
  ['monthly', 'Monthly', 25, 36, 1],
  ['quarterly', 'Every 3 months', 80, 100, 3],
  ['yearly', 'Yearly', 340, 390, 12],
];
const SUBS = /netflix|spotify|hulu|disney|youtube|apple\.com|apple music|icloud|itunes|google (one|storage|play)|amazon prime|prime video|audible|kindle|hbo|\bmax\b|paramount|peacock|crunchyroll|sirius|pandora|tidal|chatgpt|openai|claude|anthropic|adobe|microsoft|xbox|playstation|nintendo|dropbox|patreon|onlyfans|substack|nyt|new york times|wsj|washington post|duolingo|headspace|calm|nordvpn|expressvpn|1password|lastpass|canva|grammarly|notion|github|discord|twitch|planet fitness|gym|fitness|peloton|strava|siriusxm|simplefin/i;
const SUBCAT = /subscri|stream|software|membership|apps?\b|music|gym/i;
const BILLGRP = /bill|utilit|insur|housing|rent|mortgage|loan|phone|internet|fixed/i;
const SPEND = /dining|restaurant|food|grocer|gas\b|fuel|coffee|snack|shopping|clothing|household|entertain|fun money|misc/i;
const median = a => { const s = [...a].sort((x, y) => x - y), n = s.length; return n ? (n % 2 ? s[n >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2) : 0 };

// returns { items: [...active], stopped: [...], hidden: [...], monthly: total monthly cost in cents (active only) }
export function findRecurring(S, today, hiddenKeys = []) {
  const accts = new Map(S.accounts.map(a => [a.id, a]));
  const catInfo = {}; for (const g of S.groups) for (const c of g.cats) catInfo[c.id] = { name: c.name, group: g.name };
  const groups = new Map();
  for (const t of S.txns) {
    const a = accts.get(t.accountId);
    if (!a || !onBudget(a) || t.amount >= 0 || !t.date) continue;
    if (t.transferAcct || t.payee === 'Starting balance' || /^Reconciliation/i.test(t.payee || '')) continue;
    const key = normPayee(t.payee) || normPayee(t.importPayee); if (!key) continue;
    (groups.get(key) || groups.set(key, []).get(key)).push(t);
  }
  const hide = new Set(hiddenKeys), out = [];
  for (const [key, list] of groups) {
    // one charge per day at most (a refund and recharge on the same day count once)
    const byDay = new Map(); for (const t of list) byDay.set(t.date, (byDay.get(t.date) || 0) + t.amount);
    const days = [...byDay.keys()].sort(); if (days.length < 2) continue;
    const gaps = days.slice(1).map((d, i) => daysBetween(days[i], d)), mg = median(gaps);
    const cad = CADENCE.find(c => mg >= c[2] && mg <= c[3]); if (!cad) continue;
    const fit = gaps.filter(g => g >= cad[2] && g <= cad[3]).length / gaps.length;
    const need = cad[0] === 'weekly' ? 4 : cad[0] === 'biweekly' ? 3 : 2;
    if (days.length < need || fit < 0.7) continue;
    const amts = days.map(d => -byDay.get(d)), med = median(amts), last = amts[amts.length - 1];
    const spread = Math.max(...amts.map(v => Math.abs(v - med))) / (med || 1);
    // newest category used for this payee
    const latest = [...list].sort((x, y) => x.date < y.date ? 1 : -1)[0];
    const catId = latest.catId && latest.catId !== 'split' ? latest.catId : (lines(latest).find(l => l.catId && l.catId !== 'rta') || {}).catId;
    const ci = catInfo[catId] || {};
    const billish = BILLGRP.test(ci.group || '') || BILLGRP.test(ci.name || '') || SUBCAT.test(ci.name || '') || SUBS.test(latest.payee || '');
    // everyday spending (restaurants, groceries, gas...) only counts with the exact same amount at least 3 times
    if (!SUBS.test(latest.payee || '') && (SPEND.test(ci.name || '') || SPEND.test(ci.group || '')) && (spread > 0.01 || days.length < 3)) continue;
    if (!billish && days.length < 3 && spread > 0.01) continue;
    // weekly/biweekly charges at the same store are usually just shopping; keep only steady amounts there
    if (spread > 0.25 && !billish) continue;
    if ((cad[0] === 'weekly' || cad[0] === 'biweekly') && spread > 0.1 && !billish) continue;
    const lastDate = days[days.length - 1];
    const next = cad[0] === 'monthly' ? addMonthSameDay(lastDate) : addDays(lastDate, Math.round(mg));
    const late = daysBetween(next, today);
    const stopped = late > Math.max(10, mg * 0.5);
    const amount = spread <= 0.05 ? last : Math.round(med);
    const kind = SUBS.test(latest.payee || '') || SUBCAT.test(ci.name || '') || SUBCAT.test(ci.group || '') || (!BILLGRP.test((ci.group || '') + ' ' + (ci.name || '')) && spread <= 0.01 && amount < 10000) ? 'sub' : 'bill';
    out.push({ key, payee: latest.payee, catId, catName: ci.name || '', cadence: cad[0], cadenceLabel: cad[1], amount, varies: spread > 0.05, low: Math.min(...amts), high: Math.max(...amts), count: days.length, lastDate, last, next, late, stopped, kind, monthly: Math.round(amount / cad[4]), accountId: latest.accountId });
  }
  out.sort((a, b) => b.monthly - a.monthly);
  const items = out.filter(x => !x.stopped && !hide.has(x.key)), stopped = out.filter(x => x.stopped && !hide.has(x.key)), hidden = out.filter(x => hide.has(x.key));
  return { items, stopped, hidden, monthly: items.reduce((s, x) => s + x.monthly, 0) };
}
function addMonthSameDay(d) {
  let [y, m, dd] = d.split('-').map(Number); m++; if (m > 12) { m = 1; y++ }
  const last = new Date(y, m, 0).getDate(); return `${y}-${String(m).padStart(2, '0')}-${String(Math.min(dd, last)).padStart(2, '0')}`;
}
