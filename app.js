// OTTO (Envelope Budget) app: UI + Firebase sync. Budget math lives in engine.js.
import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.2.0/firebase-app.js';
import { getAuth, GoogleAuthProvider, signInWithPopup, signInWithRedirect, getRedirectResult, onAuthStateChanged, signOut } from 'https://www.gstatic.com/firebasejs/13.2.0/firebase-auth.js';
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager, doc, collection, onSnapshot, writeBatch } from 'https://www.gstatic.com/firebasejs/13.2.0/firebase-firestore.js';
import * as E from './engine.js';
import * as SF from './simplefin.js';
import * as PL from './plaid.js';
import { findRecurring } from './recurring.js';
import { makeSuggester, normPayee, reviewImport, applyRulePack, ruleText, ruleAccount } from './categorize.js';
const { fmt, ymOf, addM, uid, monthName, cell, isCredit, onBudget, ccId, isCC, normType, lines } = E;

const fbApp = initializeApp({ apiKey: "AIzaSyBqWgcwSMZNJ370MshhgB_5bes3TLGvYn4", authDomain: "envelope-budget-a9b1d.firebaseapp.com", projectId: "envelope-budget-a9b1d", storageBucket: "envelope-budget-a9b1d.firebasestorage.app", messagingSenderId: "389963243071", appId: "1:389963243071:web:1c3043f293b6945183e28a" });
const auth = getAuth(fbApp);
const fdb = initializeFirestore(fbApp, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });

// ---------- helpers ----------
const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const today = () => E.todayStr(), curM = () => ymOf(today());
const dec = c => ((c || 0) / 100).toFixed(2);
// "120", "1,200.50", "100+25-5" -> cents
const parse = v => { v = String(v || '').replace(/[$,\s]/g, ''); if (!v) return 0; const parts = v.match(/[+-]?[0-9]*\.?[0-9]+/g); if (!parts) return NaN; return Math.round(parts.reduce((a, p) => a + parseFloat(p), 0) * 100) };
const clone = o => JSON.parse(JSON.stringify(o));
const FLAGS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple'];
const AA = [['underfunded', 'Underfunded'], ['lastAssigned', 'Assigned Last Month'], ['lastSpent', 'Spent Last Month'], ['avgAssigned', 'Average Assigned'], ['avgSpent', 'Average Spent'], ['reduceOver', 'Reduce Overfunding'], ['resetAvail', 'Reset Available Amounts'], ['resetAssigned', 'Reset Assigned Amounts']];
const fmtDate = d => { if (!d) return ''; const [y, m, dd] = d.split('-'); return `${m}/${dd}/${y}` };
const lsGet = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d } catch (e) { return d } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)) } catch (e) { } };

// ---------- state ----------
let S = null, ver = 0, Lc = null, Lver = -1, Lup = '';
const ui = { route: 'plan', acct: 'all', month: curM(), sel: new Set(), focus: null, view: 'all', edit: null, editSched: null, q: '', quick: 'all', range: 'all', txSel: new Set(), reflect: 'home', rrange: 'last6', limit: 200, collapsed: new Set(lsGet('eb-collapsed', [])), secClosed: new Set(lsGet('eb-sec', ['closed'])), tEdit: null, rOpen: null, rCat: 'all', catEdit: false, open: new Set(lsGet('eb-open', [])) };
const undo = [], redo = [];
let user = null, metaRef = null, txCol = null, unsubs = [], gotMeta = false, gotTx = false, pending = 0, renderLater = false, lastSig = '';

const L = () => { const up = ui.month > curM() ? ui.month : curM(); if (!Lc || Lver !== ver || Lup !== up) { Lc = E.compute(S, up); Lver = ver; Lup = up } return Lc };
const acct = id => S.accounts.find(a => a.id === id);
const regularCats = () => S.groups.flatMap(g => g.cats);
const cardBals = () => { const b = E.balances(S), r = {}; for (const a of S.accounts) if (isCredit(a)) r[ccId(a.id)] = b[a.id].working; return r };
function catObj(id) { // the stored object holding a category's settings (regular category or credit-card payment meta)
  if (isCC(id)) { const a = id.slice(3); S.ccMeta ||= {}; return (S.ccMeta[a] ||= {}) }
  return regularCats().find(c => c.id === id);
}
function catView(id) { // display object for any category id
  if (isCC(id)) { const a = acct(id.slice(3)); return { id, name: (a?.name || 'Card') + ' Payment', cc: id.slice(3), ...(S.ccMeta?.[id.slice(3)] || {}) } }
  return regularCats().find(c => c.id === id);
}
const catName = id => id === 'rta' ? 'Inflow: Ready to Assign' : id === 'split' ? 'Split (multiple categories)' : !id ? '' : (catView(id)?.name || 'Uncategorized');
const groupOf = id => S.groups.find(g => g.cats.some(c => c.id === id));

function normalize(o) {
  o.accounts ||= []; o.groups ||= []; o.assigned ||= {}; o.txns ||= [];
  o.scheduled ||= []; o.monthNotes ||= {}; o.ccMeta ||= {}; o.payeeRules ||= []; o.catRules ||= []; o.flagNames ||= {}; o.moves ||= []; o.settings ||= {};
  for (const g of o.groups) g.cats ||= [];
  // "Starting balance" is matched exactly elsewhere, so fix any other capitalization
  for (const t of o.txns) if (t.payee !== 'Starting balance' && /^\s*starting balance\s*$/i.test(t.payee || '')) t.payee = 'Starting balance';
  return o;
}
const metaOf = o => { const { txns, ...rest } = o; return rest };

// ---------- sync ----------
const setSync = (t, c) => $$('[data-sync]').forEach(el => { el.textContent = t; el.className = 'sync ' + (c || '') });
const syncLabel = () => { if (!user) return; if (pending) setSync(navigator.onLine ? 'Saving…' : 'Offline — will sync later', navigator.onLine ? '' : 'warn'); else setSync(navigator.onLine ? 'Synced' : 'Offline — saved copy', navigator.onLine ? 'ok' : 'warn') };
addEventListener('online', syncLabel); addEventListener('offline', syncLabel);
const canon = o => JSON.stringify(o, Object.keys(o).sort());
function persist(prev) {
  const ops = [];
  if (JSON.stringify(metaOf(prev)) !== JSON.stringify(metaOf(S))) ops.push(['set', metaRef, clone(metaOf(S))]);
  const pm = new Map(prev.txns.map(t => [t.id, canon(t)])), cm = new Map(S.txns.map(t => [t.id, t]));
  for (const [id, t] of cm) if (pm.get(id) !== canon(t)) { const { id: _, ...rest } = t; ops.push(['set', doc(txCol, id), clone(rest)]) }
  for (const id of pm.keys()) if (!cm.has(id)) ops.push(['del', doc(txCol, id)]);
  for (let i = 0; i < ops.length; i += 400) {
    const wb = writeBatch(fdb); ops.slice(i, i + 400).forEach(([k, r, d]) => k === 'set' ? wb.set(r, d) : wb.delete(r));
    pending++; syncLabel(); wb.commit().then(() => { pending--; syncLabel() }, e => { pending--; setSync('Not saved: ' + (e.code || e.message), 'err') });
  }
}
function commit(fn, msg) {
  const before = JSON.stringify(S); undo.push(before); if (undo.length > 60) undo.shift(); redo.length = 0;
  fn(); E.enterDue(S, today()); ver++; persist(JSON.parse(before)); render(); if (msg) toast(msg, true);
}
function doUndo() { if (!undo.length) return; const cur = JSON.stringify(S); redo.push(cur); S = normalize(JSON.parse(undo.pop())); ver++; persist(JSON.parse(cur)); render(); toast('Undone') }
function doRedo() { if (!redo.length) return; const cur = JSON.stringify(S); undo.push(cur); S = normalize(JSON.parse(redo.pop())); ver++; persist(JSON.parse(cur)); render(); toast('Redone') }

const toast = (m, canUndo) => { const t = $('#toast'); t.innerHTML = esc(m) + (canUndo ? ' <button data-a="undo">Undo</button>' : ''); t.classList.add('on'); clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('on'), canUndo ? 4000 : 1800) };

// ---------- routing ----------
function readRoute() {
  const h = location.hash.slice(1) || 'plan'; const [r, x] = h.split('/');
  ui.route = ['plan', 'acct', 'accounts', 'reflect', 'settings'].includes(r) ? r : 'plan';
  if (r === 'acct') { if (ui.acct !== (x || 'all')) { ui.txSel.clear(); ui.edit = null; ui.limit = 200 } ui.acct = x || 'all' }
  if (r === 'reflect') ui.reflect = x || 'home';
}
addEventListener('hashchange', () => { readRoute(); closeSheet(); render(); $('#main').scrollTop = 0 });
const go = h => { if (location.hash !== '#' + h) location.hash = h; else { readRoute(); render() } };

// ---------- render ----------
const busy = () => { const a = document.activeElement; return $('#ov').classList.contains('on') || (a && /INPUT|SELECT|TEXTAREA/.test(a.tagName) && ($('#main').contains(a) || $('#insp').contains(a)) && !a.dataset.q) };
const sig = () => JSON.stringify([metaOf(S), S.txns.length, ver]);
function sched() { if (!gotMeta || !gotTx) return; if (busy()) { renderLater = true; return } render() }
document.addEventListener('focusout', () => setTimeout(() => { if (renderLater && !busy()) { renderLater = false; render() } }, 60));

function render() {
  if (!S || !gotMeta || !gotTx) return;
  lastSig = sig();
  const app = $('#app');
  app.classList.toggle('noinsp', ui.route !== 'plan');
  $('#side').innerHTML = vSide();
  const main = $('#main'), st = main.scrollTop;
  main.innerHTML = ui.route === 'plan' ? vPlan() : ui.route === 'acct' ? vAccount() : ui.route === 'accounts' ? vAccountsList() : ui.route === 'reflect' ? vReflect() : vSettings();
  main.scrollTop = st;
  if (ui.route === 'plan') renderInsp(); else $('#insp').innerHTML = '';
  $$('#bnav a').forEach(a => a.classList.toggle('on', a.dataset.nav === ui.route || (a.dataset.nav === 'accounts' && ui.route === 'acct')));
  $('#mtitle').textContent = ui.route === 'plan' ? 'Plan' : ui.route === 'acct' ? (ui.acct === 'all' ? 'All Accounts' : acct(ui.acct)?.name || 'Account') : ui.route === 'accounts' ? 'Accounts' : ui.route === 'reflect' ? (ui.reflect === 'home' ? 'Reflect' : rTitle(ui.reflect)) : 'Settings';
  syncLabel();
  if (ui.route === 'acct' && ui.edit) setTimeout(() => { const f = $('#txf'); if (f && !f.contains(document.activeElement)) { f.querySelector('[name=payee]')?.focus() } }, 0);
}

// ---------- sidebar ----------
function vSide() {
  const b = E.balances(S); const ico = { plan: '<path d="M4 5h16M4 12h16M4 19h10"/>', reflect: '<path d="M5 20V10M12 20V4M19 20v-7"/>', all: '<rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18"/>', set: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>' };
  const nav = (h, label, i, on) => `<a href="#${h}" class="${on ? 'on' : ''}"><svg viewBox="0 0 24 24">${ico[i]}</svg>${label}</a>`;
  const secs = [['cash', 'Cash', a => onBudget(a) && !isCredit(a) && !a.closed], ['credit', 'Credit', a => isCredit(a) && !a.closed], ['tracking', 'Tracking', a => !onBudget(a) && !a.closed], ['closed', 'Closed', a => a.closed]];
  const unap = id => S.txns.filter(t => t.accountId === id && t.approved === false).length;
  let h = `<div class="brand"><img src="icon.svg" alt=""><div><b>OTTO</b><small class="sync" data-sync></small></div></div>
  ${nav('plan', 'Plan', 'plan', ui.route === 'plan')}${nav('reflect', 'Reflect', 'reflect', ui.route === 'reflect')}${nav('acct/all', 'All Accounts', 'all', ui.route === 'acct' && ui.acct === 'all')}${(() => { const n = S.txns.filter(t => t.approved === false && acct(t.accountId)).length; return n ? `<a href="#acct/all" class="review" data-a="gotoReview"><svg viewBox="0 0 24 24"><path d="M12 3l9 16H3z"/><path d="M12 10v4M12 17v.5"/></svg>Needs review<span class="badge">${n}</span></a>` : '' })()}`;
  for (const [k, label, f] of secs) {
    const list = S.accounts.filter(f); if (!list.length) continue;
    const tot = list.reduce((s, a) => s + b[a.id].working, 0), closed = ui.secClosed.has(k);
    h += `<div class="sec"><button class="sech" data-a="sec" data-id="${k}"><span>${closed ? '▸' : '▾'} ${label}</span><span>${fmt(tot)}</span></button>${closed ? '' : list.map(a => { const n = unap(a.id); return `<a class="acct ${ui.route === 'acct' && ui.acct === a.id ? 'on' : ''}" href="#acct/${a.id}"><span>${esc(a.name)}</span>${n ? `<span class="badge">${n}</span>` : ''}<span class="num ${b[a.id].working < 0 ? 'neg' : ''}">${fmt(b[a.id].working)}</span></a>` }).join('')}</div>`;
  }
  return h + `<button class="add" data-a="addAcct">+ Add Account</button><div class="grow"></div>${nav('settings', 'Settings', 'set', ui.route === 'settings')}`;
}

// ---------- plan ----------
function planData() {
  const Lx = L(), m = ui.month, t = today(), up = E.upcoming(S, m, t), cards = cardBals();
  const info = c => { const x = cell(Lx, m, c.id), extra = { up, cardBalance: cards[c.id] }; const g = E.goalCalc(S, Lx, c, m, extra); const need = E.needOf(S, Lx, c, m, t, extra); return { c, x, g, need, up: up[c.id] || 0 } };
  return { Lx, m, up, cards, info };
}
function catStatus(i) {
  const { x, g, need, up } = i;
  let cls = x.available > 0 ? 'ok' : '', text = '', bar = null, bcls = '';
  if (x.cashOver > 0) { cls = 'b'; text = `Overspent ${fmt(x.cashOver)}`; bcls = 'b' }
  else if (x.creditOver > 0) { cls = 'c'; text = `${fmt(x.creditOver)} overspent on credit`; bcls = 'c' }
  else if (g && g.snoozed) { text = 'Target snoozed this month' }
  else if (need > 0) { cls = 'w'; bcls = 'w'; text = g ? `${fmt(need)} more needed${g.dueMonth && g.monthsLeft > 1 ? ' this month' : g.dueMonth ? ' by ' + monthName(g.dueMonth, 1) : ' this month'}` : `${fmt(need)} more needed for upcoming` }
  else if (g) { text = g.overfunded && g.extra > 0 ? `Funded · ${fmt(g.extra)} extra` : '' }
  else if (up) text = `Upcoming ${fmt(up)}`;
  if (g) bar = Math.round((x.cashOver || x.creditOver ? 1 : g.progress) * 100);
  if (x.available === 0 && cls === 'ok') cls = '';
  return { cls, text, bar, bcls };
}
function visible(i, view, m) {
  if (view === 'all') return true;
  if (view === 'underfunded') return i.need > 0;
  if (view === 'overfunded') return !!(i.g && i.g.overfunded);
  if (view === 'available') return i.x.available > 0;
  if (view === 'snoozed') return i.c.snooze === m;
  if (view === 'overspent') return i.x.available < 0;
  return true;
}
function vPlan() {
  const { Lx, m, info } = planData(); const md = Lx.m[m]; const rta = md.rta;
  const cards = S.accounts.filter(a => isCredit(a) && !a.closed);
  const groups = [];
  if (cards.length) groups.push({ id: '_cc', name: 'Credit Card Payments', cats: cards.map(a => catView(ccId(a.id))), cc: true });
  for (const g of S.groups) groups.push({ ...g, cats: g.cats.filter(c => !c.hidden) });
  const hidden = regularCats().filter(c => c.hidden);
  const all = groups.flatMap(g => g.cats).map(info);
  const overspent = all.some(i => i.x.available < 0);
  const needAll = all.filter(i => i.need > 0), totNeed = needAll.reduce((s, i) => s + i.need, 0);
  const fillAll = rta > 0 && totNeed > 0 ? `<button class="fillall" data-a="fill" data-ids="${needAll.map(i => i.c.id).join(',')}">Fill all<span class="lg"> underfunded</span> <b>+${fmt(Math.min(totNeed, rta))}</b></button>` : '';
  const views = [['all', 'All'], ['underfunded', 'Underfunded'], ['overfunded', 'Overfunded'], ['available', 'Money Available'], ['snoozed', 'Snoozed']];
  if (overspent) views.push(['overspent', 'Overspent']);
  const unc = cell(Lx, m, 'unc');
  let rows = '';
  if (unc.activity || unc.available) rows += `<tr class="grp"><td class="ck"></td><td>Uncategorized</td><td></td><td class="nd"></td><td class="hide-s">${fmt(unc.activity)}</td><td><button class="pill ${unc.available < 0 ? 'b' : ''}" data-a="gotoUnc">${fmt(unc.available)}</button></td></tr>`;
  const grow = (g, list) => {
    const vis = list.filter(i => visible(i, ui.view, m)); if (ui.view !== 'all' && !vis.length) return '';
    let A = 0, Ac = 0, Av = 0, gNeed = 0; list.forEach(i => { A += i.x.assigned; Ac += i.x.activity; Av += i.x.available; gNeed += i.need });
    const gFill = gNeed > 0 && rta > 0 && g.id !== '_hidden' ? `<button class="fillb" data-a="fill" data-ids="${list.filter(i => i.need > 0).map(i => i.c.id).join(',')}" title="Assign what this group still needs">Fill ${fmt(Math.min(gNeed, rta))}</button>` : '';
    const closed = ui.collapsed.has(g.id), allSel = vis.length && vis.every(i => ui.sel.has(i.c.id));
    let h = `<tr class="grp" data-grp="${g.id}"><td class="ck"><input type="checkbox" data-a="selGrp" data-id="${g.id}" ${allSel ? 'checked' : ''} aria-label="Select group"></td><td><div class="gh"><button class="caret ${closed ? 'closed' : ''}" data-a="collapse" data-id="${g.id}" aria-label="Collapse">▾</button><span class="gname" ${g.cc || g.id === '_hidden' ? '' : `data-a="editGrp" data-id="${g.id}"`}>${esc(g.name)}</span>${g.cc || g.id === '_hidden' ? '' : `<button class="addc" data-a="addCat" data-id="${g.id}">⊕ Add category</button>`}${gFill}</div></td><td>${fmt(A)}</td><td class="nd ${gNeed > 0 ? 'w' : ''}">${gNeed > 0 ? fmt(gNeed) : ''}</td><td class="hide-s">${fmt(Ac)}</td><td>${fmt(Av)}</td></tr>`;
    if (closed) return h;
    for (const i of vis) {
      const st = catStatus(i), c = i.c;
      h += `<tr class="cat ${ui.focus === c.id || ui.sel.has(c.id) ? 'sel' : ''}" data-cat="${c.id}"><td class="ck"><input type="checkbox" data-a="selCat" data-id="${c.id}" ${ui.sel.has(c.id) ? 'checked' : ''} aria-label="Select ${esc(c.name)}"></td>
      <td><div class="cn">${esc(c.name)}</div>${st.bar != null && S.settings.bars !== false ? `<div class="bar"><i class="${st.bcls}" style="width:${st.bar}%"></i></div>` : ''}${st.text ? `<span class="gl ${st.bcls}">${esc(st.text)}</span>` : ''}${i.need > 0 && rta > 0 ? `<button class="fillb" data-a="fill" data-ids="${c.id}" title="Assign what ${esc(c.name)} still needs">Fill ${fmt(Math.min(i.need, rta))}</button>` : ''}</td>
      <td><input class="asg num" inputmode="decimal" data-asg="${c.id}" value="${dec(i.x.assigned)}" aria-label="Assigned to ${esc(c.name)}"></td>
      <td class="nd num ${i.need > 0 ? 'w' : ''}" title="${i.need > 0 ? `Assign ${fmt(i.need)} more to reach this month's target` : i.g && !i.g.snoozed ? 'Target reached this month' : 'No target'}">${i.need > 0 ? fmt(i.need) : i.g && !i.g.snoozed ? '✓' : '—'}</td>
      <td class="hide-s"><button class="actb num" data-a="activity" data-id="${c.id}">${fmt(i.x.activity)}</button></td>
      <td><button class="pill num ${st.cls}" data-a="pill" data-id="${c.id}">${fmt(i.x.available)}</button></td></tr>`;
    }
    return h;
  };
  for (const g of groups) rows += grow(g, g.cats.map(info));
  if (hidden.length && ui.view === 'all') { const g = { id: '_hidden', name: `Hidden Categories (${hidden.length})` }; if (!ui.collapsed.has('_hidden') && !ui.collapsed.has('_hidden_init')) { ui.collapsed.add('_hidden'); ui.collapsed.add('_hidden_init') } rows += grow(g, hidden.map(info)) }
  const note = S.monthNotes[m];
  return `<div class="phead"><div><div class="mnav"><button class="arrow" data-a="prevM" aria-label="Previous month">‹</button><span class="mlabel">${monthName(ui.month)}</span><button class="arrow" data-a="nextM" aria-label="Next month">›</button>${m !== curM() ? '<button class="ghost chip" data-a="thisM">Today</button>' : ''}</div>
    <button class="mnote" data-a="monthNote">${note ? '📝 ' + esc(note) : '+ Enter a note for this month…'}</button></div>
    <div class="rta ${rta > 0 ? 'pos' : rta < 0 ? 'neg' : ''}"><div><b class="num">${fmt(rta)}</b><span>${rta > 0 ? 'Ready to Assign' : rta < 0 ? 'You assigned more than you have' : 'All money assigned'}</span></div><div class="rtab">${fillAll}<button data-a="${rta < 0 ? 'fixNeg' : 'assignMenu'}">${rta < 0 ? 'Fix this' : 'Assign ▾'}</button></div></div></div>
  <div class="toolbar">${views.map(([k, l]) => `<button class="chip ${k === 'overspent' ? 'bad' : ''} ${ui.view === k ? 'on' : ''}" data-a="view" data-id="${k}">${l}</button>`).join('')}<span class="sp"></span>
    <button class="ghost" data-a="addGrp">+ Group</button><button class="ghost" data-a="collapseAll" title="Collapse / expand all">⇅</button><button class="ghost" data-a="undo" ${undo.length ? '' : 'disabled'} title="Undo (Ctrl+Z)">↶</button><button class="ghost" data-a="redo" ${redo.length ? '' : 'disabled'} title="Redo (Ctrl+Shift+Z)">↷</button></div>
  ${S.sample ? '<div class="banner info">You\'re looking at sample data. <button data-a="fresh">Start fresh with my own budget</button></div>' : ''}
  ${!S.groups.length ? '<div class="empty">No categories yet. <button data-a="addGrp">Add a category group</button></div>' : `<table class="plan"><thead><tr><th class="ck"><input type="checkbox" data-a="selAll" aria-label="Select all"></th><th>Category</th><th class="cA">Assigned</th><th class="cN" title="How much more to assign this month to reach each target">Needed</th><th class="hide-s">Activity</th><th class="cV">Available</th></tr></thead><tbody>${rows}</tbody></table>`}
  ${ui.view !== 'all' && !rows ? '<div class="empty">Nothing here this month.</div>' : ''}`;
}

// ---------- inspector ----------
const openSheet = () => $('#app').classList.add('inspopen'), closeSheet = () => $('#app').classList.remove('inspopen');
function renderInsp() {
  const el = $('#insp'); if (ui.route !== 'plan') { el.innerHTML = ''; return }
  const close = '<button class="ghost closeSheet" data-a="closeSheet" aria-label="Close">✕</button>';
  if (ui.focus && catView(ui.focus)) el.innerHTML = close + inspCat(ui.focus);
  else if (ui.sel.size) el.innerHTML = close + inspMulti([...ui.sel]);
  else el.innerHTML = close + inspSummary();
}
function aaBlock(ids, title) {
  const Lx = L(), m = ui.month, ex = { up: E.upcoming(S, m, today()), cards: cardBals() };
  const rows = AA.map(([k, l]) => { const r = E.autoAssign(S, Lx, m, k, ids, today(), ex); let d = 0; for (const id in r) d += r[id] - ((S.assigned[m] || {})[id] || 0); return [k, l, d, Object.keys(r).length] }).filter(([k, , , n]) => n || k === 'underfunded');
  return `<h4>${title || 'Auto-Assign'}</h4><div class="aa">${rows.map(([k, l, d, n]) => `<button data-a="aa" data-id="${k}" data-ids="${ids.join(',')}" ${n ? '' : 'disabled'}><span>${l}</span><b>${d > 0 ? '+' : ''}${fmt(d)}</b></button>`).join('')}</div>`;
}
function inspSummary() {
  const Lx = L(), m = ui.month, md = Lx.m[m]; const { info } = planData();
  const ids = E.allCats(S, true).filter(c => !c.hidden).map(c => c.id);
  let carry = 0, A = 0, Ac = 0, Av = 0, under = 0, cash = 0, credit = 0;
  for (const id of ids) { const x = cell(Lx, m, id); carry += x.carry; A += x.assigned; Ac += x.activity; Av += x.available; if (!isCC(id)) { cash += x.cash; credit += x.credit } }
  for (const id of ids) under += info(catView(id)).need;
  const aom = E.ageOfMoney(S, today());
  let cost = 0; for (const c of E.allCats(S, true)) { const g = E.goalCalc(S, Lx, c, m, { cardBalance: cardBals()[c.id] }); if (g) cost += g.per ?? (g.required + 0) }
  const exp = S.settings.expectedIncome || 0;
  const fut = []; for (let i = 1; i <= 12; i++) { const k = addM(m, i); let s = 0; for (const id in S.assigned[k] || {}) s += S.assigned[k][id]; if (s) fut.push([k, s]) }
  return `<h2>${monthName(m)} Summary</h2>
  <div class="card"><div class="kv"><span>Left over from last month</span><b>${fmt(carry)}</b></div><div class="kv"><span>Assigned in ${monthName(m, 1)}</span><b>${fmt(A)}</b></div><div class="kv"><span>Activity</span><b>${fmt(Ac)}</b></div><div class="kv tot"><span>Available</span><b>${fmt(Av)}</b></div></div>
  <div class="card"><div class="kv"><span>Underfunded</span><b>${fmt(under)}</b></div><div class="kv"><span>Cash spending</span><b>${fmt(cash)}</b></div><div class="kv"><span>Credit spending</span><b>${fmt(credit)}</b></div><div class="kv"><span>Income this month</span><b>${fmt(md.income)}</b></div></div>
  ${aaBlock(ids)}
  <h4>Ready to Assign breakdown</h4><div class="card"><div class="kv"><span>Left over from last month</span><b>${fmt(md.leftoverRta)}</b></div><div class="kv"><span>Inflow this month</span><b>${fmt(md.income)}</b></div><div class="kv"><span>Assigned this month</span><b>−${fmt(md.assignedMonth)}</b></div><div class="kv"><span>Assigned in future months</span><b>−${fmt(md.futureAssigned)}</b></div>${md.cashOverPrev ? `<div class="kv"><span>Cash overspending carried in</span><b>−${fmt(md.cashOverPrev)}</b></div>` : ''}<div class="kv tot"><span>Ready to Assign</span><b>${fmt(md.rta)}</b></div></div>
  <h4>Cost to Be Me</h4><div class="card"><div class="kv"><span>Monthly targets</span><b>${fmt(cost)}</b></div><div class="kv"><span>Expected income</span><b><button class="link" data-a="expIncome">${exp ? fmt(exp) : 'Set'}</button></b></div>${exp ? `<div class="kv tot"><span>${exp >= cost ? 'Left over' : 'Short'}</span><b class="${exp >= cost ? '' : 'neg'}">${fmt(Math.abs(exp - cost))}</b></div>` : ''}</div>
  <h4>Age of Money</h4><div class="card"><div class="big">${aom == null ? '—' : aom + ' day' + (aom === 1 ? '' : 's')}</div><span class="muted">Average days between earning a dollar and spending it (last 10 spends).</span></div>
  ${fut.length ? `<h4>Assigned in future months</h4><div class="card">${fut.map(([k, s]) => `<div class="kv"><span>${monthName(k)}</span><b>${fmt(s)}</b></div>`).join('')}</div>` : ''}
  ${S.moves.length ? `<h4>Recent moves</h4>${S.moves.slice(-8).reverse().map(x => `<div class="mv"><span>${esc(catName(x.from) || 'Ready to Assign')} → ${esc(catName(x.to) || 'Ready to Assign')}</span><b>${fmt(x.v)}</b></div>`).join('')}` : ''}`;
}
function inspMulti(ids) {
  const Lx = L(), m = ui.month; let A = 0, Ac = 0, Av = 0; for (const id of ids) { const x = cell(Lx, m, id); A += x.assigned; Ac += x.activity; Av += x.available }
  return `<h2>${ids.length} categor${ids.length === 1 ? 'y' : 'ies'} selected</h2><div class="card"><div class="kv"><span>Assigned</span><b>${fmt(A)}</b></div><div class="kv"><span>Activity</span><b>${fmt(Ac)}</b></div><div class="kv tot"><span>Available</span><b>${fmt(Av)}</b></div></div>${aaBlock(ids, 'Quick fill selected')}<h4>Bulk actions</h4><div class="aa"><button data-a="bulkSnooze" data-ids="${ids.join(',')}"><span>${ids.every(id => catView(id)?.snooze === m) ? 'Unsnooze targets' : 'Snooze targets this month'}</span></button><button data-a="aa" data-id="resetAvail" data-ids="${ids.join(',')}"><span>Move leftovers to Ready to Assign</span><b>${fmt(ids.reduce((s, id) => s + Math.max(0, cell(Lx, m, id).available), 0))}</b></button></div><div class="btns" style="margin-top:12px"><button data-a="clearSel">Clear selection</button></div>`;
}
function inspCat(id) {
  const Lx = L(), m = ui.month, c = catView(id), x = cell(Lx, m, id), cards = cardBals();
  const g = E.goalCalc(S, Lx, c, m, { cardBalance: cards[id] }), goal = E.goalOf(c);
  const st = catStatus({ c, x, g, need: E.needOf(S, Lx, c, m, today(), { up: E.upcoming(S, m, today()), cardBalance: cards[id] }), up: 0 });
  let h = `<h2>${esc(c.name)}</h2><span class="muted">${c.cc ? 'Credit card payment' : esc(groupOf(id)?.name || '')}</span>
  <div class="card" style="margin-top:12px"><div class="kv"><span>Available balance</span><b><span class="pill ${st.cls}">${fmt(x.available)}</span></b></div>
  <div class="kv"><span>Left over from last month</span><b>${fmt(x.carry)}</b></div><div class="kv"><span>Assigned this month</span><b>${fmt(x.assigned)}</b></div>`;
  if (c.cc) h += `<div class="kv"><span>Funded credit spending moved here</span><b>${fmt(x.moved || 0)}</b></div><div class="kv"><span>Payments</span><b>${fmt(x.payments || 0)}</b></div><div class="kv tot"><span>Card balance</span><b>${fmt(cards[id] || 0)}</b></div>${(cards[id] || 0) < 0 && x.available < -(cards[id] || 0) ? `<p class="muted" style="margin:6px 0 0">Set aside ${fmt(-(cards[id]) - x.available)} more to pay this card in full.</p>` : ''}`;
  else h += `<div class="kv"><span>Cash spending</span><b>${fmt(x.cash)}</b></div><div class="kv"><span>Credit spending</span><b>${fmt(x.credit)}</b></div>`;
  h += `</div>`;
  if (x.available < 0) h += `<div class="btns"><button class="pri" data-a="cover" data-id="${id}">Cover overspending</button></div>`;
  else if (x.available > 0) h += `<div class="btns"><button data-a="pill" data-id="${id}">Move money</button></div>`;
  h += aaBlock([id], 'Quick fill');
  // target
  h += `<h4>Target</h4>`;
  if (ui.tEdit && ui.tEdit.id === id) h += targetForm(c);
  else if (goal) {
    h += `<div class="card"><b>${esc(g ? g.label : 'Target')}</b>${g && !g.snoozed ? `<div class="bar" style="margin:8px 0"><i class="${st.bcls}" style="width:${Math.round(g.progress * 100)}%"></i></div><div class="kv"><span>Needed this month</span><b>${fmt(g.required)}</b></div><div class="kv"><span>Assigned so far</span><b>${fmt(x.assigned)}</b></div><div class="kv tot"><span>${g.need ? 'To go' : 'Status'}</span><b>${g.need ? fmt(g.need) : 'Funded ✓'}</b></div>` : ''}
    <div class="btns" style="margin-top:8px"><button data-a="snooze" data-id="${id}">${c.snooze === m ? 'Unsnooze' : 'Snooze this month'}</button><button class="pri" data-a="editTarget" data-id="${id}">Edit target</button></div></div>`;
  } else h += `<div class="card"><p class="muted" style="margin:0 0 8px">How much do you need for ${esc(c.name)}? A target tells you what to assign each month.</p><button class="pri" data-a="editTarget" data-id="${id}">Create target</button></div>`;
  h += `<h4>Notes</h4><textarea data-note="${id}" placeholder="Add a note…">${esc(c.note || '')}</textarea>`;
  if (!c.cc) {
    h += `<h4>Category</h4><div class="card tf"><label>Name<input data-cfield="name" value="${esc(c.name)}"></label><label>Group<select data-cfield="group">${S.groups.map(gr => `<option value="${gr.id}" ${groupOf(id)?.id === gr.id ? 'selected' : ''}>${esc(gr.name)}</option>`).join('')}</select></label>
    <div class="btns"><button data-a="moveCat" data-id="${id}" data-dir="-1">↑</button><button data-a="moveCat" data-id="${id}" data-dir="1">↓</button><button data-a="hideCat" data-id="${id}">${c.hidden ? 'Unhide' : 'Hide'}</button><button class="danger" data-a="delCat" data-id="${id}">Delete</button></div></div>`;
  }
  h += `<div class="btns" style="margin-top:12px"><button data-a="unfocus">Back to summary</button></div>`;
  return h;
}
function targetForm(c) {
  const d = ui.tEdit.g, k = d.kind;
  const kinds = c.cc ? [['payoff', 'Monthly payment']] : [['weekly', 'Weekly'], ['monthly', 'Monthly'], ['yearly', 'Yearly'], ['custom', 'Custom']];
  let f = `<div class="card tf"><div class="seg">${kinds.map(([v, l]) => `<button data-a="tKind" data-id="${v}" class="${k === v ? 'on' : ''}">${l}</button>`).join('')}</div>`;
  const amt = `<label>I need<input data-g="amount" inputmode="decimal" value="${d.amount ? dec(d.amount) : ''}" placeholder="0.00"></label>`;
  const beh = (opts) => `<label>Next ${k === 'weekly' ? 'week' : k === 'yearly' ? 'year' : 'month'} I want to<select data-g="mode">${opts.map(([v, l]) => `<option value="${v}" ${d.mode === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>`;
  if (k === 'weekly') f += amt + `<label>Every<select data-g="wd">${E.WEEKDAYS.map((w, i) => `<option value="${i}" ${+d.wd === i ? 'selected' : ''}>${w}</option>`).join('')}</select></label>` + beh([['set', 'Set aside another'], ['refill', 'Refill up to']]);
  if (k === 'monthly') f += amt + `<label>By<select data-g="day">${[...Array(31)].map((_, i) => `<option value="${i + 1}" ${+d.day === i + 1 ? 'selected' : ''}>${E.ord(i + 1)}</option>`).join('')}</select></label>` + beh([['set', 'Set aside another'], ['refill', 'Refill up to']]);
  if (k === 'yearly') f += amt + `<label>By<input type="date" data-g="due" value="${d.due || ''}"></label>` + beh([['set', 'Set aside another'], ['refill', 'Refill up to']]);
  if (k === 'custom') f += amt + `<label>By<input type="date" data-g="due" value="${d.due || ''}"></label><div class="row2"><label>Repeat<select data-g="repeat"><option value="none" ${d.repeat === 'none' || !d.repeat ? 'selected' : ''}>Never</option><option value="monthly" ${d.repeat === 'monthly' ? 'selected' : ''}>Monthly</option><option value="yearly" ${d.repeat === 'yearly' ? 'selected' : ''}>Yearly</option></select></label><label>Every<input type="number" min="1" data-g="every" value="${d.every || 1}"></label></div>` + `<label>Behavior<select data-g="mode"><option value="set" ${d.mode === 'set' ? 'selected' : ''}>Set aside the amount</option><option value="fill" ${d.mode === 'fill' ? 'selected' : ''}>Fill up to (counts money already there)</option>${!d.repeat || d.repeat === 'none' ? `<option value="have" ${d.mode === 'have' ? 'selected' : ''}>Have a balance of (savings goal)</option>` : ''}</select></label>`;
  if (k === 'payoff') f += `<label>Plan<select data-g="mode"><option value="set" ${d.mode !== 'full' ? 'selected' : ''}>Pay a set amount each month</option><option value="full" ${d.mode === 'full' ? 'selected' : ''}>Pay the full balance each month</option></select></label>${d.mode === 'full' ? '' : amt}`;
  return f + `<div class="btns">${E.goalOf(c) ? '<button class="danger l" data-a="delTarget">Delete target</button>' : ''}<button data-a="cancelTarget">Cancel</button><button class="pri" data-a="saveTarget">Save target</button></div></div>`;
}

// ---------- accounts ----------
function rangeOk(d) {
  const r = ui.range, m = ymOf(d), n = curM();
  if (r === 'thisMonth') return m === n; if (r === 'last3') return m >= addM(n, -2); if (r === 'thisYear') return d.slice(0, 4) === n.slice(0, 4); if (r === 'lastYear') return +d.slice(0, 4) === +n.slice(0, 4) - 1; return true;
}
function txText(t) { return [t.payee, t.memo, catName(t.catId), ...(t.splits || []).map(s => catName(s.catId) + ' ' + (s.memo || '')), dec(Math.abs(t.amount)), acct(t.accountId)?.name].join(' ').toLowerCase() }
function vAccount() {
  const all = ui.acct === 'all', a = all ? null : acct(ui.acct);
  if (!all && !a) return '<div class="empty">That account no longer exists. <a href="#acct/all">All accounts</a></div>';
  const b = E.balances(S); const ids = all ? S.accounts.filter(x => !x.closed).map(x => x.id) : [a.id];
  let cl = 0, un = 0; ids.forEach(id => { cl += b[id].cleared; un += b[id].uncleared });
  const base = S.txns.filter(t => all ? acct(t.accountId) : t.accountId === a.id);
  const nUnap = base.filter(t => t.approved === false).length, nUncat = base.filter(t => needsCat(t)).length, nUncl = base.filter(t => t.cleared !== 'c' && t.cleared !== 'r').length;
  const q = ui.q.toLowerCase().trim();
  let list = base.filter(t => rangeOk(t.date) && (ui.quick === 'all' || (ui.quick === 'unap' && t.approved === false) || (ui.quick === 'uncat' && needsCat(t)) || (ui.quick === 'uncl' && t.cleared !== 'c' && t.cleared !== 'r') || (ui.quick === 'flag' && t.flag)) && (!q || txText(t).includes(q)));
  list.sort((x, y) => x.date < y.date ? 1 : x.date > y.date ? -1 : (y.amount - x.amount));
  const run = {}; if (!all) { let s = 0; [...base].sort((x, y) => x.date < y.date ? -1 : x.date > y.date ? 1 : (y.amount - x.amount) * -1).forEach(t => { s += t.amount; run[t.id] = s }) }
  const schedList = (S.scheduled || []).filter(s => all || s.accountId === a.id || s.transferAcct === a.id).sort((x, y) => x.date < y.date ? -1 : 1);
  const cols = 9 + (all ? 1 : 0) + (all ? 0 : 1);
  let h = `<div class="ahead"><div><h1>${all ? 'All Accounts' : esc(a.name)} ${all ? '' : `<button class="ghost" data-a="editAcct" data-id="${a.id}" aria-label="Edit account">✎</button>`}</h1><span class="muted">${all ? `${ids.length} open accounts` : `${normType(a.type)}${onBudget(a) ? '' : ' · tracking'}${a.lastReconciled ? ' · Last reconciled ' + fmtDate(a.lastReconciled) : ''}${a.closed ? ' · closed' : ''}`}</span></div>
  <div class="bals"><div><span>Cleared Balance</span><b class="${cl < 0 ? 'neg' : ''}">${fmt(cl)}</b></div><i>+</i><div><span>Uncleared Balance</span><b class="${un < 0 ? 'neg' : ''}">${fmt(un)}</b></div><i>=</i><div><span>Working Balance</span><b class="${cl + un < 0 ? 'neg' : ''}">${fmt(cl + un)}</b></div>${all ? '' : '<button data-a="reconcile">Reconcile</button>'}</div></div>
  <div class="toolbar"><button class="pri" data-a="addTx">+ Add Transaction</button><input type="file" id="impInput" accept=".csv,.ofx,.qfx,.qbo,.txt,.json" hidden>
  <span class="sp"></span>${[['all', 'All'], ['uncl', `Uncleared${nUncl ? ' ' + nUncl : ''}`], ['unap', `Needs review${nUnap ? ' ' + nUnap : ''}`], ['uncat', `Needs category${nUncat ? ' ' + nUncat : ''}`], ['flag', 'Flagged']].map(([k, l]) => `<button class="chip ${ui.quick === k ? 'on' : ''}" data-a="quick" data-id="${k}">${l}</button>`).join('')}
  <select data-c="range" style="width:auto;min-height:30px">${[['all', 'All dates'], ['thisMonth', 'This month'], ['last3', 'Last 3 months'], ['thisYear', 'This year'], ['lastYear', 'Last year']].map(([k, l]) => `<option value="${k}" ${ui.range === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
  <input data-q="1" id="search" placeholder="Search…" value="${esc(ui.q)}" style="width:170px;min-height:30px"></div>`;
  if (!all && a && !a.closed && onBudget(a)) h += recBanner(a);
  if (nUnap) h += `<div class="banner info"><span>${nUnap} transaction${nUnap > 1 ? 's need' : ' needs'} your review. Fix the category or accept it; the app remembers your choice.<span class="swhint"> Swipe right to approve, left to edit.</span></span><button data-a="quick" data-id="unap">Review</button><button data-a="recheck">Re-check with rules</button><button data-a="approveAll">Accept all</button></div>`;
  if (nUncat && base.some(t => needsCat(t) && t.approved !== false)) h += `<div class="banner"><span>${nUncat} transaction${nUncat > 1 ? 's need' : ' needs'} a category.</span><button data-a="quick" data-id="uncat">Show them</button><button data-a="recheck">Auto-categorize</button></div>`;
  if (ui.txSel.size) h += `<div class="bulk"><b>${ui.txSel.size} selected</b><button data-a="bApprove">Approve</button><button data-a="bClear">Mark cleared</button><button data-a="bUnclear">Mark uncleared</button><select data-c="bCat"><option value="">Categorize as…</option>${catOptions('', true)}</select><select data-c="bFlag"><option value="">Flag…</option><option value="none">No flag</option>${FLAGS.map(f => `<option value="${f}">${esc(flagName(f))}</option>`).join('')}</select><select data-c="bXfer"><option value="">Transfer to account…</option>${S.accounts.filter(x => !x.closed).map(x => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select><select data-c="bMove"><option value="">Move to account…</option>${S.accounts.filter(x => !x.closed).map(x => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select><button class="danger" data-a="bDelete">Delete</button><button class="ghost" data-a="bNone">Clear</button></div>`;
  h += `<table class="reg"><thead><tr><th class="ck"><input type="checkbox" data-a="txSelAll" aria-label="Select all"></th><th class="hide-s">⚑</th>${all ? '<th class="hide-s">Account</th>' : ''}<th>Date</th><th>Payee</th><th>Category</th><th class="hide-s">Memo</th><th class="r hide-s">Outflow</th><th class="r hide-s">Inflow</th>${all ? '' : '<th class="r hide-s">Balance</th>'}<th></th></tr></thead><tbody>`;
  if (ui.edit === 'new') h += editRow(null, cols, all ? (S.accounts.find(x => !x.closed && onBudget(x))?.id) : a.id);
  if (schedList.length) {
    const open = !ui.collapsed.has('_sched');
    h += `<tr class="shead"><td colspan="${cols}"><button class="caret ${open ? '' : 'closed'}" data-a="collapse" data-id="_sched">▾</button> Scheduled (${schedList.length})</td></tr>`;
    if (open) for (const s of schedList) {
      if (ui.editSched === s.id) { h += editRow(s, cols, s.accountId, true); continue }
      const side = !all && s.transferAcct === a.id && s.accountId !== a.id; const amt = side ? -s.amount : s.amount;
      h += `<tr class="sch" data-a="editSched" data-id="${s.id}"><td class="ck">🗓</td><td class="hide-s">${s.flag ? `<i class="flag ${s.flag}"></i>` : ''}</td>${all ? `<td class="hide-s">${esc(acct(s.accountId)?.name)}</td>` : ''}<td class="dt">${fmtDate(s.date)} · ${esc((E.FREQS.find(f => f[0] === s.freq) || [, ''])[1])}</td><td class="pay">${esc(side ? 'Transfer : ' + (acct(s.accountId)?.name || '') : s.payee)}</td><td class="catc">${esc(s.splits?.length ? 'Split' : catName(s.catId))}</td><td class="memo hide-s">${esc(s.memo)}</td><td class="r hide-s">${amt < 0 ? fmt(-amt) : ''}</td><td class="r hide-s">${amt > 0 ? fmt(amt) : ''}</td>${all ? '' : '<td class="hide-s"></td>'}<td class="amt num ${amt < 0 ? '' : 'pos'}">${fmt(amt)}</td><td class="clrc"><button class="ghost chip" data-a="enterNow" data-id="${s.id}" title="Enter now">Enter</button><button class="ghost chip" data-a="skipSched" data-id="${s.id}" title="Skip this one">Skip</button></td></tr>`;
    }
  }
  for (const t of list.slice(0, ui.limit)) {
    if (ui.edit === t.id) { h += editRow(t, cols, t.accountId); continue }
    const cat = t.transferAcct && !t.catId ? '' : t.catId === 'split' ? 'Split (' + (t.splits || []).length + ')' : catName(t.catId);
    h += `<tr class="tx ${ui.txSel.has(t.id) ? 'sel' : ''} ${t.approved === false ? 'unap' : ''}" data-tx="${t.id}"><td class="ck"><input type="checkbox" data-a="txSel" data-id="${t.id}" ${ui.txSel.has(t.id) ? 'checked' : ''} aria-label="Select"></td>
    <td class="hide-s"><button class="flagb" data-a="flagCycle" data-id="${t.id}" aria-label="Flag"><i class="flag ${t.flag || ''}"></i></button></td>${all ? `<td class="hide-s">${esc(acct(t.accountId)?.name)}</td>` : ''}
    <td class="dt num">${fmtDate(t.date)}</td><td class="pay">${esc(t.payee)}${t.sfPending ? ' <span class="rvw w" title="Your bank still shows this as pending">Pending</span>' : ''}</td><td class="catc">${needsCat(t) ? '<span class="needcat">Needs a category</span>' : esc(cat)}${t.approved === false && t.review ? ' ' + reviewPills(t) : ''}</td><td class="memo hide-s">${esc(t.memo)}</td>
    <td class="r hide-s">${t.amount < 0 ? fmt(-t.amount) : ''}</td><td class="r hide-s">${t.amount > 0 ? fmt(t.amount) : ''}</td>${all ? '' : `<td class="r hide-s ${run[t.id] < 0 ? 'neg' : ''}">${fmt(run[t.id])}</td>`}
    <td class="amt num">${fmt(t.amount)}</td><td class="clrc">${t.approved === false ? `<button class="chip" data-a="approve" data-id="${t.id}">${t.review ? 'Accept' : 'Approve'}</button> ` : ''}<button class="clr ${t.cleared === 'c' ? 'c' : t.cleared === 'r' ? 'r' : ''}" data-a="clr" data-id="${t.id}" title="${t.cleared === 'r' ? 'Reconciled' : t.cleared === 'c' ? 'Cleared' : 'Uncleared'}">${t.cleared === 'r' ? '🔒' : 'C'}</button></td></tr>`;
  }
  h += '</tbody></table>';
  if (!list.length && ui.edit !== 'new') h += `<div class="empty">${base.length ? 'No transactions match.' : 'No transactions yet. Add one, or link this account to your bank in Settings → Bank connection (Plaid).'}</div>`;
  if (list.length > ui.limit) h += `<button class="more" data-a="moreTx">Show more (${list.length - ui.limit} more)</button>`;
  return h;
}
const needsCat = t => { const a = acct(t.accountId); if (!a || !onBudget(a) || t.payee === 'Starting balance') return false; if (t.transferAcct) { const o = acct(t.transferAcct); if (o && onBudget(o)) return false } if (t.catId === 'split') return (t.splits || []).some(s => !s.catId); return !t.catId };
// fill categories on newly imported transactions; returns how many got one
function autoFill(list, rows) {
  const sug = makeSuggester(S), bc = {};
  for (const r of rows || []) if (r.bankCat) bc[`${r.date}|${r.amount}|${E.cleanPayee(r.payee)}`] = r.bankCat;
  let n = 0;
  for (const t of list) {
    const bank = bc[`${t.date}|${t.amount}|${E.cleanPayee(t.importPayee || t.payee)}`] || '';
    if (bank) t.bankCat = bank;
    if (t.transferAcct) continue;
    const s = sug(t.payee, bank, t.importPayee, t.amount);
    if (s && s.transfer && s.transfer !== t.accountId) { t._xfer = s.transfer; t.autoCat = 'rule'; n++ }
    else if (s && s.needAcct) { t._needAcct = s.needAcct }
    else if (s && s.catId && (!t.catId || s.why === 'rule')) { t.catId = s.catId; t.autoCat = s.why; n++ } else if (t.catId) { t.autoCat = 'history'; n++ }
  }
  return n;
}
// turn rule transfers (t._xfer) into real transfers; links to a matching transaction already in the other account
function linkTransfers(list) {
  for (const t of list) {
    const to = t._xfer; delete t._xfer; if (!to) continue;
    const other = S.txns.find(x => x.accountId === to && !x.transferAcct && x.amount === -t.amount && Math.abs(E.daysBetween(x.date, t.date)) <= 5);
    const [a, b] = E.transferPair(S, t, to, other ? other.id : uid()); Object.assign(t, a);
    if (other) Object.assign(other, { ...b, cleared: other.cleared, importId: other.importId, approved: other.approved }); else S.txns.push(b);
  }
}
const autoApprove = () => S.settings.autoApprove !== false;
// run rules + review over transactions still waiting for you (after new rules, or on demand)
function recheck(onlyIds) {
  const scope = ui.route === 'acct' && ui.acct !== 'all' ? ui.acct : null;
  const list = S.txns.filter(t => t.approved === false && !t.transferAcct && (onlyIds ? onlyIds.has(t.id) : !scope || t.accountId === scope));
  for (const t of list) { if (t.importPayee) { const c = E.cleanPayee(t.importPayee), was = E.applyRules({ payeeRules: [] }, c); if (t.payee === c || t.payee === was || !t.payee) t.payee = E.applyRules(S, c) } if ((t.autoCat || !t.catId) && !t.splits) { t.catId = null; delete t.autoCat } }
  autoFill(list); linkTransfers(list); return reviewImport(S, list, { autoApprove: autoApprove() });
}
const REASON = { nocat: 'b', new: 'w', changed: 'w', unusual: 'w', dupe: 'b' };
document.head.insertAdjacentHTML('beforeend', `<style>.fillb{font-size:11.5px;font-weight:600;padding:1px 8px;min-height:0;line-height:18px;border-radius:999px;margin:3px 0 0 6px;background:rgba(210,174,92,.18);border:1px solid rgba(210,174,92,.55);color:inherit;vertical-align:middle;white-space:nowrap}.gl+.fillb{margin-left:0}.cn+.fillb,.bar+.fillb{margin-left:0}.gh .fillb{margin:0 0 0 auto}.fillb:hover{background:rgba(210,174,92,.32)}.rtab{display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end}.rta .fillall{font-weight:600}.rta .fillall b{display:inline;font-size:inherit}@media(max-width:760px){.rta{flex-wrap:wrap}.rtab{flex:1 1 100%;justify-content:stretch}.rtab button{flex:1 1 auto}.fillall .lg{display:none}.gh .fillb{display:none}}</style>`);
document.head.insertAdjacentHTML('beforeend', `<style>.rvw{display:inline-block;font-size:11px;font-weight:600;line-height:16px;border-radius:5px;padding:0 5px;margin:1px 0 1px 4px;white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis;vertical-align:middle}.rvw.w{background:rgba(217,138,0,.16);color:#8a5600}.rvw.b{background:rgba(221,51,51,.14);color:#a32020}:root[data-theme=dark] .rvw.w{color:#f0b54a}:root[data-theme=dark] .rvw.b{color:#ff8a80}a.review .badge{margin-left:auto}.splits[hidden]{display:none}.rtabs{overflow-x:auto;scrollbar-width:none}.rtabs a{flex:none;white-space:nowrap}.hbar{display:grid;grid-template-columns:minmax(0,9.5em) minmax(0,1fr) auto;gap:10px;align-items:center;padding:5px 0;font-size:13px}.hbar .hl{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.hbar .ht{height:12px;display:block}.hbar .ht i{display:block;height:100%;border-radius:0 4px 4px 0;min-width:2px}.hbar b{font-weight:600;min-width:5.5em;text-align:right}.sbody details.panel{display:block}details.sec-d>summary{cursor:pointer;list-style:none;display:flex;align-items:center;gap:8px;user-select:none}details.sec-d>summary::-webkit-details-marker{display:none}details.sec-d>summary::before{content:'▸';color:var(--dim);width:12px}details.sec-d[open]>summary::before{content:'▾'}details.sec-d>summary+*{margin-top:12px}details.sec-d>*+*{margin-top:12px}</style>`);
document.head.insertAdjacentHTML('beforeend', `<style>.bill{display:grid;grid-template-columns:minmax(0,1fr) auto auto 30px;gap:12px;align-items:center;padding:10px 0;border-bottom:1px solid var(--line2)}.bill:last-child{border-bottom:0}.bill .bname{overflow:hidden;display:flex;flex-direction:column;align-items:flex-start;text-align:left;min-width:0;padding:0;background:none;border:0;color:inherit;cursor:pointer}.bill .bname span{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.bill .bname b{font-weight:600;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.bill .bname span,.bill .bamt span,.bill .bdue span{font-size:12px}.bill .bamt,.bill .bdue{display:flex;flex-direction:column;align-items:flex-end;white-space:nowrap}.bill .bdue{min-width:7.5em}.bill .soon{color:#a87a12;font-weight:600;font-size:12px}.bill.dim{opacity:.6}.bill .bx{min-height:0;padding:2px 6px;font-size:13px}.ivx .ivn{display:block;max-width:240px;overflow:hidden;text-overflow:ellipsis}.ivpick{display:flex;align-items:center;gap:8px;margin:0 0 12px;font-size:14px}.ivpick select{width:auto;flex:1}@media(max-width:760px){.ivx{padding:8px 12px}.ivx table{table-layout:fixed;width:100%}.ivx th:first-child,.ivx td:first-child{width:60%}.ivx .ivn{max-width:100%}.ivx th,.ivx td{padding:6px 6px}}@media(max-width:760px){.bill{grid-template-columns:minmax(0,1fr) auto 26px}.bill .bdue{grid-column:1/3;grid-row:2;flex-direction:row;gap:8px;align-items:center;margin-top:-6px;min-width:0}.bill .bx{grid-column:3;grid-row:1}}</style>`);
document.head.insertAdjacentHTML('beforeend', `<style>tr.txp{cursor:pointer}tr.txp:hover td{background:var(--hover)}</style>`);
document.head.insertAdjacentHTML('beforeend', `<style>.plan td.nd{color:var(--dim)}.plan td.nd.w{color:#a87a12;font-weight:600}:root[data-theme=dark] .plan td.nd.w{color:#f0b54a}.plan th.cN{width:96px}@media(max-width:760px){.plan th.cN{width:68px}.plan td.nd{font-size:12px}}</style>`);
const reviewPills = t => (t.review || []).filter(r => !(r.msg === 'No category found' && needsCat(t))).map(r => `<span class="rvw ${REASON[r.k] || 'w'}" title="${esc(r.msg)}">${esc(r.msg)}</span>`).join('');
// after you pick a category for one transaction, give it to other uncategorized ones from the same payee
function spreadCat(src) {
  if (!src || !src.catId || src.catId === 'split' || src.catId === 'rta') return 0; const k = normPayee(src.importPayee || src.payee); if (!k) return 0; let n = 0;
  const same = t => normPayee(t.importPayee || t.payee) === k || normPayee(t.payee) === k;
  for (const t of S.txns) {
    if (t === src || t.splits || t.transferAcct || Math.sign(t.amount) !== Math.sign(src.amount) || !same(t)) continue;
    const guessed = t.approved === false && (t.autoCat === 'guess' || t.autoCat === 'bank');
    if (!needsCat(t) && !guessed) continue;
    t.catId = src.catId; t.autoCat = 'history'; n++;
    if (t.review) { t.review = t.review.filter(r => r.k !== 'new' && r.k !== 'nocat'); if (!t.review.length) { delete t.review; if (autoApprove()) t.approved = true } }
  }
  return n;
}
// you turned an imported payment into a transfer: add a rule for next time and convert the others from the same payee
function xferRule(payee, to, amount, from) {
  const dir = amount < 0 ? 'out' : 'in';
  if (!S.catRules.some(r => r.match.toLowerCase() === payee.toLowerCase() && (r.transferAcct || r.transferName) && (r.dir || dir) === dir)) S.catRules.unshift({ match: payee, transferAcct: to, dir });
  const list = S.txns.filter(x => !x.transferAcct && x.payee === payee && x.accountId === from && x.cleared !== 'r' && Math.sign(x.amount) === Math.sign(amount));
  list.forEach(x => { x._xfer = to; x.approved = true; delete x.review; delete x.autoCat }); linkTransfers(list);
  return 1 + list.length;
}
const flagName = f => S.flagNames?.[f] || f[0].toUpperCase() + f.slice(1);
function catOptions(sel, noRta) {
  let h = noRta ? '' : `<optgroup label="Inflow"><option value="rta" ${sel === 'rta' ? 'selected' : ''}>Ready to Assign</option></optgroup>`;
  for (const g of S.groups) { const cs = g.cats.filter(c => !c.hidden || c.id === sel); if (cs.length) h += `<optgroup label="${esc(g.name)}">${cs.map(c => `<option value="${c.id}" ${c.id === sel ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</optgroup>` }
  return h;
}
function editRow(t, cols, accId, isSched) {
  const isNew = !t; t = t || { date: today(), payee: '', catId: '', memo: '', amount: 0, cleared: 'u', flag: '' };
  const others = S.accounts.filter(x => !x.closed && x.id !== (t.accountId || accId));
  const payees = [...new Set(S.txns.filter(x => !x.transferAcct && x.payee && x.payee !== 'Starting balance').map(x => x.payee))].sort();
  const splits = t.catId === 'split' || (t.splits && t.splits.length) ? (t.splits || []) : null;
  const splitRow = s => `<div class="srow2"><select data-s="catId"><option value="">Category…</option>${catOptions(s.catId)}</select><input data-s="memo" placeholder="Memo" value="${esc(s.memo || '')}"><input data-s="out" inputmode="decimal" placeholder="Outflow" value="${s.amount < 0 ? dec(-s.amount) : ''}"><input data-s="in" inputmode="decimal" placeholder="Inflow" value="${s.amount > 0 ? dec(s.amount) : ''}"><button type="button" class="ghost" data-a="rmSplit" aria-label="Remove split">✕</button></div>`;
  return `<tr class="edit"><td colspan="${cols}"><form id="txf" class="txf" data-id="${t.id || ''}" data-sched="${isSched ? 1 : ''}">
   <label>Account<select name="acc">${S.accounts.filter(x => !x.closed || x.id === (t.accountId || accId)).map(x => `<option value="${x.id}" ${(t.accountId || accId) === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>
   <label>Date<input type="date" name="date" required value="${t.date}"></label>
   <label>Transfer to<select name="xfer"><option value="">Not a transfer</option>${others.map(x => `<option value="${x.id}" ${t.transferAcct === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>
   <label class="w2">Payee<input name="payee" list="payeeList" autocomplete="off" value="${esc(t.transferAcct ? 'Transfer : ' + (acct(t.transferAcct)?.name || '') : t.payee)}" placeholder="Payee, or pick a Transfer"></label>
   <datalist id="payeeList">${others.map(x => `<option value="Transfer : ${esc(x.name)}">`).join('')}${payees.map(p => `<option value="${esc(p)}">`).join('')}</datalist>
   <label class="w2">Category<select name="cat" ${t.transferAcct && onBudget(acct(t.transferAcct) || {}) === onBudget(acct(t.accountId) || {}) ? 'disabled' : ''}><option value="">${t.transferAcct ? '(none — transfer)' : 'Choose a category…'}</option>${catOptions(t.catId === 'split' ? '' : t.catId)}<option value="split" ${splits ? 'selected' : ''}>Split (multiple categories)…</option></select></label>
   <label class="w2">Memo<input name="memo" value="${esc(t.memo)}"></label>
   <label>Outflow<input name="out" inputmode="decimal" value="${t.amount < 0 ? dec(-t.amount) : ''}" placeholder="0.00"></label>
   <label>Inflow<input name="in" inputmode="decimal" value="${t.amount > 0 ? dec(t.amount) : ''}" placeholder="0.00"></label>
   <label>Flag<select name="flag"><option value="">None</option>${FLAGS.map(f => `<option value="${f}" ${t.flag === f ? 'selected' : ''}>${esc(flagName(f))}</option>`).join('')}</select></label>
   ${isNew || isSched ? `<label>Repeat<select name="freq">${E.FREQS.map(([k, l]) => `<option value="${k}" ${(t.freq || 'once') === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>` : `<label class="inline"><input type="checkbox" name="cleared" ${t.cleared === 'c' || t.cleared === 'r' ? 'checked' : ''}> Cleared</label>`}
   <div class="splits" id="splits" ${splits ? '' : 'hidden'}>${(splits && splits.length ? splits : [{}, {}]).map(splitRow).join('')}<div class="btns"><span class="muted l" id="splitLeft"></span><button type="button" data-a="addSplit">+ Add split</button></div><template id="splitT">${splitRow({})}</template></div>
   <div class="btns all">${!isNew ? `<button type="button" class="danger l" data-a="delTx">Delete</button>` : '<span class="muted l">Future dates or a repeat create a scheduled transaction.</span>'}<button type="button" data-a="cancelTx">Cancel</button>${isNew ? '<button type="submit" name="again" value="1">Save and add another</button>' : ''}<button type="submit" class="pri">Save</button></div>
  </form></td></tr>`;
}
// ---------- add a transaction: a simple sheet (amount first, like a phone banking app) ----------
function addSheet(keep) {
  const accId = keep?.acc || (ui.route === 'acct' && acct(ui.acct) && !acct(ui.acct).closed ? ui.acct : S.accounts.find(x => !x.closed && onBudget(x))?.id);
  const payees = [...new Set(S.txns.filter(x => !x.transferAcct && x.payee && x.payee !== 'Starting balance' && x.payee !== 'Market change').map(x => x.payee))].sort();
  const open = S.accounts.filter(x => !x.closed);
  const row = (label, ctl, cls = '') => `<label class="arow ${cls}"><span>${label}</span>${ctl}</label>`;
  ui.edit = null; ui.editSched = null;
  modal(`<form id="txf" class="addtx" data-id="" novalidate>
    <div class="atop"><h3>New transaction</h3><button type="button" class="ghost ax" data-a="closeModal" aria-label="Close">✕</button></div>
    <div class="seg"><button type="button" data-a="atMode" data-k="out" class="on">Expense</button><button type="button" data-a="atMode" data-k="in">Income</button><button type="button" data-a="atMode" data-k="xfer">Transfer</button></div>
    <div class="amt"><span id="atSign">−$</span><input id="atAmt" inputmode="decimal" placeholder="0.00" autocomplete="off" aria-label="Amount"></div>
    <input type="hidden" name="out"><input type="hidden" name="in">
    <div class="acard">
      ${row('Payee', `<input name="payee" list="atPayees" autocomplete="off" placeholder="Who was it?">`, 'r-payee')}
      <datalist id="atPayees">${payees.map(p => `<option value="${esc(p)}">`).join('')}</datalist>
      ${row('Category', `<select name="cat"><option value="">Choose…</option>${catOptions('')}</select>`, 'r-cat')}
      ${row('To account', `<select name="xfer"><option value="">Choose…</option>${open.map(x => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select>`, 'r-xfer')}
      ${row('<span class="r-from">From account</span><span class="r-acc">Account</span>', `<select name="acc">${open.map(x => `<option value="${x.id}" ${x.id === accId ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>`, 'r-acct')}
      <div class="arow"><span>Date</span><div class="adate"><button type="button" class="chip" data-a="atDay" data-d="t">Today</button><button type="button" class="chip" data-a="atDay" data-d="y">Yesterday</button><input type="date" name="date" value="${keep?.date || today()}" required></div></div>
      ${row('Memo', `<input name="memo" placeholder="Optional" autocomplete="off">`)}
    </div>
    <details class="amore"><summary>More options</summary><div class="acard">
      ${row('Flag', `<select name="flag"><option value="">None</option>${FLAGS.map(f => `<option value="${f}">${esc(flagName(f))}</option>`).join('')}</select>`)}
      ${row('Repeat', `<select name="freq">${E.FREQS.map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select>`)}
      <span class="muted" style="font-size:12px;padding:0 2px">A future date or a repeat makes it a scheduled transaction.</span>
    </div></details>
    <div class="abtns"><button type="submit" name="again" value="1">Save & add another</button><button type="submit" class="pri">Save</button></div>
  </form>`);
  const f = $('#txf.addtx'); f.dataset.mode = 'out'; atMode(keep?.mode || 'out');
  // pick the category you used last time for this payee
  f.payee.addEventListener('change', () => { if (f.cat.dataset.touched) return; const p = f.payee.value.trim().toLowerCase(); const last = S.txns.filter(t => (t.payee || '').toLowerCase() === p && t.catId && t.catId !== 'split').sort((a, b) => b.date < a.date ? -1 : 1)[0]; if (last && f.cat.querySelector(`option[value="${last.catId}"]`)) f.cat.value = last.catId });
  f.cat.addEventListener('change', () => { f.cat.dataset.touched = 1 });
  f.date.addEventListener('change', atChips); atChips();
  setTimeout(() => $('#atAmt')?.focus(), 60);
}
function atMode(k) {
  const f = $('#txf.addtx'); if (!f) return; f.dataset.mode = k;
  f.querySelectorAll('.seg button').forEach(b => b.classList.toggle('on', b.dataset.k === k));
  $('#atSign').textContent = k === 'in' ? '+$' : k === 'xfer' ? '$' : '−$';
  f.querySelector('.r-payee').hidden = k === 'xfer'; f.querySelector('.r-xfer').hidden = k !== 'xfer'; f.querySelector('.r-cat').hidden = k === 'xfer';
  f.querySelector('.r-from').hidden = k !== 'xfer'; f.querySelector('.r-acc').hidden = k === 'xfer';
  f.payee.placeholder = k === 'in' ? 'Who paid you?' : 'Who was it?';
  if (k === 'in' && !f.cat.dataset.touched) f.cat.value = 'rta';
  if (k === 'out' && f.cat.value === 'rta' && !f.cat.dataset.touched) f.cat.value = '';
}
function atChips() { const f = $('#txf.addtx'); if (!f) return; f.querySelectorAll('.adate .chip').forEach(c => c.classList.toggle('on', f.date.value === (c.dataset.d === 'y' ? E.addDays(today(), -1) : today()))) }
// fill the hidden outflow/inflow fields and save through the same code as the register
function atSubmit(f, again) {
  const v = parse($('#atAmt').value || ''); if (!v || isNaN(v) || v < 0) { toast('Enter an amount'); $('#atAmt').focus(); return }
  const k = f.dataset.mode; f.out.value = k === 'in' ? '' : dec(v); f.in.value = k === 'in' ? dec(v) : '';
  if (k === 'xfer') { if (!f.xfer.value) return toast('Pick the account it went to'); if (f.xfer.value === f.acc.value) return toast('Pick two different accounts'); f.payee.value = ''; const to = acct(f.xfer.value); f.cat.value = to && !onBudget(to) && onBudget(acct(f.acc.value)) ? f.cat.value : '' }
  else { f.xfer.value = ''; if (!f.payee.value.trim()) { toast(k === 'in' ? 'Who paid you?' : 'Enter who you paid'); f.payee.focus(); return } }
  const keep = { acc: f.acc.value, date: f.date.value, mode: k };
  ui.edit = 'sheet'; saveTx(f, false);
  if (ui.edit === 'sheet') { ui.edit = null; return }   // didn't save (a message says why)
  ui.edit = null; closeModal(); if (again) setTimeout(() => addSheet(keep), 50);
}
function vAccountsList() {
  const b = E.balances(S); const secs = [['Cash', a => onBudget(a) && !isCredit(a) && !a.closed], ['Credit', a => isCredit(a) && !a.closed], ['Tracking', a => !onBudget(a) && !a.closed], ['Closed', a => a.closed]];
  let h = `<div class="alist"><a href="#acct/all"><b>All Accounts</b><b>${fmt(S.accounts.filter(a => !a.closed).reduce((s, a) => s + b[a.id].working, 0))}</b></a>`;
  for (const [l, f] of secs) { const list = S.accounts.filter(f); if (!list.length) continue; h += `<div><h3><span>${l}</span><span>${fmt(list.reduce((s, a) => s + b[a.id].working, 0))}</span></h3>${list.map(a => `<a href="#acct/${a.id}"><span>${esc(a.name)}</span><b class="${b[a.id].working < 0 ? 'neg' : ''}">${fmt(b[a.id].working)}</b></a>`).join('')}</div>` }
  return h + `<button class="pri" data-a="addAcct">+ Add Account</button></div>`;
}

// ---------- reflect ----------
const RR = [['thisMonth', 'This month'], ['lastMonth', 'Last month'], ['last3', 'Last 3 months'], ['last6', 'Last 6 months'], ['last12', 'Last 12 months'], ['ytd', 'Year to date'], ['lastYear', 'Last year'], ['all', 'All dates']];
function rrange() {
  const n = curM(), y = n.slice(0, 4); const first = S.txns.reduce((a, t) => t.date && ymOf(t.date) < a ? ymOf(t.date) : a, n);
  switch (ui.rrange) { case 'thisMonth': return [n, n]; case 'lastMonth': return [addM(n, -1), addM(n, -1)]; case 'last3': return [addM(n, -2), n]; case 'last6': return [addM(n, -5), n]; case 'last12': return [addM(n, -11), n]; case 'ytd': return [y + '-01', n]; case 'lastYear': return [(y - 1) + '-01', (y - 1) + '-12']; default: return [first, n] }
}
const monthsIn = (a, b) => { const r = []; for (let m = a; m <= b; m = addM(m, 1)) r.push(m); return r };
const SER = ['--s1', '--s2', '--s3', '--s4', '--s5', '--s6', '--s7', '--s8'];
const RTABS = [['months', 'This vs Last Month', 'pie'], ['breakdown', 'Spending Breakdown', 'donut'], ['trends', 'Spending Trends', 'trend'], ['networth', 'Net Worth', 'wallet'], ['ivx', 'Income v Expense', 'scale'], ['bills', 'Bills & Subscriptions', 'repeat'], ['loans', 'Loan Payoff', 'target']];
const rTitle = k => (RTABS.find(t => t[0] === k) || [])[1] || 'Reflect';
// Reflect home: every report as a row with a live one-line summary, grouped like a phone settings screen
function rHome() {
  const cur = curM(), sp = E.spendingBy(S, cur, cur), spent = Object.values(sp).reduce((a, v) => a + Math.max(0, v), 0);
  const prevSp = Object.values(E.spendingBy(S, addM(cur, -1), addM(cur, -1))).reduce((a, v) => a + Math.max(0, v), 0);
  const b = E.balances(S), nw = S.accounts.filter(a => !a.closed).reduce((a, x) => a + (b[x.id]?.working || 0), 0);
  let bills = null; try { bills = findRecurring(S, today(), S.settings.notBills || []) } catch (e) { }
  const loans = S.settings.loans || [];
  const row = (k, sub) => { const t = RTABS.find(x => x[0] === k); return `<a class="srow rrow" href="#reflect/${k}"><span class="sic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${SIC[t[2]] || ''}</svg></span><span class="stx"><b>${t[1]}</b><small>${sub}</small></span><span class="chev">›</span></a>` };
  return `<div class="sbody">
  <a class="rhero" href="#reflect/months"><span class="muted">${monthName(cur)} so far</span><span class="hero num">${fmt(spent)}</span><span class="muted">spent${prevSp ? ` · ${fmt(prevSp)} last month` : ''}</span></a>
  ${sgrp('Spending', [row('months', `${monthName(cur)} vs ${monthName(addM(cur, -1))}`), row('breakdown', 'Where your money goes'), row('trends', 'Categories over time')])}
  ${sgrp('Big picture', [row('networth', `${fmt(nw)} today`), row('ivx', 'What came in vs went out')])}
  ${sgrp('Plan ahead', [row('bills', bills ? `${bills.items.length} recurring · ${fmt(bills.monthly)}/mo` : 'Your recurring charges'), row('loans', loans.length ? `${loans.length} loan${loans.length > 1 ? 's' : ''} · ${fmt(loans.reduce((a, l) => a + (l.balance || 0), 0))} owed` : 'See when you\'ll be debt-free')])}
  </div>`;
}
function vReflect() {
  if (!RTABS.some(t => t[0] === ui.reflect)) return rHome();
  const ranged = !['months', 'bills', 'loans'].includes(ui.reflect);
  let h = `<div class="rhead"><a class="rback" href="#reflect">‹ Reflect</a><h2>${rTitle(ui.reflect)}</h2>${ranged ? `<select data-c="rrange" class="rrange">${RR.map(([k, l]) => `<option value="${k}" ${ui.rrange === k ? 'selected' : ''}>${l}</option>`).join('')}</select>` : ''}</div><div class="rbody">`;
  if (ui.reflect === 'months') return h + rMonths() + '</div>';
  if (ui.reflect === 'bills') return h + rBills() + '</div>';
  if (ui.reflect === 'loans') return h + rLoans() + '</div>';
  const [from, to] = rrange(), months = monthsIn(from, to);
  if (ui.reflect === 'breakdown') h += rBreakdown(from, to, months);
  else if (ui.reflect === 'trends') h += rTrends(months);
  else if (ui.reflect === 'networth') h += rNetWorth(months);
  else if (ui.reflect === 'ivx') h += rIvx(months);
  else h += rAom(months);
  return h + '</div>';
}
function rBreakdown(from, to, months) {
  const sp = E.spendingBy(S, from, to);
  const groups = S.groups.map(g => ({ g, cats: g.cats.map(c => ({ c, v: sp[c.id] || 0 })).filter(x => x.v > 0).sort((a, b) => b.v - a.v) })).map(x => ({ ...x, v: x.cats.reduce((s, c) => s + c.v, 0) })).filter(x => x.v > 0).sort((a, b) => b.v - a.v);
  const unc = sp.unc || Object.entries(sp).filter(([k]) => !regularCats().some(c => c.id === k)).reduce((s, [, v]) => s + v, 0);
  const total = groups.reduce((s, x) => s + x.v, 0) + Math.max(0, unc);
  if (total <= 0) return '<div class="panel empty">No spending in this period.</div>';
  const top = groups.slice(0, 7), rest = groups.slice(7); const slices = top.map((x, i) => ({ name: x.g.name, v: x.v, col: `var(${SER[i]})`, id: x.g.id }));
  const other = rest.reduce((s, x) => s + x.v, 0) + Math.max(0, unc); if (other > 0) slices.push({ name: 'Other', v: other, col: 'var(--sOther)', id: '_other' });
  let a0 = -Math.PI / 2, arcs = ''; const R = 90, r = 58, cx = 110, cy = 110;
  for (const s of slices) { const a1 = a0 + s.v / total * Math.PI * 2 - (slices.length > 1 ? 0.02 : 0); const big = a1 - a0 > Math.PI ? 1 : 0; const p = (A, rad) => `${cx + rad * Math.cos(A)},${cy + rad * Math.sin(A)}`; arcs += slices.length === 1 ? `<circle cx="${cx}" cy="${cy}" r="${(R + r) / 2}" fill="none" stroke="${s.col}" stroke-width="${R - r}"/>` : `<path d="M${p(a0, R)} A${R},${R} 0 ${big} 1 ${p(a1, R)} L${p(a1, r)} A${r},${r} 0 ${big} 0 ${p(a0, r)}Z" fill="${s.col}" data-tip="${esc(s.name)}\n${fmt(s.v)} · ${(s.v / total * 100).toFixed(1)}%"/>`; a0 = a1 + (slices.length > 1 ? 0.02 : 0) }
  const list = slices.map(s => { let row = `<div class="brow" data-a="rOpen" data-id="${s.id}"><i style="background:${s.col}"></i><span>${esc(s.name)}</span><b class="num">${fmt(s.v)}</b><span class="p">${(s.v / total * 100).toFixed(1)}%</span></div>`; const gg = groups.find(x => x.g.id === s.id) ; if (ui.rOpen === s.id && gg) row += gg.cats.map(c => `<div class="brow sub"><i></i><span>${esc(c.c.name)}</span><b class="num">${fmt(c.v)}</b><span class="p">${(c.v / total * 100).toFixed(1)}%</span></div>`).join(''); if (ui.rOpen === s.id && s.id === '_other') row += rest.map(x => `<div class="brow sub"><i></i><span>${esc(x.g.name)}</span><b class="num">${fmt(x.v)}</b><span class="p">${(x.v / total * 100).toFixed(1)}%</span></div>`).join(''); return row }).join('');
  return `<div class="rgrid"><div class="panel"><span class="muted">Total spending</span><div class="hero num">${fmt(total)}</div><span class="muted">${fmt(Math.round(total / months.length))} average per month · ${months.length} month${months.length > 1 ? 's' : ''}</span>
  <svg class="chart" viewBox="0 0 220 220" style="max-width:300px;margin:12px auto 0" role="img" aria-label="Spending by category group">${arcs}<text x="110" y="106" text-anchor="middle" style="font-size:12px">Spending</text><text x="110" y="124" text-anchor="middle" style="font-size:14px;font-weight:700;fill:var(--ink)">${fmt(total).replace(/\.\d\d$/, '')}</text></svg></div>
  <div class="panel"><h3 style="margin-bottom:8px">By category group</h3><span class="muted">Click a group to see its categories.</span>${list}</div></div>`;
}
// donut of slices [{name, v, col}]
function donut(slices, total, label) {
  let a0 = -Math.PI / 2, arcs = ''; const R = 90, r = 58, cx = 110, cy = 110, gap = slices.length > 1 ? 0.02 : 0;
  for (const s of slices) { const a1 = a0 + s.v / total * Math.PI * 2 - gap; const big = a1 - a0 > Math.PI ? 1 : 0; const p = (A, rad) => `${cx + rad * Math.cos(A)},${cy + rad * Math.sin(A)}`; arcs += slices.length === 1 ? `<circle cx="${cx}" cy="${cy}" r="${(R + r) / 2}" fill="none" stroke="${s.col}" stroke-width="${R - r}" data-tip="${esc(s.name)}\n${fmt(s.v)} · 100%"/>` : `<path d="M${p(a0, R)} A${R},${R} 0 ${big} 1 ${p(a1, R)} L${p(a1, r)} A${r},${r} 0 ${big} 0 ${p(a0, r)}Z" fill="${s.col}" data-tip="${esc(s.name)}\n${fmt(s.v)} · ${(s.v / total * 100).toFixed(1)}%"/>`; a0 = a1 + gap }
  return `<svg class="chart" viewBox="0 0 220 220" style="max-width:260px;margin:8px auto 0" role="img" aria-label="${esc(label)}">${arcs}<text x="110" y="106" text-anchor="middle" style="font-size:12px">Spent</text><text x="110" y="124" text-anchor="middle" style="font-size:14px;font-weight:700;fill:var(--ink)">${fmt(total).replace(/\.\d\d$/, '')}</text></svg>`;
}
// Reflect default: last month and this month side by side, each with a pie (by group) and a bar chart (by category)
function rMonths() {
  const cur = curM(), prev = addM(cur, -1), ms = [prev, cur];
  const sp = ms.map(m => E.spendingBy(S, m, m));
  const catGroup = {}; for (const g of S.groups) for (const c of g.cats) catGroup[c.id] = g;
  // one color per group, the same in both months (ranked by the two months together)
  const gTot = {}; sp.forEach(o => { for (const id in o) if (o[id] > 0) { const g = catGroup[id]; const k = g ? g.id : '_unc'; gTot[k] = (gTot[k] || 0) + o[id] } });
  const ranked = Object.keys(gTot).sort((a, b) => gTot[b] - gTot[a]), col = {}; ranked.forEach((k, i) => col[k] = i < 7 ? `var(${SER[i]})` : 'var(--sOther)');
  const gName = k => k === '_unc' ? 'Uncategorized' : S.groups.find(g => g.id === k)?.name || 'Other';
  // a shared scale so bar lengths compare across the two months
  const top = sp.map(o => Object.entries(o).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]));
  const maxV = Math.max(1, ...top.map(l => l[0]?.[1] || 0));
  const legend = `<div class="legend" style="margin:0 0 14px">${ranked.slice(0, 7).map(k => `<span><i style="background:${col[k]}"></i>${esc(gName(k))}</span>`).join('')}${ranked.length > 7 ? '<span><i style="background:var(--sOther)"></i>Other</span>' : ''}</div>`;
  const panel = (m, i) => {
    const o = sp[i], list = top[i], total = list.reduce((s, [, v]) => s + v, 0);
    const inc = S.txns.filter(t => ymOf(t.date) === m && onBudget(acct(t.accountId)) && t.payee !== 'Starting balance').reduce((s, t) => s + lines(t).filter(l => l.catId === 'rta').reduce((x, l) => x + l.amount, 0), 0);
    const head = `<h3 style="margin:0">${monthName(m)}${m === cur ? ' <span class="muted" style="font-weight:400">· so far</span>' : ''}</h3><div class="hero num" style="margin-top:6px">${fmt(total)}</div><span class="muted">spent · ${fmt(inc)} income${inc ? ` · ${fmt(inc - total)} ${inc >= total ? 'left' : 'over'}` : ''}</span>`;
    if (!total) return `<div class="panel">${head}<div class="empty">No spending yet.</div></div>`;
    const byG = {}; for (const [id, v] of list) { const g = catGroup[id]; const k = g ? g.id : '_unc'; byG[k] = (byG[k] || 0) + v }
    const slices = ranked.filter(k => byG[k]).map(k => ({ name: gName(k), v: byG[k], col: col[k] }));
    const shown = list.slice(0, 10), rest = list.slice(10).reduce((s, [, v]) => s + v, 0);
    const bars = shown.map(([id, v]) => { const g = catGroup[id], k = g ? g.id : '_unc'; return `<div class="hbar" data-tip="${esc(catName(id) || 'Uncategorized')}\n${fmt(v)} · ${(v / total * 100).toFixed(1)}%"><span class="hl">${esc(catName(id) || 'Uncategorized')}</span><span class="ht"><i style="width:${Math.max(1, v / maxV * 100)}%;background:${col[k]}"></i></span><b class="num">${fmt(v)}</b></div>` }).join('')
      + (rest > 0 ? `<div class="hbar"><span class="hl muted">${list.length - 10} more categories</span><span class="ht"><i style="width:${Math.max(1, rest / maxV * 100)}%;background:var(--sOther)"></i></span><b class="num">${fmt(rest)}</b></div>` : '');
    return `<div class="panel">${head}${donut(slices, total, 'Spending by group, ' + monthName(m))}<h4 style="margin:16px 0 8px">By category</h4>${bars}</div>`;
  };
  return legend + `<div class="rgrid">${ms.map(panel).join('')}</div>`;
}
// Reflect: recurring bills and subscriptions found in your transaction history
function rBills() {
  const r = findRecurring(S, today(), S.settings.notBills || []);
  const dueTxt = x => { const d = E.daysBetween(today(), x.next); return d < 0 ? `due ${fmtDate(x.next)} · ${-d} day${d === -1 ? '' : 's'} late` : d === 0 ? 'due today' : d <= 7 ? `due in ${d} day${d === 1 ? '' : 's'}` : `next ${fmtDate(x.next)}` };
  const row = (x, opts = {}) => `<div class="bill ${opts.dim ? 'dim' : ''}"><button class="bname link" data-a="billTx" data-id="${esc(x.payee)}" title="Paid ${x.count} times${acct(x.accountId) ? ' from ' + esc(acct(x.accountId).name) : ''}. Tap to see them."><b>${esc(x.payee)}</b><span class="muted">${esc(x.catName || 'No category')} · ${esc(x.cadenceLabel)}</span></button>
    <div class="bamt"><b class="num">${fmt(x.amount)}</b>${x.varies ? `<span class="muted">${fmt(x.low)}–${fmt(x.high)}</span>` : ''}</div>
    <div class="bdue"><span class="${opts.dim ? 'muted' : E.daysBetween(today(), x.next) <= 3 ? 'soon' : 'muted'}">${opts.dim ? 'last paid ' + fmtDate(x.lastDate) : dueTxt(x)}</span>${x.cadence !== 'monthly' ? `<span class="muted">${fmt(x.monthly)}/mo</span>` : ''}</div>
    <button class="ghost bx" data-a="${opts.hidden ? 'unhideBill' : 'notBill'}" data-id="${esc(x.key)}" title="${opts.hidden ? 'Show again' : 'Not a bill: hide it'}">${opts.hidden ? 'Show' : '✕'}</button></div>`;
  const sect = (title, list, note) => list.length ? `<div class="panel"><div class="btns" style="justify-content:space-between;margin:0 0 6px"><h3 style="margin:0">${title}</h3><b class="num">${fmt(list.reduce((s, x) => s + x.monthly, 0))}/mo</b></div>${note ? `<span class="muted">${note}</span>` : ''}${list.map(x => row(x)).join('')}</div>` : '';
  const bills = r.items.filter(x => x.kind === 'bill'), subs = r.items.filter(x => x.kind === 'sub');
  const soon = r.items.filter(x => { const d = E.daysBetween(today(), x.next); return d >= 0 && d <= 7 }).reduce((s, x) => s + x.amount, 0);
  if (!r.items.length && !r.stopped.length && !r.hidden.length) return '<div class="panel empty">No repeating charges found yet. Once a payee has charged you on a regular schedule (for example two or more months in a row), it shows up here.</div>';
  return `<div class="panel"><span class="muted">Recurring bills and subscriptions</span><div class="hero num">${fmt(r.monthly)}<span class="muted" style="font-size:16px;font-weight:500"> / month</span></div><span class="muted">${r.items.length} found in your transactions · ${fmt(r.monthly * 12)} a year${soon ? ` · ${fmt(soon)} due in the next 7 days` : ''}</span></div>
  <div class="rgrid" style="margin-top:18px">${sect('Bills', bills)}${sect('Subscriptions', subs)}</div>
  ${r.stopped.length ? `<div class="panel" style="margin-top:18px"><h3 style="margin:0 0 4px">Possibly cancelled</h3><span class="muted">These used to repeat but haven't charged you when expected. Not counted in the total.</span>${r.stopped.map(x => row(x, { dim: 1 })).join('')}</div>` : ''}
  <p class="muted pad" style="padding-top:12px">Found automatically from charges that repeat on a schedule at about the same amount. Tap a name to see its transactions. Tap ✕ on anything that isn't a bill.${r.hidden.length ? ` <button class="link" data-a="showHiddenBills">${ui.billsHidden ? 'Hide' : 'Show'} ${r.hidden.length} hidden</button>` : ''}</p>
  ${ui.billsHidden && r.hidden.length ? `<div class="panel">${r.hidden.map(x => row(x, { dim: 1, hidden: 1 })).join('')}</div>` : ''}`;
}
const nice = (lo, hi) => { const span = Math.max(1, hi - lo), raw = span / 4, p = Math.pow(10, Math.floor(Math.log10(raw))), st = [1, 2, 2.5, 5, 10].map(k => k * p).find(k => k >= raw); const a = Math.floor(lo / st) * st, b = Math.ceil(hi / st) * st; const t = []; for (let v = a; v <= b + st / 2; v += st) t.push(v); return t };
const short = c => { const v = Math.abs(c / 100); return (c < 0 ? '-' : '') + '$' + (v >= 1000 ? (v / 1000).toFixed(v >= 10000 ? 0 : 1).replace(/\.0$/, '') + 'k' : Math.round(v)) };
function barChart(months, vals, opts = {}) {
  const W = 640, H = 240, pl = 56, pb = 26, pt = 10, n = months.length, F2 = opts.fmt || fmt, T2 = opts.tick || short;
  const ticks = nice(Math.min(0, ...vals), Math.max(1, ...vals)), max = ticks[ticks.length - 1], min = ticks[0];
  const y = v => pt + (H - pt - pb) * (max - v) / (max - min || 1), bw = Math.min(46, (W - pl) / n * .62);
  let g = '';
  for (const v of ticks) g += `<line class="grid" x1="${pl}" x2="${W}" y1="${y(v)}" y2="${y(v)}"/><text x="${pl - 6}" y="${y(v) + 4}" text-anchor="end">${T2(v)}</text>`;
  months.forEach((m, i) => { const x = pl + (W - pl) / n * (i + .5); const v = vals[i]; const top = Math.min(y(v), y(0)), h = Math.abs(y(v) - y(0)); g += `<rect x="${x - bw / 2}" y="${top}" width="${bw}" height="${Math.max(h, v ? 2 : 0)}" rx="4" fill="var(${opts.color || '--s1'})" data-tip="${monthName(m, 1)}\n${F2(v)}"/>`; if (n <= 14 || i % Math.ceil(n / 12) === 0) g += `<text x="${x}" y="${H - 8}" text-anchor="middle">${monthName(m, 1).replace(' 20', " '")}</text>` });
  if (opts.avg != null) g += `<line x1="${pl}" x2="${W}" y1="${y(opts.avg)}" y2="${y(opts.avg)}" stroke="var(--ink)" stroke-dasharray="4 4" stroke-width="1.5"/><text x="${W}" y="${y(opts.avg) - 5}" text-anchor="end" style="fill:var(--ink)">avg ${T2(opts.avg)}</text>`;
  g += `<line class="base" x1="${pl}" x2="${W}" y1="${y(0)}" y2="${y(0)}"/>`;
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img">${g}</svg>`;
}
// every spending line in [from,to]: { m, day, catId, payee, v (cents spent), id }
function spendLines(from, to) {
  const acc = new Map(S.accounts.map(a => [a.id, a])), out = [];
  for (const t of S.txns) {
    const a = acc.get(t.accountId); if (!onBudget(a)) continue; const m = ymOf(t.date); if (m < from || m > to) continue;
    if (t.transferAcct && onBudget(acc.get(t.transferAcct))) continue;
    for (const l of lines(t)) if (l.catId && l.catId !== 'rta' && !isCC(l.catId)) out.push({ m, day: +t.date.slice(8, 10), catId: l.catId, payee: t.payee || '(no payee)', v: -l.amount, id: t.id });
  }
  return out;
}
const spark = (vals, col = '--s1') => { const W = 90, H = 26, mx = Math.max(1, ...vals), n = vals.length - 1 || 1; return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><polyline points="${vals.map((v, i) => `${(W - 4) * i / n + 2},${H - 3 - (H - 6) * Math.max(0, v) / mx}`).join(' ')}" fill="none" stroke="var(${col})" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/></svg>` };
const pctTag = (now, base) => { if (!base) return now > 0 ? '<span class="tchg up">new</span>' : ''; const p = Math.round((now - base) / base * 100); return Math.abs(p) < 5 ? '<span class="tchg">steady</span>' : `<span class="tchg ${p > 0 ? 'up' : 'down'}">${p > 0 ? '▲' : '▼'} ${Math.abs(p)}%</span>` };
function rTrends(months) {
  const from = months[0], to = months[months.length - 1], cur = curM(), n = months.length;
  const gOf = {}; for (const g of S.groups) for (const c of g.cats) gOf[c.id] = g;
  const selG = S.groups.find(g => g.id === ui.rCat), selC = !selG && ui.rCat !== 'all' ? ui.rCat : null;
  let L = spendLines(from, to);
  if (selG) L = L.filter(r => gOf[r.catId] === selG); else if (selC) L = L.filter(r => r.catId === selC);
  const level = selC ? 'payee' : selG ? 'cat' : 'group';
  const keyOf = r => level === 'payee' ? r.payee : level === 'cat' ? r.catId : (gOf[r.catId]?.id || '_unc');
  const nameOf = k => level === 'payee' ? k : level === 'cat' ? catName(k) : (S.groups.find(g => g.id === k)?.name || 'Uncategorized');
  const mi = Object.fromEntries(months.map((m, i) => [m, i])), series = {}, count = {};
  for (const r of L) { const k = keyOf(r); (series[k] ||= Array(n).fill(0))[mi[r.m]] += r.v; count[k] = (count[k] || 0) + 1 }
  const vals = months.map((m, i) => Object.values(series).reduce((a, s) => a + s[i], 0)), tot = vals.reduce((a, v) => a + v, 0);
  // full months only for averages (this month isn't over yet)
  const first = S.txns.reduce((m, t) => t.date && t.date < m ? t.date : m, '9999').slice(0, 7);
  const fullIdx = months.map((m, i) => i).filter(i => months[i] < cur && months[i] > first), avgOf = arr => fullIdx.length ? Math.round(fullIdx.reduce((a, i) => a + arr[i], 0) / fullIdx.length) : 0;
  const avg = avgOf(vals), title = selC ? catName(selC) : selG ? selG.name : 'All spending';
  const up = selC ? `<button class="link" data-a="rCatSet" data-id="${gOf[selC]?.id || 'all'}">‹ ${esc(gOf[selC]?.name || 'All spending')}</button>` : selG ? `<button class="link" data-a="rCatSet" data-id="all">‹ All spending</button>` : '';
  // pace: this month so far vs what you'd usually have spent by this day
  let pace = '';
  if (months.includes(cur) && fullIdx.length) {
    const d = +today().slice(8, 10), soFar = vals[mi[cur]], by = Math.round(fullIdx.reduce((a, i) => a + L.filter(r => r.m === months[i] && r.day <= d).reduce((x, r) => x + r.v, 0), 0) / fullIdx.length);
    const diff = soFar - by;
    pace = `<div class="tpace ${diff > 0 ? 'neg' : 'pos'}"><b>${monthName(cur)} so far: ${fmt(soFar)}</b><span>${Math.abs(diff) < 1000 ? 'Right on your usual pace' : diff > 0 ? `${fmt(diff)} more than usual by day ${d}` : `${fmt(-diff)} less than usual by day ${d}`} (usually ${fmt(by)})</span></div>`;
  }
  let h = `<div class="panel"><div class="btns" style="justify-content:space-between;align-items:flex-start;margin:0">${up ? `<div>${up}</div>` : '<div></div>'}<select data-c="rCat" class="rrange">${'<option value="all">All spending</option>' + S.groups.map(g => `<optgroup label="${esc(g.name)}"><option value="${g.id}" ${ui.rCat === g.id ? 'selected' : ''}>All ${esc(g.name)}</option>${g.cats.map(c => `<option value="${c.id}" ${ui.rCat === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</optgroup>`).join('')}</select></div>
    <span class="muted">${esc(title)}</span><div class="hero num">${fmt(tot)}</div><span class="muted">${fullIdx.length ? `Average ${fmt(avg)} / month` : 'Pick a longer range to see averages'} · ${n} month${n > 1 ? 's' : ''}</span>${pace}${barChart(months, vals, fullIdx.length ? { avg } : {})}</div>`;
  if (!L.length) return h + '<div class="panel empty">No spending here in this period.</div>';
  const keys = Object.keys(series).sort((a, b) => series[b].reduce((x, y) => x + y, 0) - series[a].reduce((x, y) => x + y, 0));
  // what changed: the last full month against the full months before it
  const li = fullIdx[fullIdx.length - 1], base = fullIdx.slice(0, -1);
  if (li != null && base.length && keys.length > 1) {
    const ch = keys.map(k => { const b = Math.round(base.reduce((a, i) => a + series[k][i], 0) / base.length); return { k, now: series[k][li], b, d: series[k][li] - b } }).filter(x => Math.abs(x.d) >= 1000).sort((a, b) => Math.abs(b.d) - Math.abs(a.d)).slice(0, 5);
    if (ch.length) h += `<div class="panel"><h3 style="margin:0">What changed in ${monthName(months[li])}</h3><span class="muted">Compared with your average for the ${base.length} month${base.length > 1 ? 's' : ''} before.</span><div class="tlist">${ch.map(x => `<div class="trow ${level !== 'payee' ? 'tap' : ''}" ${level !== 'payee' ? `data-a="rCatSet" data-id="${esc(x.k)}"` : ''}><span class="tn">${esc(nameOf(x.k))}</span><span class="tv"><b class="num ${x.d > 0 ? 'neg' : 'pos'}">${x.d > 0 ? '+' : '−'}${fmt(Math.abs(x.d))}</b><small class="muted">${fmt(x.now)} vs ${fmt(x.b)} avg</small></span></div>`).join('')}</div></div>`;
  }
  // every group / category / payee with its own little trend line
  const lbl = level === 'payee' ? 'Where it went' : level === 'cat' ? 'Categories' : 'Category groups';
  h += `<div class="panel"><h3 style="margin:0">${lbl}</h3><span class="muted">${level === 'payee' ? 'Top payees in this period.' : 'Tap one to dig in.'} The line shows each month; the tag compares ${months[li] ? monthName(months[li]) : 'the last month'} with your average.</span><div class="tlist">${keys.slice(0, level === 'payee' ? 12 : 40).map((k, ci) => { const sr = series[k], t = sr.reduce((a, v) => a + v, 0), a = avgOf(sr), b = base.length ? Math.round(base.reduce((x, i) => x + sr[i], 0) / base.length) : 0;
    return `<div class="trow ${level !== 'payee' ? 'tap' : ''}" ${level !== 'payee' ? `data-a="rCatSet" data-id="${esc(k)}"` : ''}><span class="tn">${esc(nameOf(k))}<small class="muted">${level === 'payee' ? `${count[k]} transaction${count[k] > 1 ? 's' : ''} · ` : ''}${fmt(a || Math.round(t / n))}/mo avg</small></span>${spark(sr, SER[ci % SER.length])}<span class="tv"><b class="num">${fmt(t)}</b>${li != null ? pctTag(sr[li], b || a) : ''}</span></div>` }).join('')}</div></div>`;
  if (level === 'payee') {
    const big = L.slice().sort((a, b) => b.v - a.v).slice(0, 6);
    h += `<div class="panel"><h3 style="margin:0">Largest purchases</h3><div class="tlist">${big.map(r => { const t = S.txns.find(x => x.id === r.id); return `<div class="trow tap" data-a="txPop" data-id="${r.id}"><span class="tn">${esc(r.payee)}<small class="muted">${fmtDate(t?.date || '')}</small></span><span class="tv"><b class="num">${fmt(r.v)}</b></span></div>` }).join('')}</div></div>`;
  }
  return h;
}
function rNetWorth(months) {
  const ser = E.netWorthSeries(S, months); const W = 640, H = 260, pl = 70, pb = 26, pt = 10, n = months.length;
  const ticks = nice(Math.min(0, ...ser.map(s => s.debts), ...ser.map(s => s.net)), Math.max(1, ...ser.map(s => s.assets), ...ser.map(s => s.net))), max = ticks[ticks.length - 1], min = ticks[0];
  const y = v => pt + (H - pt - pb) * (max - v) / (max - min || 1), bw = Math.min(40, (W - pl) / n * .55); let g = '';
  for (const v of ticks) g += `<line class="grid" x1="${pl}" x2="${W}" y1="${y(v)}" y2="${y(v)}"/><text x="${pl - 6}" y="${y(v) + 4}" text-anchor="end">${short(v)}</text>`;
  let pts = '';
  ser.forEach((s, i) => { const x = pl + (W - pl) / n * (i + .5); const tip = `data-tip="${monthName(s.m, 1)}\nAssets ${fmt(s.assets)}\nDebts ${fmt(s.debts)}\nNet worth ${fmt(s.net)}"`; g += `<rect x="${x - bw / 2}" y="${y(s.assets)}" width="${bw}" height="${Math.max(0, y(0) - y(s.assets))}" rx="4" fill="var(--s1)" ${tip}/><rect x="${x - bw / 2}" y="${y(0) + 1}" width="${bw}" height="${Math.max(0, y(s.debts) - y(0))}" rx="4" fill="var(--s8)" ${tip}/>`; pts += `${x},${y(s.net)} `; if (n <= 14 || i % Math.ceil(n / 12) === 0) g += `<text x="${x}" y="${H - 8}" text-anchor="middle">${monthName(s.m, 1).replace(' 20', " '")}</text>` });
  g += `<line class="base" x1="${pl}" x2="${W}" y1="${y(0)}" y2="${y(0)}"/><polyline points="${pts}" fill="none" stroke="var(--ink)" stroke-width="2"/>` + ser.map((s, i) => `<circle cx="${pl + (W - pl) / n * (i + .5)}" cy="${y(s.net)}" r="4" fill="var(--ink)" stroke="var(--panel)" stroke-width="2"/>`).join('');
  const last = ser[ser.length - 1], firstS = ser[0];
  return `<div class="panel"><div class="btns" style="justify-content:space-between;align-items:flex-end"><div><span class="muted">Net worth</span><div class="hero num">${fmt(last.net)}</div><span class="muted">${last.net - firstS.net >= 0 ? 'Up' : 'Down'} ${fmt(Math.abs(last.net - firstS.net))} since ${monthName(firstS.m, 1)}</span></div><div class="legend"><span><i style="background:var(--s1)"></i>Assets</span><span><i style="background:var(--s8)"></i>Debts</span><span><i style="background:var(--ink);height:3px"></i>Net worth</span></div></div><svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Net worth by month">${g}</svg>
  <div class="ivx nwt"><table><tr><th>Month</th><th>Assets</th><th>Debts</th><th>Net worth</th></tr>${ser.slice().reverse().map(s => phoneNW() ? `<tr><td>${monthName(s.m, 1).replace(' 20', " '")}</td><td>${fmt0(s.assets)}</td><td>${fmt0(s.debts)}</td><td><b>${fmt0(s.net)}</b></td></tr>` : `<tr><td>${monthName(s.m)}</td><td>${fmt(s.assets)}</td><td>${fmt(s.debts)}</td><td>${fmt(s.net)}</td></tr>`).join('')}</table></div></div>`;
}
// Net worth table on phones: short months and whole dollars so all four columns fit
const phoneNW = () => matchMedia('(max-width:760px)').matches;
const fmt0 = c => fmt(Math.round((c || 0) / 100) * 100).replace(/\.00$/, '');
document.head.insertAdjacentHTML('beforeend', `<style>@media(max-width:760px){.ivx.nwt table{table-layout:auto}.ivx.nwt th:first-child,.ivx.nwt td:first-child{width:auto}.ivx.nwt th,.ivx.nwt td{padding:6px 4px;font-size:13px;white-space:nowrap}}</style>`);
function rIvx(months) {
  const inc = {}, exp = {}; const accs = new Map(S.accounts.map(a => [a.id, a]));
  for (const t of S.txns) { const a = accs.get(t.accountId); if (!a || !onBudget(a)) continue; const m = ymOf(t.date); if (!months.includes(m)) continue; if (t.transferAcct && onBudget(accs.get(t.transferAcct))) continue; for (const l of lines(t)) { if (l.catId === 'rta') { if (t.payee === 'Starting balance') continue; ((inc[t.payee || 'Unknown'] ||= {})[m] = ((inc[t.payee || 'Unknown'] || {})[m] || 0) + l.amount) } else if (l.catId && !isCC(l.catId)) ((exp[l.catId] ||= {})[m] = ((exp[l.catId] || {})[m] || 0) + l.amount) } }
  // phones: one column of numbers at a time (pick Total, Average or a month) so amounts fit on screen
  const phone = matchMedia('(max-width:760px)').matches, col = phone && (ui.ivxCol === 'avg' || months.includes(ui.ivxCol)) ? ui.ivxCol : 'tot';
  const nm = (name, cls) => `<td title="${esc(name)}"><span class="ivn">${esc(name)}</span></td>`;
  const row = (name, o, cls) => { const vals = months.map(m => o[m] || 0), tot = vals.reduce((s, v) => s + v, 0), avg = Math.round(tot / months.length); if (phone) { const v = col === 'tot' ? tot : col === 'avg' ? avg : (o[col] || 0); return `<tr class="${cls || ''}">${nm(name)}<td>${col === 'tot' ? `<b>${fmt(v)}</b>` : v ? fmt(v) : '—'}</td></tr>` } return `<tr class="${cls || ''}">${nm(name)}${vals.map(v => `<td>${v ? fmt(v) : '—'}</td>`).join('')}<td>${fmt(avg)}</td><td><b>${fmt(tot)}</b></td></tr>` };
  const sum = objs => { const r = {}; for (const o of objs) for (const m in o) r[m] = (r[m] || 0) + o[m]; return r };
  const colName = col === 'tot' ? 'Total' : col === 'avg' ? 'Avg / month' : monthName(col, 1);
  const picker = phone ? `<label class="ivpick">Show<select data-c="ivxCol"><option value="tot" ${col === 'tot' ? 'selected' : ''}>Total for the period</option><option value="avg" ${col === 'avg' ? 'selected' : ''}>Average per month</option>${months.slice().reverse().map(m => `<option value="${m}" ${col === m ? 'selected' : ''}>${monthName(m)}</option>`).join('')}</select></label>` : '';
  const incT = sum(Object.values(inc)); let h = `${picker}<div class="panel ivx"><table><tr><th></th>${phone ? `<th>${colName}</th>` : months.map(m => `<th>${monthName(m, 1)}</th>`).join('') + '<th>Average</th><th>Total</th>'}</tr>`;
  h += row('Income', incT, 'h') + Object.entries(inc).sort((a, b) => a[0].localeCompare(b[0])).map(([p, o]) => row(p, o)).join('');
  const expAll = [];
  for (const g of S.groups) { const cs = g.cats.filter(c => exp[c.id]); if (!cs.length) continue; const gt = sum(cs.map(c => exp[c.id])); expAll.push(gt); h += row(g.name, gt, 'h') + cs.map(c => row(c.name, exp[c.id])).join('') }
  const expT = sum(expAll); const net = {}; for (const m of months) net[m] = (incT[m] || 0) + (expT[m] || 0);
  return h + row('Total expenses', expT, 't') + row('Net income', net, 't') + '</table></div>';
}
// ---------- loan payoff planner ----------
// month by month: interest on the balance, then the payment. Returns { months, interest, series (balance after each month), never }
function amortize(bal, apr, pay) {
  const r = (apr || 0) / 1200, series = [bal]; let interest = 0, m = 0;
  if (bal > 0 && pay <= bal * r) return { months: Infinity, interest: Infinity, series, never: true };
  while (bal > 0.5 && m < 600) { const i = bal * r; interest += i; bal = bal + i - pay; m++; series.push(Math.max(0, bal)) }
  return { months: m, interest: Math.round(interest), series };
}
const addMonthsLabel = n => monthName(addM(curM(), n));
const yrsMo = n => { const y = Math.floor(n / 12), mo = n % 12; return [y ? `${y} yr${y > 1 ? 's' : ''}` : '', mo ? `${mo} mo` : ''].filter(Boolean).join(' ') || '0 mo' };
function loanSuggestions() {
  const have = new Set((S.settings.loans || []).map(l => l.from).filter(Boolean));
  let r; try { r = findRecurring(S, today(), []) } catch (e) { return [] }
  return r.items.filter(x => /loan|car payment|mortgage|auto|finance|education|navient|nelnet|mohela|sallie|aidvantage/i.test(x.payee + ' ' + x.catName) && !/rent/i.test(x.catName) && !have.has(x.key)).slice(0, 4);
}
function rLoans() {
  const loans = S.settings.loans || [];
  const sug = loanSuggestions();
  let h = `<div class="panel"><span class="muted">Loan payoff planner</span><p class="muted" style="margin:6px 0 0">Enter what you owe, the interest rate (APR) and your monthly payment. Then try an extra amount each month to see how much sooner you'd be done and how much interest you'd save.</p>
    ${sug.length ? `<div class="btns" style="justify-content:flex-start;flex-wrap:wrap">${sug.map(x => `<button data-a="loanAdd" data-id="${esc(x.key)}" data-name="${esc(x.payee)}" data-pay="${x.amount}">+ ${esc(x.payee)} (${fmt(x.amount)}/mo)</button>`).join('')}</div>` : ''}
    <div class="btns" style="justify-content:flex-start"><button class="${sug.length ? '' : 'pri'}" data-a="loanAdd">+ Add a loan</button></div></div>`;
  if (!loans.length) return h;
  let totNow = 0, totNew = 0, worst = 0, worstNew = 0, bal = 0, never = 0;
  for (const l of loans) {
    const base = amortize(l.balance || 0, l.apr || 0, l.payment || 0), fast = amortize(l.balance || 0, l.apr || 0, (l.payment || 0) + (l.extra || 0));
    bal += l.balance || 0;
    if (!base.never) { totNow += base.interest; worst = Math.max(worst, base.months) } else if (l.balance > 0 && l.payment > 0) never++;
    if (!fast.never) { totNew += fast.interest; worstNew = Math.max(worstNew, fast.months) }
    const ok = l.balance > 0 && l.payment > 0;
    const res = !ok ? '<p class="muted" style="margin:8px 0 0">Fill in the balance and monthly payment to see your payoff date.</p>'
      : base.never ? `<p class="neg" style="margin:8px 0 0">This payment doesn't cover the monthly interest (${fmt(Math.round((l.balance || 0) * (l.apr || 0) / 1200))}), so the loan never gets paid off.</p>`
      : `<div class="loanres"><div><span class="muted">Paid off</span><b>${addMonthsLabel(base.months)}</b><span class="muted">${yrsMo(base.months)} · ${fmt(base.interest)} interest</span></div>${l.extra > 0 && !fast.never ? `<div class="gain"><span class="muted">With +${fmt(l.extra)}/mo</span><b>${addMonthsLabel(fast.months)}</b><span>${yrsMo(base.months - fast.months)} sooner · saves ${fmt(base.interest - fast.interest)}</span></div>` : ''}</div>${loanChart(base.series, l.extra > 0 && !fast.never ? fast.series : null)}`;
    h += `<div class="panel loan" style="margin-top:14px"><div class="btns" style="justify-content:space-between;margin:0 0 8px"><input class="lname" data-loan="${l.id}" data-k="name" value="${esc(l.name)}" aria-label="Loan name"><button class="ghost danger" data-a="loanDel" data-id="${l.id}">Remove</button></div>
      <div class="lgrid"><label>Balance owed<input data-loan="${l.id}" data-k="balance" inputmode="decimal" value="${l.balance ? dec(l.balance) : ''}" placeholder="0.00"></label><label>Interest rate (APR %)<input data-loan="${l.id}" data-k="apr" inputmode="decimal" value="${l.apr ?? ''}" placeholder="e.g. 6.5"></label><label>Monthly payment<input data-loan="${l.id}" data-k="payment" inputmode="decimal" value="${l.payment ? dec(l.payment) : ''}" placeholder="0.00"></label><label>Extra each month<input data-loan="${l.id}" data-k="extra" inputmode="decimal" value="${l.extra ? dec(l.extra) : ''}" placeholder="0.00"></label></div>${res}</div>`;
  }
  if (loans.length > 1) h += `<div class="panel" style="margin-top:14px"><span class="muted">All loans</span><div class="hero num">${fmt(bal)}</div><span class="muted">owed${never ? ` · ${never} loan${never > 1 ? 's' : ''} won't be paid off at the current payment` : ` · debt-free ${worst ? addMonthsLabel(worst) : '—'} · ${fmt(totNow)} total interest${totNew < totNow ? ` · with extra payments: ${addMonthsLabel(worstNew)}, saves ${fmt(totNow - totNew)}` : ''}`}</span></div>`;
  return h;
}
function loanChart(a, b) {
  const W = 640, H = 170, pl = 56, pb = 22, pt = 8, n = a.length - 1 || 1, max = Math.max(1, a[0]);
  const x = i => pl + (W - pl) * i / n, y = v => pt + (H - pt - pb) * (1 - v / max);
  const line = (s, col, dash) => `<polyline points="${s.map((v, i) => `${x(i)},${y(v)}`).join(' ')}" fill="none" stroke="var(${col})" stroke-width="2.5" ${dash ? 'stroke-dasharray="6 5"' : ''}/>`;
  let g = ''; for (const v of [0, max / 2, max]) g += `<line class="grid" x1="${pl}" x2="${W}" y1="${y(v)}" y2="${y(v)}"/><text x="${pl - 6}" y="${y(v) + 4}" text-anchor="end">${short(v)}</text>`;
  const ticks = [0, Math.round(n / 2), n]; for (const i of ticks) g += `<text x="${x(i)}" y="${H - 6}" text-anchor="${i === 0 ? 'start' : i === n ? 'end' : 'middle'}">${monthName(addM(curM(), i), 1).replace(' 20', " '")}</text>`;
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Balance over time" style="margin-top:10px">${g}${line(a, '--s8')}${b ? line(b, '--s1', true) : ''}</svg><div class="legend"><span><i style="background:var(--s8)"></i>Current plan</span>${b ? '<span><i style="background:var(--s1)"></i>With extra payment</span>' : ''}</div>`;
}
document.head.insertAdjacentHTML('beforeend', `<style>.loan .lname{font-weight:600;font-size:16px;border:0;background:none;padding:2px 0;max-width:70%}.lgrid{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}.loanres{display:flex;gap:28px;flex-wrap:wrap;margin-top:12px}.loanres div{display:flex;flex-direction:column}.loanres b{font-size:20px;margin:2px 0}.loanres .gain b{color:var(--s1)}.loanres .gain span:last-child{color:#2f7a4f;font-weight:600;font-size:13px}@media(max-width:760px){.lgrid{grid-template-columns:1fr 1fr}.loanres{gap:16px}}</style>`);
function rAom(months) {
  const vals = months.map(m => E.ageOfMoney(S, `${m}-31`) || 0); const now = E.ageOfMoney(S, today());
  return `<div class="panel"><span class="muted">Age of Money</span><div class="hero">${now == null ? '—' : now + ' days'}</div><p class="muted">How long money sits in your budget before you spend it, averaged over your last 10 spends. Aim for 30+ days: you\'d be spending last month\'s income.</p>${barChart(months, vals, { color: '--s3', fmt: v => v + ' days', tick: v => v + 'd' })}</div>`;
}

// ---------- settings ----------
const secD = (k, title, body) => `<details class="panel sec-d" data-sec="${k}" ${ui.open.has(k) ? 'open' : ''}><summary><h3>${title}</h3></summary>${body}</details>`;
// settings rows: a tappable row with an icon, title and a one-line summary that opens to show its settings
const SIC = { pie: '<path d="M21 12A9 9 0 1 1 12 3v9z"/><path d="M15 3.5A9 9 0 0 1 20.5 9H15z"/>', donut: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/><path d="M12 3v5m9 4h-5"/>', trend: '<path d="M3 17l6-6 4 4 8-8M15 7h6v6"/>', wallet: '<rect x="3" y="6" width="18" height="14" rx="2"/><path d="M3 10h18M16 15h2M6 6l9-3 2 3"/>', scale: '<path d="M12 3v18M5 21h14M6 7h12M6 7l-3 7a3 3 0 0 0 6 0zm12 0-3 7a3 3 0 0 0 6 0z"/>', clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', repeat: '<path d="M17 2l3 3-3 3M4 11V9a4 4 0 0 1 4-4h12M7 22l-3-3 3-3M20 13v2a4 4 0 0 1-4 4H4"/>', target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>', bank: '<path d="M3 10h18M5 10v8m4-8v8m6-8v8m4-8v8M3 20h18M12 3l9 5H3z"/>', bell: '<path d="M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8m4 12a2 2 0 0 0 4 0"/>', wand: '<path d="m15 4 1 2 2 1-2 1-1 2-1-2-2-1 2-1zM4 20 14 10"/>', list: '<path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/>', edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/>', sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>', flag: '<path d="M5 21V4h11l-2 4 2 4H5"/>', user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>', db: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>', key: '<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>' };
const srow = (k, icon, title, sub, body) => `<details class="srow sec-${k}" data-sec="${k}" ${ui.open.has(k) ? 'open' : ''}><summary><span class="sic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${SIC[icon] || ''}</svg></span><span class="stx"><b>${title}</b><small>${sub}</small></span><span class="chev">›</span></summary><div class="sin">${body}</div></details>`;
const sgrp = (name, rows) => `<div class="sgrp"><h4>${name}</h4><div class="scard">${rows.join('')}</div></div>`;
function vSettings() {
  const theme = lsGet('eb-theme', 'auto'); const counts = {}; for (const t of S.txns) if (t.payee && !t.transferAcct) counts[t.payee] = (counts[t.payee] || 0) + 1;
  const payees = Object.entries(counts).sort((a, b) => a[0].localeCompare(b[0]));
  return `<div class="sbody">
  <div class="sprof"><span class="av">${esc((user?.displayName || user?.email || '?')[0].toUpperCase())}</span><span class="stx"><b>${esc(user?.displayName || 'Signed in')}</b><small>${esc(user?.email || '')}</small></span></div>
  ${sgrp('Banks & alerts', [srow('plaid', 'bank', 'Bank connections', S.plaid?.items?.length ? `${S.plaid.items.map(i => i.org || 'Bank').join(', ')}` : 'Not connected', plaidPanel()), srow('push', 'bell', 'Phone notifications', pushIsOn() ? 'On for this device' : 'Off', pushPanel())])}
  ${sgrp('Automation', [srow('auto', 'wand', 'Automatic review', S.settings.autoApprove !== false ? 'Approve confident matches' : 'Review everything', `<span class="muted">When you import, each transaction is categorized by your rules, then by what you chose before for that payee, then by store name. Confident ones are approved for you. The rest wait in <b>Needs review</b> with the reason: new payee, unusual amount, a bill that changed, a possible duplicate, or no category.</span><label class="inline"><input type="checkbox" data-c="autoApprove" ${S.settings.autoApprove !== false ? 'checked' : ''}> Approve confident matches automatically</label>`), srow('catRules', 'list', 'Category rules', `${S.catRules.length} rules`, `<span class="muted">Checked top to bottom; the first match wins. A rule can send a payment to another account as a transfer (e.g. your card payment).</span><div class="btns" style="justify-content:flex-start"><button data-a="importRules">Import rules file…</button><input type="file" id="rulesInput" accept=".json,application/json" hidden>${S.catRules.length ? '<button class="ghost danger" data-a="clearRules">Remove all rules</button>' : ''}</div><div class="list" style="max-height:340px;overflow:auto">${S.catRules.map((r, i) => { const ac = ruleAccount(S, r); return `<div class="li"><span>${esc(ruleText(r))} → <b>${ac ? 'Transfer to ' + esc(acct(ac).name) : r.catId ? esc(catName(r.catId)) : '<span class="neg">add a ' + esc(r.transferName) + ' account</span>'}</b>${r.transferName && !ac && r.catId ? ` <span class="muted">(transfer once you add a "${esc(r.transferName)}" account)</span>` : ''}</span><button class="ghost danger" data-a="delCatRule" data-id="${i}">Remove</button></div>` }).join('') || '<span class="muted">No rules yet.</span>'}</div><div class="row2"><input id="crMatch" placeholder="Payee contains, e.g. Wawa"><select id="crCat"><option value="">Category…</option><optgroup label="Inflow"><option value="rta">Ready to Assign</option></optgroup>${catOptions('', true)}<optgroup label="Transfer to">${S.accounts.filter(a => !a.closed).map(a => `<option value="acct:${a.id}">${esc(a.name)}</option>`).join('')}</optgroup></select></div><div class="row2"><input id="crMin" inputmode="decimal" placeholder="Only if $ amount is at least (optional)"><input id="crMax" inputmode="decimal" placeholder="…and under (optional)"></div><div class="btns"><button data-a="addCatRule">Add rule</button></div>`), srow('renames', 'edit', 'Rename rules', `${S.payeeRules.length} rules · clean up bank payee names`, `<span class="muted">When an imported payee contains the text on the left, rename it.</span><div class="list">${S.payeeRules.map((r, i) => `<div class="li"><span>"${esc(r.match)}" → <b>${esc(r.to)}</b></span><button class="ghost danger" data-a="delRule" data-id="${i}">Remove</button></div>`).join('')}</div><div class="row2"><input id="ruleMatch" placeholder="Contains, e.g. AMZN MKTP"><input id="ruleTo" placeholder="Rename to, e.g. Amazon"></div><div class="btns"><button data-a="addRule">Add rule</button></div>`)])}
  ${sgrp('Personalize', [srow('look', 'sun', 'Appearance', ({ auto: 'Match my device', light: 'Light', dark: 'Dark' })[theme] || 'Match my device', `<label>Theme<select data-c="theme" style="max-width:240px">${[['auto', 'Match my device'], ['light', 'Light'], ['dark', 'Dark']].map(([k, l]) => `<option value="${k}" ${theme === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label><label class="inline"><input type="checkbox" data-c="bars" ${S.settings.bars !== false ? 'checked' : ''}> Show target progress bars</label>`), srow('flags', 'flag', 'Flags', 'Name your flag colors', `<span class="muted">Name your flags to tag transactions (e.g. "Reimbursable").</span><div class="row2">${FLAGS.map(f => `<label><span><i class="flag ${f}"></i> ${f}</span><input data-flagname="${f}" value="${esc(S.flagNames[f] || '')}" placeholder="${f[0].toUpperCase() + f.slice(1)}"></label>`).join('')}</div>`), srow('payees', 'user', 'Payees', `${payees.length} payees · rename or merge`, `<span class="muted">Rename a payee everywhere. Renaming to an existing payee merges them.</span><div class="list">${payees.length ? payees.map(([p, n]) => `<div class="li"><span>${esc(p)} <span class="muted">· ${n}</span></span><button class="ghost" data-a="renamePayee" data-id="${esc(p)}">Rename</button></div>`).join('') : '<span class="muted">No payees yet.</span>'}</div>`)])}
  ${sgrp('Advanced', [srow('data', 'db', 'Backup & data', 'Download, restore, start over', `<span class="muted">Your budget syncs live to your private database. Keep a backup copy too.</span><div class="btns" style="justify-content:flex-start"><button class="pri" data-a="exportJson">Download backup (.json)</button><button data-a="exportCsv">Export transactions (.csv)</button><button data-a="importJson">Restore from backup…</button><input type="file" id="jsonInput" accept=".json,application/json" hidden></div>
  <div class="btns" style="justify-content:flex-start"><button class="danger" data-a="fresh">Fresh start (keep categories)</button><button data-a="loadSample">Load sample data</button></div>`), srow('keys', 'key', 'Keyboard shortcuts', 'For the computer', `<div class="list"><div class="li"><span>Undo / Redo</span><b>Ctrl+Z / Ctrl+Shift+Z</b></div><div class="li"><span>New transaction (in an account)</span><b>N</b></div><div class="li"><span>Search transactions</span><b>/</b></div><div class="li"><span>Previous / next month (Plan)</span><b>[ / ]</b></div><div class="li"><span>Next category after typing an amount</span><b>Enter</b></div><div class="li"><span>Close dialog or editor</span><b>Esc</b></div></div>`)])}
  <button class="ssout" data-a="signout">Sign out</button></div>`;
}


// ---------- SimpleFIN bank connection (optional; bank files keep working) ----------
// Stored in your private budget as S.sfin = { access, accts:[{id,conn,name,org,balance,date}], links:{key: accountId}, last:{key:'YYYY-MM-DD'}, at }
// The access URL is a password: it is left out of downloaded backups.
const sfLinks = () => S.sfin?.links || {};
function sfinPanel() {
  const sf = S.sfin || {};
  if (!sf.access) return `<span class="muted">Optional. Instead of downloading a file from your bank, the app can pull new transactions for you through SimpleFIN Bridge (a small paid service that connects to your bank, read-only).</span>
    <ol class="muted" style="margin:8px 0;padding-left:20px"><li>Sign up at <a href="https://beta-bridge.simplefin.org" target="_blank" rel="noopener">SimpleFIN Bridge</a> and connect your bank there.</li><li>In SimpleFIN Bridge, create a <b>setup token</b> for this app and copy it.</li><li>Paste it below and click Connect.</li></ol>
    <div class="row2"><input id="sfToken" placeholder="Paste your SimpleFIN setup token" autocomplete="off" spellcheck="false"></div><div class="btns" style="justify-content:flex-start"><button class="pri" data-a="sfConnect">Connect</button></div>`;
  const open = S.accounts.filter(a => !a.closed), links = sfLinks();
  const rows = (sf.accts || []).map(a => { const k = SF.keyOf(a), cur = links[k] || ''; return `<div class="li" style="flex-wrap:wrap;gap:8px"><span><b>${esc(a.org ? a.org + ' · ' : '')}${esc(a.name)}</b> <span class="muted">· bank balance ${fmt(a.balance)} on ${fmtDate(a.date)}${sf.last?.[k] ? ` · synced through ${fmtDate(sf.last[k])}` : ''}</span></span><select data-sflink="${esc(k)}" style="max-width:240px"><option value="">Don't import</option>${open.map(x => `<option value="${x.id}" ${x.id === cur ? 'selected' : ''}>Into: ${esc(x.name)}</option>`).join('')}<option value="_new">+ Create a new account for it</option></select></div>` }).join('');
  return `<span class="muted">Connected${sf.at ? ` · last checked ${new Date(sf.at).toLocaleString()}` : ''}. Pick which of your accounts each bank account fills. Only transactions after an account's starting balance come in, and anything you already imported from a file is recognized, so nothing is counted twice. Pending charges come in right away as uncleared and turn into the posted version when the bank posts them.</span>
    <div class="list">${rows || '<span class="muted">No bank accounts found yet. Click Refresh list.</span>'}</div>
    <div class="btns" style="justify-content:flex-start"><button class="pri" data-a="sfSync" ${Object.values(links).some(Boolean) ? '' : 'disabled'}>Sync now</button><button data-a="sfRefresh">Refresh list</button><button class="ghost danger" data-a="sfDisconnect">Disconnect</button></div>
    <span class="muted" style="font-size:12px">SimpleFIN asks apps to check at most about 24 times a day.</span>`;
}
const sfSave = (fn, msg) => commit(() => { S.sfin ||= {}; fn(S.sfin) }, msg);
async function sfConnect() {
  const tok = $('#sfToken')?.value.trim(); if (!tok) return toast('Paste your setup token first');
  setSync('Connecting to SimpleFIN…');
  try {
    const access = await SF.claim(tok);
    let accts = []; try { accts = SF.summary(await SF.fetchAccounts(access, { balancesOnly: true })) } catch (e) { }
    sfSave(sf => { sf.access = access; sf.accts = accts; sf.links ||= {}; sf.last ||= {}; sf.at = Date.now() }, `Connected to SimpleFIN · ${accts.length} bank account${accts.length === 1 ? '' : 's'} found`);
    ui.open.add('sfin'); lsSet('eb-open', [...ui.open]); render();
  } catch (e) { toast(e.message || 'Could not connect'); syncLabel() }
}
async function sfRefresh() {
  try { const j = await SF.fetchAccounts(S.sfin.access, { balancesOnly: true }); const accts = SF.summary(j); sfSave(sf => { sf.accts = accts; sf.at = Date.now() }); toast(`${accts.length} bank account${accts.length === 1 ? '' : 's'}${SF.errorsOf(j).length ? ' · ' + SF.errorsOf(j)[0] : ''}`) }
  catch (e) { toast(e.message) }
}
function sfLink(key, val) {
  if (val !== '_new') return sfSave(sf => { sf.links ||= {}; if (val) sf.links[key] = val; else delete sf.links[key] });
  const a = (S.sfin.accts || []).find(x => SF.keyOf(x) === key); if (!a) return;
  const debt = a.balance < 0;
  ask('New account from your bank', [{ label: 'Nickname', name: 'name', req: 1, value: [a.org, a.name].filter(Boolean).join(' ') }, { label: 'Account type', name: 'type', type: 'select', value: debt ? 'Credit Card' : 'Checking', options: [['Checking', 'Checking'], ['Savings', 'Savings'], ['Credit Card', 'Credit Card'], ['Line of Credit', 'Line of Credit'], ['Asset', 'Tracking: Asset'], ['Liability', 'Tracking: Liability']] }], o => {
    const id = uid(), type = o.type, owes = isCredit({ type }) || type === 'Liability';
    commit(() => {
      S.accounts.push({ id, name: o.name.trim(), type });
      // starts from the bank's balance today; only transactions after it come in
      if (a.balance) S.txns.push({ id: uid(), date: a.date, accountId: id, payee: 'Starting balance', catId: onBudget({ type }) && !owes ? 'rta' : null, memo: '', amount: a.balance, cleared: 'c', approved: true });
      S.sfin.links ||= {}; S.sfin.links[key] = id;
    }, `Added ${o.name.trim()} with the bank's balance of ${fmt(a.balance)}`);
  }, 'Add account');
}
let sfBusy = false;
async function sfSync() {
  const sf = S.sfin; if (!sf?.access) return toast('Connect SimpleFIN in Settings first');
  const links = Object.entries(sfLinks()).filter(([, id]) => acct(id) && !acct(id).closed); if (!links.length) return toast('Choose which account each bank account goes into (Settings → Bank connection)');
  if (sfBusy) return; sfBusy = true; setSync('Syncing with your bank…');
  try {
    // from a week before the last sync (late-posting transactions), or the account's starting balance, at most a year back
    const yearAgo = E.addDays(today(), -365);
    const starts = links.map(([k, id]) => sf.last?.[k] ? E.addDays(sf.last[k], -7) : (fromFor(id) || E.addDays(today(), -90)));
    const start = starts.sort()[0] < yearAgo ? yearAgo : starts.sort()[0];
    const j = await SF.fetchAccounts(sf.access, { start });
    const byKey = new Map(j.accounts.map(a => [SF.keyOf(a), a]));
    const lines = [], last = { ...(sf.last || {}) };
    for (const [k, id] of links) {
      const a = byKey.get(k), name = acct(id).name;
      if (!a) { lines.push(`<b>${esc(name)}</b>: not in SimpleFIN's reply this time`); continue }
      const r = importRows(SF.toRows(a), id, fromFor(id), start);
      last[k] = today();
      const bank = SF.balanceOf(a), mine = E.balances(S)[id].cleared, diff = bank - mine;
      lines.push(`<b>${esc(name)}</b>: ${r.added || r.matched ? esc(r.msg) : 'nothing new'}<br><span class="${diff ? 'neg' : 'muted'}">${diff ? `Bank says ${fmt(bank)}, the app's cleared balance is ${fmt(mine)} (off by ${fmt(diff)})` : `Balance matches the bank: ${fmt(bank)} ✓`}</span>`);
    }
    const accts = SF.summary(j), errs = SF.errorsOf(j);
    commit(() => { S.sfin.last = last; S.sfin.accts = accts.length ? accts : S.sfin.accts; S.sfin.at = Date.now() });
    modal(`<h3>Bank sync</h3>${lines.map(l => `<p style="margin:0 0 10px">${l}</p>`).join('')}${errs.length ? `<p class="muted" style="margin:0">SimpleFIN says: ${errs.map(esc).join(' · ')}</p>` : ''}<div class="btns">${S.txns.some(t => t.approved === false) ? '<button data-a="gotoReview">Review transactions</button>' : ''}<button class="pri" data-a="closeModal">Done</button></div>`);
  } catch (e) { toast(e.message || 'Sync failed') }
  finally { sfBusy = false; syncLabel() }
}

// ---------- Plaid bank connection (through OTTO's own Cloudflare Worker; see plaid-worker.js) ----------
// Stored in your budget as S.plaid = { url, items:[{ id, tok (encrypted; only works through your Worker), org, cursor, accts:[{id,name,mask,type,balance}] }], links:{ 'pl|item|account': accountId }, at }
const plLinks = () => S.plaid?.links || {};
const plLinked = () => Object.entries(plLinks()).filter(([, id]) => acct(id) && !acct(id).closed);
const plCall = async (path, body) => PL.api(S.plaid?.url, path, body, user?.getIdToken ? await user.getIdToken() : 'test');
function plaidPanel() {
  const pl = S.plaid || {}, open = S.accounts.filter(a => !a.closed), links = plLinks(), sfTaken = new Set(Object.values(sfLinks()));
  const urlRow = `<label>Plaid helper address (your Cloudflare Worker)<input id="plUrl" value="${esc(pl.url || '')}" placeholder="https://otto-plaid.yourname.workers.dev" autocomplete="off" spellcheck="false"></label><div class="btns" style="justify-content:flex-start"><button data-a="plSaveUrl">Save address</button></div>`;
  if (!pl.url) return `<span class="muted">Connect your bank so transactions come in automatically. It needs your own small helper on Cloudflare (free) that holds your Plaid keys. Once it's set up, paste its address here.</span>${urlRow}`;
  const rows = (pl.items || []).map(it => `<div class="li" style="flex-direction:column;align-items:stretch;gap:6px"><div class="btns" style="justify-content:space-between;margin:0"><b>${esc(it.org || 'Bank')}</b><span><button class="ghost" data-a="plFix" data-id="${esc(it.id)}" title="Log in to this bank again">Reconnect</button><button class="ghost danger" data-a="plRemove" data-id="${esc(it.id)}">Remove</button></span></div>${(it.accts || []).map(a => { const k = PL.keyOf(it.id, a.id), cur = links[k] || ''; return `<div class="li" style="flex-wrap:wrap;gap:8px;padding-left:10px"><span>${esc(a.name)}${a.mask ? ' ••' + esc(a.mask) : ''} <span class="muted">· bank balance ${fmt(a.balance)}</span></span><select data-pllink="${esc(k)}" style="max-width:240px"><option value="">Don't import</option>${open.map(x => `<option value="${x.id}" ${x.id === cur ? 'selected' : ''}>Into: ${esc(x.name)}</option>`).join('')}</select></div>` }).join('') || '<span class="muted">No accounts found.</span>'}</div>`).join('');
  return `<span class="muted">Connected${pl.at ? ` · last synced ${new Date(pl.at).toLocaleString()}` : ''}. Pick which OTTO account each bank account fills. Pending charges come in as uncleared and update when they post.</span>
    <div class="list">${rows || '<span class="muted">No banks connected yet.</span>'}</div>
    <div class="btns" style="justify-content:flex-start"><button class="pri" data-a="plConnect">+ Connect a bank</button><button data-a="plSync" ${plLinked().length ? '' : 'disabled'}>Sync now</button></div>${urlRow}`;
}
const plSave = (fn, msg) => commit(() => { S.plaid ||= {}; S.plaid.items ||= []; S.plaid.links ||= {}; fn(S.plaid) }, msg);
async function plAccounts(it) { const r = await plCall('/accounts', { tok: it.tok, institution: it.org }); return { org: r.org || it.org, accts: r.accounts.map(a => ({ id: a.id, name: a.name, mask: a.mask || '', type: a.type, balance: PL.balanceOf(a) })) } }
// connect a new bank, or fix one that needs you to log in again (fixId)
async function plConnect(fixId, resume) {
  try {
    setSync('Opening Plaid…');
    let token = resume?.token;
    if (!token) { const it = fixId && (S.plaid.items || []).find(x => x.id === fixId); token = (await plCall('/link-token', it ? { tok: it.tok } : {})).link_token; lsSet('otto-plaid-link', { token, fixId: fixId || '' }) }
    const got = await PL.openLink(token, resume?.uri);
    try { localStorage.removeItem('otto-plaid-link') } catch (e) { }
    if (resume) history.replaceState(null, '', location.pathname + '#settings');
    syncLabel();
    if (!got) return;
    if (fixId) { toast('Bank reconnected'); return }
    const ex = await plCall('/exchange', { public_token: got.public_token });
    const info = await plAccounts({ tok: ex.tok, org: got.institution });
    plSave(p => { p.items = p.items.filter(x => x.id !== ex.item_id); p.items.push({ id: ex.item_id, tok: ex.tok, org: info.org, cursor: '', accts: info.accts }) }, `Connected ${info.org || 'your bank'} · ${info.accts.length} account${info.accts.length === 1 ? '' : 's'}. Pick where each one goes.`);
    ui.open.add('plaid'); lsSet('eb-open', [...ui.open]); go('settings');
  } catch (e) { syncLabel(); toast(e.message || 'Could not connect') }
}
let plBusy = false;
const sleep = ms => new Promise(r => setTimeout(r, ms));
// auto: the quiet sync that runs when OTTO opens or comes back on screen (no summary window; skipped if any device synced in the last 2 minutes)
async function plSync(auto) {
  const pl = S.plaid; const links = plLinked(); if (!pl?.url || !links.length) return auto ? null : toast('Connect a bank and pick where its accounts go (Settings → Bank connection (Plaid))');
  let forced = false; try { forced = sessionStorage.getItem('otto-pull') === '1'; sessionStorage.removeItem('otto-pull') } catch (e) { }
  if (auto === true && !forced && pl.at && Date.now() - pl.at < 2 * 60e3) return;
  if (plBusy) return; plBusy = true; let fresh = 0;
  try {
    const items = (pl.items || []).filter(it => (it.accts || []).some(a => plLinks()[PL.keyOf(it.id, a.id)]));
    // ask the banks for anything new, give them a few seconds, then collect
    setSync('Checking your bank…');
    let asked = 0; await Promise.all(items.map(it => plCall('/refresh', { tok: it.tok }).then(() => asked++, () => { })));
    if (asked) await new Promise(r => setTimeout(r, 8000));
    setSync('Syncing with your bank…');
    const out = [], cursors = {}, balances = {};
    for (const it of items) {
      let d; try { d = await plCall('/sync', { tok: it.tok, cursor: it.cursor || '' }) }
      catch (e) { out.push(`<b>${esc(it.org || 'Bank')}</b>: <span class="neg">${esc(e.message)}</span>${/ITEM_LOGIN_REQUIRED|PENDING_EXPIRATION/.test(e.code) ? ` <button class="link" data-a="plFix" data-id="${esc(it.id)}">Reconnect</button>` : ''}`); continue }
      let info = null; try { info = await plAccounts(it) } catch (e) { }
      if (info) balances[it.id] = info.accts;
      // don't redraw the screen while you're typing or have a window open
      if (auto === true) while (busy()) await sleep(1000);
      for (const a of it.accts || []) {
        const id = plLinks()[PL.keyOf(it.id, a.id)]; if (!id || !acct(id) || acct(id).closed) continue;
        const mine = x => x.account === a.id, name = acct(id).name;
        const pp = E.planPlaid(S, id, PL.toRows(d.added.filter(mine)), PL.toRows(d.modified.filter(mine)), d.removed);
        let posted = 0, dropped = 0;
        if (pp.update.length || pp.remove.length) commit(() => { for (const u of pp.update) { const t = S.txns.find(x => x.id === u.id); if (!t) continue; if (u.set.sfPending === false) posted++; for (const k in u.set) { if (k === 'sfPending' && !u.set[k]) delete t.sfPending; else t[k] = u.set[k] } } const gone = new Set(pp.remove); dropped = pp.remove.length; S.txns = S.txns.filter(t => !gone.has(t.id)) });
        const r = importRows(pp.rows, id, fromFor(id)); fresh += r.added + posted + dropped;
        const extra = [posted ? `${posted} pending posted` : '', dropped ? `${dropped} pending dropped by the bank` : ''].filter(Boolean).join(', ');
        let msg = r.added || r.matched ? r.msg + (extra ? '. ' + extra : '') : extra ? extra[0].toUpperCase() + extra.slice(1) : 'nothing new';
        const bankA = (info?.accts || []).find(x => x.id === a.id);
        // tracking accounts (investments, savings you don't budget): follow the bank's balance, recording the difference as one "Market change" per day
        if (bankA && !onBudget(acct(id))) {
          const diff = bankA.balance - E.balances(S)[id].working;
          if (diff) { commit(() => { const ex = S.txns.find(t => t.accountId === id && t.payee === 'Market change' && t.date === today() && t.cleared !== 'r'); if (ex) { ex.amount += diff; if (!ex.amount) S.txns = S.txns.filter(t => t !== ex) } else S.txns.push({ id: uid(), date: today(), accountId: id, payee: 'Market change', catId: null, memo: 'Updated to match the bank balance', amount: diff, cleared: 'c', approved: true, flag: '' }) }); msg = (msg === 'nothing new' ? '' : msg + '. ') + `Market change ${diff > 0 ? '+' : ''}${fmt(diff)}` }
        }
        const b = E.balances(S)[id];
        out.push(`<b>${esc(name)}</b>: ${esc(msg)}${bankA ? `<br><span class="muted">Bank balance ${fmt(bankA.balance)} · OTTO cleared ${fmt(b.cleared)}, with pending ${fmt(b.working)}</span>` : ''}`);
      }
      cursors[it.id] = d.cursor;
    }
    if (auto === true) while (busy()) await sleep(1000);
    commit(() => { for (const it of S.plaid.items) { if (cursors[it.id] != null) it.cursor = cursors[it.id]; if (balances[it.id]) it.accts = balances[it.id] } S.plaid.at = Date.now() });
    pushRefresh();
    if (auto === true) { const bad = out.filter(l => l.includes('class="neg"')).length; if (fresh) toast(`Bank synced · ${fresh} new or updated`); else if (bad) toast('Bank sync needs attention (Settings → Bank connection)'); return }
    modal(`<h3>Bank sync</h3>${out.map(l => `<p style="margin:0 0 10px">${l}</p>`).join('') || '<p class="muted">Nothing linked yet.</p>'}<div class="btns">${S.txns.some(t => t.approved === false) ? '<button data-a="gotoReview">Review transactions</button>' : ''}<button class="pri" data-a="closeModal">Done</button></div>`);
  } catch (e) { if (auto !== true || !/sign in to OTTO/i.test(e.message || '')) toast(e.message || 'Sync failed') }
  finally { plBusy = false; syncLabel() }
}
// ---------- phone notifications (Web Push, sent by the Plaid helper when it sees a new transaction) ----------
const pushOK = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const pushIsOn = () => pushOK() && Notification.permission === 'granted' && !!lsGet('otto-push', null)?.endpoint;
const u8 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')), c => c.charCodeAt(0));
// the banks to watch: only accounts you budget with (not tracking accounts), named as they are in OTTO
function pushItems() {
  return (S.plaid?.items || []).map(it => ({ id: it.id, tok: it.tok, org: it.org, accts: Object.fromEntries((it.accts || []).map(a => [a.id, plLinks()[PL.keyOf(it.id, a.id)]]).filter(([, id]) => id && acct(id) && !acct(id).closed && onBudget(acct(id))).map(([pid, id]) => [pid, acct(id).name])) })).filter(it => Object.keys(it.accts).length);
}
function pushPanel() {
  if (!S.plaid?.url || !S.plaid?.items?.length) return '<span class="muted">Connect your bank through Plaid first (above).</span>';
  if (!pushOK()) return isIOS() ? '<span class="muted">On iPhone, notifications only work from the home-screen app: in Safari tap Share → Add to Home Screen, open OTTO from there, then come back here.</span>' : '<span class="muted">This browser can\'t show notifications. Open OTTO in Chrome on your phone (or the installed app).</span>';
  if (Notification.permission === 'denied') return '<span class="muted">Notifications are blocked for OTTO on this device. Allow them in your phone\'s settings (Chrome: ⋮ → Settings → Site settings → Notifications → OTTO), then come back here.</span>';
  if (pushIsOn()) return `<span class="muted">On for this device. Your bank is checked about every 15 minutes; when a new charge or deposit shows up (pending ones too) you get a notification like "$43.49 at Wawa · Checking". How quickly depends on when your bank reports it.</span><div class="btns" style="justify-content:flex-start"><button data-a="pushTest">Send a test</button><button class="ghost danger" data-a="pushOff">Turn off</button></div>`;
  return `<span class="muted">Get a notification on this phone when a new transaction hits your bank, even when OTTO is closed. Turn it on separately on each phone you want it on.</span><div class="btns" style="justify-content:flex-start"><button class="pri" data-a="pushOn">Turn on for this device</button></div>`;
}
async function pushOn() {
  try {
    if (await Notification.requestPermission() !== 'granted') { toast('Notifications were not allowed'); return render() }
    setSync('Turning on notifications…');
    const { key } = await plCall('/push/key');
    const reg = await navigator.serviceWorker.ready;
    const old = await reg.pushManager.getSubscription(); if (old) await old.unsubscribe();
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: u8(key) });
    await plCall('/push/subscribe', { sub: sub.toJSON(), items: pushItems() });
    lsSet('otto-push', { endpoint: sub.endpoint, at: Date.now() });
    toast('Notifications on for this device'); render();
  } catch (e) { toast(e.message || "Couldn't turn on notifications") }
  finally { syncLabel() }
}
async function pushOff() {
  try { const reg = await navigator.serviceWorker.ready, s = await reg.pushManager.getSubscription(), ep = s?.endpoint || lsGet('otto-push', null)?.endpoint; if (s) await s.unsubscribe(); if (ep) await plCall('/push/unsubscribe', { endpoint: ep }) } catch (e) { }
  try { localStorage.removeItem('otto-push') } catch (e) { }
  toast('Notifications off for this device'); render();
}
// every few hours, after a sync: tell the helper this phone's current address and which accounts to watch
async function pushRefresh() {
  const p = lsGet('otto-push', null); if (!p?.endpoint || Date.now() - (p.at || 0) < 6 * 3600e3 || !pushIsOn()) return;
  try { const s = await (await navigator.serviceWorker.ready).pushManager.getSubscription(); if (!s) { localStorage.removeItem('otto-push'); return } await plCall('/push/subscribe', { sub: s.toJSON(), items: pushItems() }); lsSet('otto-push', { endpoint: s.endpoint, at: Date.now() }) } catch (e) { }
}
// sync when the app is opened again after being in the background for a while (phone home-screen app)
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S && gotMeta && gotTx && S.plaid?.at && Date.now() - S.plaid.at > 10 * 60e3) plSync(true) });
// coming back from a bank's own login page (Chase and others): finish connecting
function plResume() {
  if (!/[?&]oauth_state_id=/.test(location.search)) return;
  const saved = lsGet('otto-plaid-link', null); if (!saved?.token) { history.replaceState(null, '', location.pathname + '#settings'); return }
  plConnect(saved.fixId || null, { token: saved.token, uri: location.href });
}

// ---------- dialogs ----------
function modal(html, bind, wide) {
  const d = $('#dlg'); d.className = 'dlg' + (wide ? ' wide' : ''); d.innerHTML = html; $('#ov').classList.add('on');
  setTimeout(() => d.querySelector('input:not([type=hidden]):not([type=checkbox]),select,textarea')?.focus(), 30);
  bind && bind(d);
}
function closeModal() { $('#ov').classList.remove('on'); if (renderLater) { renderLater = false; setTimeout(render, 0) } }
// phone keyboard: fit popups into the part of the screen the keyboard leaves visible, and keep the field you tap in view
const vv = window.visualViewport;
function fitVV() { if (!vv) return; const r = document.documentElement; r.style.setProperty('--vvh', vv.height + 'px'); r.style.setProperty('--vvt', vv.offsetTop + 'px'); r.classList.toggle('kb', innerHeight - vv.height > 120) }
if (vv) { vv.addEventListener('resize', fitVV); vv.addEventListener('scroll', fitVV); fitVV() }
document.addEventListener('focusin', e => { const el = e.target; if (!el.closest || !el.closest('.dlg') || !el.matches('input,select,textarea')) return; setTimeout(() => { fitVV(); (el.closest('.arow') || el).scrollIntoView({ block: 'nearest' }) }, 350) });
const ask = (title, fields, onOk, okLabel = 'Save', extra = '') => modal(`<h3>${esc(title)}</h3><form id="mf" class="tf">${fields.map(f => f.type === 'select' ? `<label>${f.label}<select name="${f.name}">${f.options.map(([v, l]) => `<option value="${esc(v)}" ${v === f.value ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>` : f.type === 'textarea' ? `<label>${f.label}<textarea name="${f.name}">${esc(f.value || '')}</textarea></label>` : f.type === 'html' ? f.html : `<label>${f.label}<input name="${f.name}" type="${f.type || 'text'}" value="${esc(f.value ?? '')}" ${f.num ? 'inputmode="decimal"' : ''} ${f.req ? 'required' : ''} placeholder="${esc(f.ph || '')}"></label>`).join('')}${extra}<div class="btns"><button type="button" data-a="closeModal">Cancel</button><button class="pri">${okLabel}</button></div></form>`, d => { d.querySelector('#mf').onsubmit = e => { e.preventDefault(); const o = Object.fromEntries(new FormData(e.target)); if (onOk(o, e.target) !== false) closeModal() } });
const confirmBox = (title, msg, onOk, okLabel = 'Continue', danger = true) => modal(`<h3>${esc(title)}</h3><p class="muted" style="margin:0">${msg}</p><div class="btns"><button data-a="closeModal">Cancel</button><button class="${danger ? 'pri danger' : 'pri'}" id="okb">${esc(okLabel)}</button></div>`, d => d.querySelector('#okb').onclick = () => { closeModal(); onOk() });

function moveMoney(id, mode) {
  const Lx = L(), m = ui.month, x = cell(Lx, m, id);
  const opts = [['rta', `Ready to Assign (${fmt(Lx.m[m].rta)})`], ...E.allCats(S, true).filter(c => c.id !== id && !c.hidden).map(c => [c.id, `${c.name} (${fmt(cell(Lx, m, c.id).available)})`])];
  const cover = mode === 'cover' || x.available < 0;
  const amt = cover ? -x.available : Math.max(0, x.available);
  ask(cover ? `Cover overspending in ${catName(id)}` : `Move money from ${catName(id)}`, [{ label: 'Amount', name: 'amt', value: dec(amt), num: 1, req: 1 }, { label: cover ? 'Take it from' : 'Move to', name: 'other', type: 'select', options: cover ? opts.filter(([k]) => k === 'rta' || cell(Lx, m, k).available > 0) : opts, value: 'rta' }], o => {
    const v = parse(o.amt); if (!v || isNaN(v) || v <= 0) { toast('Enter an amount'); return false }
    const from = cover ? o.other : id, to = cover ? id : o.other;
    commit(() => { const A = (S.assigned[m] ||= {}); if (from !== 'rta') A[from] = (A[from] || 0) - v; if (to !== 'rta') A[to] = (A[to] || 0) + v; S.moves.push({ d: today(), m, from: from === 'rta' ? '' : from, to: to === 'rta' ? '' : to, v }); if (S.moves.length > 50) S.moves.shift() }, `Moved ${fmt(v)}`);
  }, 'Move');
}
function activityDialog(id) {
  const m = ui.month; const rows = [];
  for (const t of S.txns) if (ymOf(t.date) === m) for (const l of lines(t)) if (l.catId === id) rows.push({ t, v: l.amount });
  if (isCC(id)) for (const t of S.txns) if (ymOf(t.date) === m && t.accountId === id.slice(3)) rows.push({ t, v: t.amount });
  rows.sort((a, b) => a.t.date < b.t.date ? 1 : -1);
  modal(`<h3>${esc(catName(id))} · ${monthName(m)}</h3><div class="prev"><table>${rows.map(r => `<tr class="txp" data-a="txPop" data-id="${r.t.id}" data-back="${id}" title="Look at or edit this transaction"><td>${fmtDate(r.t.date)}</td><td>${esc(acct(r.t.accountId)?.name)}</td><td>${esc(r.t.payee)}${r.t.sfPending ? ' <span class="rvw w">Pending</span>' : ''}</td><td style="text-align:right">${fmt(r.v)}</td><td class="muted" style="width:16px">›</td></tr>`).join('') || '<tr><td class="muted">No activity this month.</td></tr>'}</table></div>${rows.length ? '<p class="muted" style="margin:8px 0 0;font-size:12px">Tap a transaction to look at it or edit it.</p>' : ''}<div class="btns"><button data-a="closeModal">Close</button></div>`, null, true);
}
// one transaction in a small window (from a category's activity list): look at it, edit it, or delete it
function txPop(id, back) {
  const t = S.txns.find(x => x.id === id); if (!t) return back ? activityDialog(back) : closeModal();
  const a = acct(t.accountId), backBtn = back ? `<button type="button" data-a="txBack" data-id="${esc(back)}">‹ Back</button>` : '';
  const head = `<h3>${esc(t.payee || 'Transaction')}</h3><p class="muted" style="margin:0">${esc(a?.name || '')} · ${fmtDate(t.date)}${t.sfPending ? ' · <span class="rvw w">Pending at the bank</span>' : ''}${t.cleared === 'r' ? ' · reconciled 🔒' : ''}${t.importPayee && t.importPayee !== t.payee ? `<br>Bank description: ${esc(t.importPayee)}` : ''}</p>`;
  const openBtn = `<button type="button" data-a="txOpen" data-id="${t.id}">Open in account</button>`;
  if ((t.splits && t.splits.length) || t.transferAcct) {
    const what = t.transferAcct ? `Transfer ${t.amount < 0 ? 'to' : 'from'} ${esc(acct(t.transferAcct)?.name || 'another account')}` : 'Split between categories:<br>' + t.splits.map(x => `${esc(catName(x.catId) || 'No category')}: ${fmt(x.amount)}`).join('<br>');
    return modal(`${head}<div class="card" style="margin-top:12px"><div class="kv tot"><span>Amount</span><b>${fmt(t.amount)}</b></div><p class="muted" style="margin:8px 0 0">${what}</p>${t.memo ? `<p class="muted" style="margin:6px 0 0">Memo: ${esc(t.memo)}</p>` : ''}</div><p class="muted" style="margin:8px 0 0;font-size:12px">${t.transferAcct ? 'Transfers' : 'Splits'} are edited in the account.</p><div class="btns">${backBtn}${openBtn}<button class="pri" data-a="closeModal">Close</button></div>`);
  }
  modal(`${head}<form id="pf" class="tf" style="margin-top:10px"><label>Date<input type="date" name="date" required value="${t.date}"></label><label>Payee<input name="payee" value="${esc(t.payee)}" required></label>
    <label>Category<select name="cat"><option value="">Needs a category</option>${catOptions(t.catId)}</select></label><label>Memo<input name="memo" value="${esc(t.memo || '')}"></label>
    <div class="row2"><label>Outflow<input name="out" inputmode="decimal" value="${t.amount < 0 ? dec(-t.amount) : ''}" placeholder="0.00"></label><label>Inflow<input name="in" inputmode="decimal" value="${t.amount > 0 ? dec(t.amount) : ''}" placeholder="0.00"></label></div>
    <label class="inline"><input type="checkbox" name="cleared" ${t.cleared === 'c' || t.cleared === 'r' ? 'checked' : ''} ${t.cleared === 'r' ? 'disabled' : ''}> Cleared${t.cleared === 'r' ? ' (reconciled)' : ''}</label>
    <div class="btns"><button type="button" class="danger l" data-a="txPopDel" data-id="${t.id}" data-back="${esc(back || '')}">Delete</button>${backBtn}${openBtn}<button class="pri">Save</button></div></form>`, d => {
    d.querySelector('#pf').onsubmit = e => {
      e.preventDefault(); const o = Object.fromEntries(new FormData(e.target)); const out = parse(o.out) || 0, inn = parse(o.in) || 0;
      if (isNaN(out) || isNaN(inn)) return toast('Check the amounts'); const amount = inn - out; if (!amount) return toast('Enter an outflow or inflow');
      if (!o.date || !o.payee.trim()) return toast('Enter a date and payee');
      let spread = 0;
      commit(() => { const x = S.txns.find(y => y.id === id); if (!x) return; const catChanged = (o.cat || null) !== (x.catId || null); Object.assign(x, { date: o.date, payee: /^starting balance$/i.test(o.payee.trim()) ? 'Starting balance' : o.payee.trim(), catId: o.cat || null, memo: o.memo.trim(), amount, approved: true }); if (x.cleared !== 'r') x.cleared = o.cleared ? 'c' : 'u'; delete x.review; if (catChanged) { delete x.autoCat; spread = spreadCat(x) } }, spread ? null : 'Saved');
      if (spread) toast(`Saved. Also categorized ${spread} other transaction${spread > 1 ? 's' : ''} from the same payee`, true);
      if (back) activityDialog(back); else closeModal();
    };
  });
}
function addAccount() {
  ask('Add account', [{ label: 'Nickname', name: 'name', req: 1, ph: 'e.g. Chase Checking' }, { label: 'Account type', name: 'type', type: 'select', value: 'Checking', options: [['Checking', 'Checking'], ['Savings', 'Savings'], ['Cash', 'Cash'], ['Credit Card', 'Credit Card'], ['Line of Credit', 'Line of Credit'], ['Asset', 'Tracking: Asset (investment, house, car)'], ['Liability', 'Tracking: Liability (mortgage, loan)']] }, { label: 'Current balance (what you have, or what you owe)', name: 'bal', value: '0.00', num: 1 }, { label: 'As of', name: 'date', type: 'date', value: today() }], o => {
    const v = Math.abs(parse(o.bal) || 0), id = uid(), type = o.type, debt = isCredit({ type }) || type === 'Liability';
    commit(() => { S.accounts.push({ id, name: o.name.trim(), type }); if (v) S.txns.push({ id: uid(), date: o.date || today(), accountId: id, payee: 'Starting balance', catId: onBudget({ type }) && !debt ? 'rta' : null, memo: '', amount: debt ? -v : v, cleared: 'c', approved: true }) }, 'Account added');
    go('acct/' + id);
  }, 'Add account');
}
function editAccount(id) {
  const a = acct(id); const n = S.txns.filter(t => t.accountId === id).length; const bal = E.balances(S)[id].working;
  modal(`<h3>Edit account</h3><form id="mf" class="tf"><label>Nickname<input name="name" value="${esc(a.name)}" required></label><label>Notes<textarea name="note">${esc(a.note || '')}</textarea></label>
  <div class="btns"><button type="button" class="danger l" id="delA">Delete</button><button type="button" id="closeA">${a.closed ? 'Reopen account' : 'Close account'}</button><button type="button" data-a="closeModal">Cancel</button><button class="pri">Save</button></div></form>`, d => {
    d.querySelector('#mf').onsubmit = e => { e.preventDefault(); const o = Object.fromEntries(new FormData(e.target)); closeModal(); commit(() => { const x = acct(id); x.name = o.name.trim(); x.note = o.note; for (const t of S.txns) if (t.transferAcct === id) t.payee = 'Transfer : ' + x.name }) };
    d.querySelector('#closeA').onclick = () => { closeModal(); if (!a.closed && bal) return confirmBox('Close account?', `This account still has a balance of ${fmt(bal)}. Closing hides it but keeps its history. Record a final transfer first if you need to.`, () => commit(() => acct(id).closed = true, 'Account closed'), 'Close anyway'); commit(() => acct(id).closed = !a.closed, a.closed ? 'Account reopened' : 'Account closed') };
    d.querySelector('#delA').onclick = () => { closeModal(); confirmBox('Delete account?', `This permanently deletes ${esc(a.name)}${n ? ` and its ${n} transactions` : ''}. Transfers to it lose their other side.`, () => { commit(() => { S.accounts = S.accounts.filter(x => x.id !== id); S.txns = S.txns.filter(t => t.accountId !== id); S.txns.forEach(t => { if (t.transferAcct === id) { delete t.transferAcct; delete t.transferId } }); S.scheduled = S.scheduled.filter(s => s.accountId !== id && s.transferAcct !== id); delete S.ccMeta[id]; for (const k in S.assigned) delete S.assigned[k][ccId(id)] }, 'Account deleted'); go('acct/all') }, 'Delete') };
  });
}
// the bank's balance for an account linked through Plaid (from the last sync), or null
function plBank(accId) {
  for (const [k, id] of Object.entries(plLinks())) { if (id !== accId) continue; const [, item, acc] = k.split('|'); const x = (S.plaid?.items || []).find(i => i.id === item)?.accts?.find(y => y.id === acc); if (x) return x.balance }
  return null;
}
// a reminder when an account hasn't been reconciled for 30+ days
function recBanner(a) {
  const ts = S.txns.filter(t => t.accountId === a.id); if (!ts.length) return '';
  const since = a.lastReconciled || ts.reduce((m, t) => t.date < m ? t.date : m, today()), days = E.daysBetween(since, today());
  if (days < 30) return '';
  const bank = plBank(a.id), cl = E.balances(S)[a.id].cleared;
  const cmp = bank == null ? '' : bank === cl ? ` Your bank shows <b>${fmt(bank)}</b>, which matches OTTO ✓` : ` Your bank shows <b>${fmt(bank)}</b>; OTTO's cleared balance is <b>${fmt(cl)}</b> (off by ${fmt(bank - cl)}).`;
  return `<div class="banner"><span>${a.lastReconciled ? `Last reconciled ${days} days ago.` : 'This account has never been reconciled.'}${cmp}</span><button data-a="recNow">${bank != null && bank === cl ? 'Reconcile now' : 'Reconcile'}</button></div>`;
}
function reconcile(preset) {
  const a = acct(ui.acct), b = E.balances(S)[a.id]; if (typeof preset !== 'number') preset = null;
  modal(`<h3>Reconcile ${esc(a.name)}</h3><p style="margin:0">Is your current bank balance <b>${fmt(b.cleared)}</b>?</p><p class="muted" style="margin:0">Use the cleared (posted) balance from your bank, not including pending transactions.</p><div class="btns"><button id="no">No</button><button class="pri" id="yes">Yes</button></div>`, d => {
    const finish = adj => { closeModal(); commit(() => { if (adj) S.txns.push({ id: uid(), date: today(), accountId: a.id, payee: 'Reconciliation Balance Adjustment', catId: onBudget(a) ? 'rta' : null, memo: '', amount: adj, cleared: 'c', approved: true }); for (const t of S.txns) if (t.accountId === a.id && t.cleared === 'c') t.cleared = 'r'; acct(a.id).lastReconciled = today() }, 'Reconciled 🔒') };
    d.querySelector('#yes').onclick = () => finish(0);
    if (preset != null && preset !== b.cleared) setTimeout(() => d.querySelector('#no')?.click(), 0);
    d.querySelector('#no').onclick = () => { d.innerHTML = `<h3>What's your bank balance?</h3><form id="mf" class="tf"><label>Cleared balance at the bank<input name="v" inputmode="decimal" required></label><p class="muted" id="diff" style="margin:0">Mark transactions that have cleared the bank (the C column), then compare again. Or create an adjustment for the difference.</p><div class="btns"><button type="button" data-a="closeModal">Close and review</button><button class="pri">Create adjustment &amp; finish</button></div></form>`; const f = d.querySelector('#mf'); f.v.focus(); if (preset != null) setTimeout(() => { f.v.value = dec(preset); f.v.oninput() }, 0); f.v.oninput = () => { const v = parse(f.v.value); if (!isNaN(v)) d.querySelector('#diff').textContent = v === b.cleared ? 'Balances match.' : `Difference: ${fmt(v - b.cleared)}. Look for missing or uncleared transactions, or create an adjustment.` }; f.onsubmit = e => { e.preventDefault(); const v = parse(f.v.value); if (isNaN(v)) return; finish(v - b.cleared) } };
  });
}
// shared by file import and SimpleFIN: date filter, dedupe, rules, transfers, automatic review. One undo step.
function importRows(all, acc, from, coveredFrom) {
  // pending bank charges already here: follow the bank (posted, changed or dropped) before importing the rest
  let pc = { posted: 0, dropped: 0 };
  if (coveredFrom !== undefined) {
    const pp = E.planPending(S, acc, from ? all.filter(r => r.date >= from) : all, coveredFrom);
    if (pp.update.length || pp.remove.length) commit(() => { for (const u of pp.update) { const t = S.txns.find(x => x.id === u.id); if (!t) continue; for (const k in u.set) { if (k === 'sfPending' && !u.set[k]) delete t.sfPending; else t[k] = u.set[k] } } const gone = new Set(pp.remove); S.txns = S.txns.filter(t => !gone.has(t.id)) });
    pc = { posted: pp.update.filter(u => u.set.sfPending === false).length, dropped: pp.remove.length };
    all = pp.rows;
  }
  const pmsg = [pc.posted ? `${pc.posted} pending posted` : '', pc.dropped ? `${pc.dropped} pending dropped by the bank` : ''].filter(Boolean).join(', ');
  const r = importRows0(all, acc, from);
  if (pmsg) { r.msg = (r.added || r.matched ? r.msg + '. ' : '') + pmsg[0].toUpperCase() + pmsg.slice(1); r.matched += pc.posted + pc.dropped }
  return r;
}
function importRows0(all, acc, from) {
  const rows = from ? all.filter(r => r.date >= from) : all; const early = all.length - rows.length;
  if (!rows.length) return { added: 0, matched: 0, flagged: 0, msg: early ? `All ${early} transactions are before ${fmtDate(from)}` : 'No transactions found' };
  const p = E.planImport(S, acc, rows);
  if (!p.add.length && !p.match.length) return { added: 0, matched: 0, flagged: 0, dupes: p.dupes, msg: p.dupes ? 'Everything there was already imported' : 'No transactions found' };
  autoFill(p.add, rows); let rv = { ok: 0, flagged: 0 };
  commit(() => { for (const mm of p.match) { const t = S.txns.find(x => x.id === mm.id); if (t.importId && t.importId !== mm.importId) t.importAlt = t.importId; t.importId = mm.importId; if (mm.pending) { t.sfPending = true; if (t.cleared !== 'r') t.cleared = 'u' } else if (t.cleared !== 'r') t.cleared = 'c' } S.txns.push(...p.add); linkTransfers(p.add); rv = reviewImport(S, p.add, { autoApprove: autoApprove() }) });
  return { added: p.add.length, matched: p.match.length, flagged: rv.flagged, dupes: p.dupes, msg: `Imported ${p.add.length}: ${rv.ok} ${autoApprove() ? 'approved automatically' : 'categorized'}, ${rv.flagged} need${rv.flagged === 1 ? 's' : ''} your review${p.match.length ? `. Matched ${p.match.length}` : ''}${p.dupes ? `. Skipped ${p.dupes} already imported` : ''}${early ? `. Left out ${early} from before ${fmtDate(from)}` : ''}` };
}
// a starting balance already counts everything before it: by default, import only what came after
const fromFor = id => { const sb = S.txns.filter(t => t.accountId === id && t.payee === 'Starting balance').map(t => t.date).sort()[0]; return sb ? E.addDays(sb, 1) : '' };
function importFile(file) {
  const accId = ui.acct !== 'all' ? ui.acct : null;
  file.text().then(text => {
    const isOfx = /<OFX>|<STMTTRN>/i.test(text), jsonRows = /^\s*[[{]/.test(text) ? E.parseBankJSON(text) : null;
    const open = S.accounts.filter(a => !a.closed), acc0 = accId || open[0]?.id;
    const accSel = `<label>Import into<select name="acc">${open.map(a => `<option value="${a.id}" ${a.id === acc0 ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></label>
      <label>Only transactions on or after<input type="date" name="from" value="${fromFor(acc0)}"></label><p class="muted" style="margin:-4px 0 0;font-size:12px">Set to the day after your starting balance, which already includes everything before it. Clear it to import the whole file.</p>`;
    const bindAcc = d => { const f = d.querySelector('#mf'); f.acc.onchange = () => { f.from.value = fromFor(f.acc.value) } };
    const finish = (all, acc, from) => { const r = importRows(all, acc, from); toast(r.msg); if (r.added || r.matched) { ui.quick = r.flagged ? 'unap' : 'all'; go('acct/' + acc) } };
    if (isOfx || jsonRows) { const rows = jsonRows || E.parseOFX(text); if (!rows.length) return toast('No transactions found in that file'); return modal(`<h3>Import ${rows.length} transactions</h3><form id="mf" class="tf">${accSel}<div class="btns"><button type="button" data-a="closeModal">Cancel</button><button class="pri">Import</button></div></form>`, d => { bindAcc(d); d.querySelector('#mf').onsubmit = e => { e.preventDefault(); const acc = e.target.acc.value, from = e.target.from.value; closeModal(); finish(rows, acc, from) } }) }
    if (/^\s*[[{]/.test(text)) return toast("That JSON file doesn't look like a bank export");
    const grid = E.parseCSV(text); if (!grid.length) return toast('That file is empty');
    const hasHeader = grid[0].some(c => /[a-z]/i.test(c) && !/^-?\$?[\d,.]+$/.test(c) && !E.parseDate(c));
    const head = hasHeader ? grid[0] : grid[0].map((_, i) => 'Column ' + (i + 1)); const g = E.guessColumns(head);
    const colSel = (name, label, v, opt) => `<label>${label}<select name="${name}">${opt ? '<option value="-1">(none)</option>' : ''}${head.map((h, i) => `<option value="${i}" ${v === i ? 'selected' : ''}>${esc(h)}</option>`).join('')}</select></label>`;
    const useSplit = g.amount < 0 && g.out >= 0; const gCat = head.findIndex(h => /categor/i.test(h)); const gStat = head.findIndex(h => /^\s*(status|state)\s*$/i.test(h));
    modal(`<h3>Import from CSV</h3><form id="mf" class="tf">${accSel}<div class="row2">${colSel('date', 'Date column', g.date)}${colSel('payee', 'Payee column', g.payee)}${colSel('memo', 'Memo column', g.memo, 1)}${colSel('bcat', 'Bank category column (helps auto-categorize)', gCat, 1)}<label>Date format<select name="df"><option value="mdy">MM/DD/YYYY (US)</option><option value="dmy">DD/MM/YYYY</option></select></label></div>
    <label>Amounts are in<select name="mode"><option value="one" ${useSplit ? '' : 'selected'}>One column (negative = money out)</option><option value="two" ${useSplit ? 'selected' : ''}>Two columns (outflow and inflow)</option></select></label>
    <div class="row2">${colSel('amount', 'Amount column', g.amount >= 0 ? g.amount : 0, 1)}${colSel('out', 'Outflow column', g.out, 1)}${colSel('in', 'Inflow column', g.in, 1)}</div>
    <label class="inline"><input type="checkbox" name="flip"> Flip signs (some credit card files list purchases as positive)</label>
    <label class="inline"><input type="checkbox" name="hdr" ${hasHeader ? 'checked' : ''}> First row is a header</label>${gStat >= 0 ? `<label class="inline"><input type="checkbox" name="skipPend" checked> Skip pending transactions (they come in once they post)</label><input type="hidden" name="stat" value="${gStat}">` : ''}
    <div class="prev"><table>${grid.slice(0, 6).map((r, i) => `<tr>${r.map(c => i === 0 && hasHeader ? `<th>${esc(c)}</th>` : `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</table></div>
    <div class="btns"><button type="button" data-a="closeModal">Cancel</button><button class="pri">Import</button></div></form>`, d => d.querySelector('#mf').onsubmit = e => {
      e.preventDefault(); const f = Object.fromEntries(new FormData(e.target)); const ci = k => +f[k];
      const rows = []; for (const r of grid.slice(f.hdr ? 1 : 0)) { if (f.skipPend && /pending/i.test(r[ci('stat')] || '')) continue; const date = E.parseDate(r[ci('date')], f.df); if (!date) continue; let amt = f.mode === 'two' ? (ci('in') >= 0 ? Math.abs(E.parseAmount(r[ci('in')]) || 0) : 0) - (ci('out') >= 0 ? Math.abs(E.parseAmount(r[ci('out')]) || 0) : 0) : E.parseAmount(r[ci('amount')]); if (isNaN(amt) || !amt) continue; if (f.flip) amt = -amt; rows.push({ date, amount: amt, payee: r[ci('payee')] || '', memo: ci('memo') >= 0 ? r[ci('memo')] || '' : '', bankCat: ci('bcat') >= 0 ? r[ci('bcat')] || '' : '' }) }
      closeModal(); finish(rows, f.acc, f.from);
    }, true); bindAcc($('#dlg'));
  });
}

// ---------- transaction save ----------
function readTxForm(f) {
  const o = Object.fromEntries(new FormData(f)); const out = parse(o.out) || 0, inn = parse(o.in) || 0;
  if (isNaN(out) || isNaN(inn)) { toast('Check the amounts'); return null }
  const amount = inn - out; if (!amount) { toast('Enter an outflow or inflow'); return null }
  const payee = /^starting balance$/i.test((o.payee || '').trim()) ? 'Starting balance' : (o.payee || '').trim(); const tm = payee.match(/^Transfer\s*:\s*(.+)$/i);
  const to = o.xfer ? S.accounts.find(a => a.id === o.xfer && a.id !== o.acc) || null : tm ? S.accounts.find(a => a.name.toLowerCase() === tm[1].trim().toLowerCase() && a.id !== o.acc) : null;
  if (tm && !to && !o.xfer) { toast('Pick an account to transfer to'); return null }
  if (!payee && !to) { toast('Enter a payee'); return null }
  let splits = null;
  if (o.cat === 'split') { splits = [...f.querySelectorAll('#splits .srow2')].map(r => ({ catId: r.querySelector('[data-s=catId]').value || null, memo: r.querySelector('[data-s=memo]').value.trim(), amount: (parse(r.querySelector('[data-s=in]').value) || 0) - (parse(r.querySelector('[data-s=out]').value) || 0) })).filter(s => s.amount); const sum = splits.reduce((s, x) => s + x.amount, 0); if (sum !== amount) { toast(`Splits add up to ${fmt(sum)}, not ${fmt(amount)}`); return null } }
  return { acc: o.acc, date: o.date, payee, to, catId: o.cat || null, splits, memo: (o.memo || '').trim(), amount, flag: o.flag || '', cleared: o.cleared ? 'c' : null, freq: o.freq || 'once' };
}
function saveTx(f, again) {
  const r = readTxForm(f); if (!r) return; const id = f.dataset.id, isSched = !!f.dataset.sched; saveTx.spread = 0;
  const base = { date: r.date, accountId: r.acc, payee: r.to ? 'Transfer : ' + r.to.name : r.payee, catId: r.splits ? 'split' : r.catId, memo: r.memo, amount: r.amount, flag: r.flag };
  if (r.splits) base.splits = r.splits;
  if (isSched || (!id && (r.freq !== 'once' || r.date > today()))) {
    commit(() => { const s = { id: isSched ? id : uid(), ...base, freq: r.freq, dom: +r.date.slice(8, 10) }; if (r.to) s.transferAcct = r.to.id; if (!r.splits) delete s.splits; if (isSched) S.scheduled = S.scheduled.map(x => x.id === id ? s : x); else S.scheduled.push(s); ui.edit = null; ui.editSched = null }, r.date > today() ? 'Scheduled' : 'Saved');
    return;
  }
  const was = id ? S.txns.find(x => x.id === id) : null, oldPayee = was && !was.transferAcct ? was.payee : '';
  commit(() => {
    if (!id) { const nid = uid(); const t = { id: nid, ...base, cleared: r.cleared || (normType(acct(r.acc)?.type) === 'Cash' ? 'c' : 'u'), approved: true }; if (r.to) S.txns.push(...E.transferPair(S, t, r.to.id, uid())); else S.txns.push(t) }
    else {
      const t = S.txns.find(x => x.id === id); const wasOther = t.transferId; const keepCl = t.cleared === 'r' ? 'r' : (r.cleared || 'u');
      Object.assign(t, base, { cleared: f.querySelector('[name=cleared]') ? keepCl : t.cleared, approved: true }); if (!r.splits) delete t.splits;
      if (r.to) { const otherId = wasOther || uid(); const [a, b] = E.transferPair(S, t, r.to.id, otherId); Object.assign(t, a); const old = S.txns.find(x => x.id === otherId); if (old) Object.assign(old, { ...b, cleared: old.cleared }); else S.txns.push(b) }
      else { if (wasOther) S.txns = S.txns.filter(x => x.id !== wasOther); delete t.transferAcct; delete t.transferId }
    }
    if (id) { const t = S.txns.find(x => x.id === id); if (t) { delete t.review; if (!r.to) { delete t.autoCat; saveTx.spread = spreadCat(t) } else if (oldPayee && was.importId) saveTx.spread = xferRule(oldPayee, r.to.id, t.amount, t.accountId) } }
    ui.edit = again ? 'new' : null;
  }, 'Saved');
  if (saveTx.spread) { toast(r.to ? `Saved as a transfer. ${saveTx.spread > 1 ? `Also changed ${saveTx.spread - 1} other transaction${saveTx.spread > 2 ? 's' : ''} from the same payee. ` : ''}Future imports from this payee become transfers too` : `Saved. Also categorized ${saveTx.spread} other transaction${saveTx.spread > 1 ? 's' : ''} from the same payee`, true); saveTx.spread = 0 }
}

// ---------- events ----------
const A = {
  undo: doUndo, redo: doRedo, closeModal, closeSheet: () => { closeSheet(); ui.focus = null; renderInsp() },
  sec: el => { const k = el.dataset.id; ui.secClosed.has(k) ? ui.secClosed.delete(k) : ui.secClosed.add(k); lsSet('eb-sec', [...ui.secClosed]); render() },
  addAcct: addAccount, editAcct: el => editAccount(el.dataset.id),
  prevM: () => { ui.month = addM(ui.month, -1); render() }, nextM: () => { ui.month = addM(ui.month, 1); render() }, thisM: () => { ui.month = curM(); render() },
  view: el => { ui.view = el.dataset.id; render() },
  collapse: el => { const k = el.dataset.id; ui.collapsed.has(k) ? ui.collapsed.delete(k) : ui.collapsed.add(k); lsSet('eb-collapsed', [...ui.collapsed]); render() },
  collapseAll: () => { const ids = ['_cc', ...S.groups.map(g => g.id)]; const any = ids.some(i => !ui.collapsed.has(i)); ids.forEach(i => any ? ui.collapsed.add(i) : ui.collapsed.delete(i)); lsSet('eb-collapsed', [...ui.collapsed]); render() },
  selCat: el => { const k = el.dataset.id; ui.sel.has(k) ? ui.sel.delete(k) : ui.sel.add(k); ui.focus = null; render(); if (ui.sel.size) openSheet() },
  selGrp: el => { const g = el.dataset.id === '_cc' ? S.accounts.filter(a => isCredit(a) && !a.closed).map(a => ccId(a.id)) : el.dataset.id === '_hidden' ? regularCats().filter(c => c.hidden).map(c => c.id) : S.groups.find(x => x.id === el.dataset.id).cats.filter(c => !c.hidden).map(c => c.id); const on = el.checked; g.forEach(id => on ? ui.sel.add(id) : ui.sel.delete(id)); ui.focus = null; render() },
  selAll: el => { const ids = E.allCats(S, true).filter(c => !c.hidden).map(c => c.id); ui.sel = new Set(el.checked ? ids : []); ui.focus = null; render() },
  clearSel: () => { ui.sel.clear(); render() }, unfocus: () => { ui.focus = null; ui.tEdit = null; closeSheet(); render() },
  pill: el => moveMoney(el.dataset.id), cover: el => moveMoney(el.dataset.id, 'cover'), activity: el => activityDialog(el.dataset.id),
  gotoUnc: () => { ui.quick = 'uncat'; go('acct/all') },
  gotoReview: () => { ui.quick = 'unap'; go('acct/all') },
  assignMenu: () => { const ids = E.allCats(S, true).filter(c => !c.hidden).map(c => c.id); modal(`<h3>Assign ${fmt(L().m[ui.month].rta)}</h3><p class="muted" style="margin:0">Fill your categories automatically, then adjust by hand.</p>${aaBlock(ids)}<div class="btns"><button data-a="closeModal">Close</button></div>`) },
  fixNeg: () => { modal(`<h3>You assigned more than you have</h3><p class="muted" style="margin:0">Take ${fmt(-L().m[ui.month].rta)} back out of categories that have money (lower their Assigned amounts), or record income you've received.</p>${aaBlock(E.allCats(S, true).map(c => c.id), 'Quick fixes')}<div class="btns"><button data-a="closeModal">Close</button></div>`) },
  aa: el => { const ids = el.dataset.ids.split(','), m = ui.month; const r = E.autoAssign(S, L(), m, el.dataset.id, ids, today(), { up: E.upcoming(S, m, today()), cards: cardBals() }); closeModal(); commit(() => { const A2 = (S.assigned[m] ||= {}); for (const id in r) A2[id] = r[id] }, `${AA.find(x => x[0] === el.dataset.id)[1]}: updated ${Object.keys(r).length} categor${Object.keys(r).length === 1 ? 'y' : 'ies'}`) },
  fill: el => { const ids = el.dataset.ids.split(',').filter(Boolean), m = ui.month; const r = E.autoAssign(S, L(), m, 'underfunded', ids, today(), { up: E.upcoming(S, m, today()), cards: cardBals() }); const n = Object.keys(r).length; if (!n) return toast('Nothing to fill: no money left in Ready to Assign'); let v = 0; for (const id in r) v += r[id] - ((S.assigned[m] || {})[id] || 0); commit(() => { const A2 = (S.assigned[m] ||= {}); for (const id in r) A2[id] = r[id] }, n === 1 ? `Filled ${catName(Object.keys(r)[0])} with ${fmt(v)}` : `Filled ${n} categories with ${fmt(v)}`) },
  bulkSnooze: el => { const ids = el.dataset.ids.split(','), m = ui.month, off = ids.every(id => catView(id)?.snooze === m); commit(() => { for (const id of ids) { const o = catObj(id); if (!o) continue; if (off) delete o.snooze; else o.snooze = m } }, off ? `Unsnoozed ${ids.length} targets` : `Snoozed ${ids.length} targets for ${monthName(m)}`) },
  monthNote: () => ask(`Note for ${monthName(ui.month)}`, [{ label: 'Note', name: 'n', type: 'textarea', value: S.monthNotes[ui.month] || '' }], o => commit(() => { if (o.n.trim()) S.monthNotes[ui.month] = o.n.trim(); else delete S.monthNotes[ui.month] })),
  expIncome: () => ask('Expected monthly income', [{ label: 'Take-home pay per month', name: 'v', value: dec(S.settings.expectedIncome || 0), num: 1 }], o => commit(() => S.settings.expectedIncome = Math.max(0, parse(o.v) || 0))),
  addGrp: () => ask('New category group', [{ label: 'Name', name: 'name', req: 1 }], o => commit(() => S.groups.push({ id: uid(), name: o.name.trim(), cats: [] }))),
  addCat: el => ask('New category', [{ label: 'Name', name: 'name', req: 1 }], o => { const id = uid(); commit(() => S.groups.find(g => g.id === el.dataset.id).cats.push({ id, name: o.name.trim() })); ui.focus = id; ui.tEdit = null; render(); openSheet() }),
  editGrp: el => { const g = S.groups.find(x => x.id === el.dataset.id), others = S.groups.filter(x => x !== g);
    modal(`<h3>Edit group</h3><form id="mf" class="tf"><label>Name<input name="name" value="${esc(g.name)}" required></label>${g.cats.length && others.length ? `<label>If deleted, move its categories to<select name="to">${others.map(x => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select></label>` : ''}<div class="btns"><button type="button" class="danger l" id="del">Delete</button><button type="button" id="up">↑</button><button type="button" id="dn">↓</button><button type="button" data-a="closeModal">Cancel</button><button class="pri">Save</button></div></form>`, d => {
      const f = d.querySelector('#mf'); f.onsubmit = e => { e.preventDefault(); closeModal(); commit(() => g.name = f.name.value.trim()) };
      const mv = dir => { closeModal(); commit(() => { const i = S.groups.indexOf(g), j = i + dir; if (j < 0 || j >= S.groups.length) return; S.groups.splice(i, 1); S.groups.splice(j, 0, g) }) };
      d.querySelector('#up').onclick = () => mv(-1); d.querySelector('#dn').onclick = () => mv(1);
      d.querySelector('#del').onclick = () => { if (g.cats.length && !others.length) return toast('Keep at least one group'); const to = f.to?.value; closeModal(); commit(() => { const t = S.groups.find(x => x.id === to); if (t) t.cats.push(...g.cats); S.groups = S.groups.filter(x => x !== g) }, 'Group deleted') };
    }) },
  editTarget: el => { const c = catView(el.dataset.id); const g = E.goalOf(c); ui.tEdit = { id: c.id, g: g ? { ...g } : (c.cc ? { kind: 'payoff', mode: 'full' } : { kind: 'monthly', amount: 0, mode: 'refill', day: 31 }) }; renderInsp() },
  tKind: el => { const k = el.dataset.id, d = ui.tEdit.g; d.kind = k; if (k === 'custom' && !['set', 'fill', 'have'].includes(d.mode)) d.mode = 'set'; if (k !== 'custom' && k !== 'payoff' && !['set', 'refill'].includes(d.mode)) d.mode = k === 'weekly' || k === 'monthly' ? 'refill' : 'set'; if ((k === 'yearly' || k === 'custom') && !d.due) d.due = `${addM(ui.month, k === 'yearly' ? 11 : 5)}-${E.pad(Math.min(28, new Date().getDate()))}`; if (k === 'weekly' && d.wd == null) d.wd = 5; renderInsp() },
  cancelTarget: () => { ui.tEdit = null; renderInsp() },
  saveTarget: () => { const d = ui.tEdit.g, id = ui.tEdit.id; if (d.kind !== 'payoff' && !(d.amount > 0)) return toast('Enter the amount you need'); if ((d.kind === 'yearly' || d.kind === 'custom') && !d.due && d.mode !== 'have') return toast('Pick a date'); const g = { ...d }; delete g.legacy; if (g.kind === 'custom' && g.repeat !== 'none' && g.mode === 'have') g.mode = 'set'; if (!g.start) g.start = ui.month; ui.tEdit = null; commit(() => { const o = catObj(id); o.goal = g; delete o.target }, 'Target saved') },
  delTarget: () => { const id = ui.tEdit.id; ui.tEdit = null; commit(() => { const o = catObj(id); delete o.goal; delete o.target }, 'Target deleted') },
  snooze: el => { const id = el.dataset.id; commit(() => { const o = catObj(id); if (o.snooze === ui.month) delete o.snooze; else o.snooze = ui.month }) },
  moveCat: el => { const id = el.dataset.id, dir = +el.dataset.dir; commit(() => { const g = groupOf(id); const i = g.cats.findIndex(c => c.id === id), j = i + dir; if (j >= 0 && j < g.cats.length) { const [c] = g.cats.splice(i, 1); g.cats.splice(j, 0, c) } else { const gi = S.groups.indexOf(g), ng = S.groups[gi + dir]; if (ng) { const [c] = g.cats.splice(i, 1); dir < 0 ? ng.cats.push(c) : ng.cats.unshift(c) } } }) },
  hideCat: el => { const id = el.dataset.id; commit(() => { const c = catObj(id); c.hidden = !c.hidden }, catObj(el.dataset.id).hidden ? 'Category shown' : 'Category hidden') },
  delCat: el => { const id = el.dataset.id, c = catObj(id); const used = S.txns.some(t => lines(t).some(l => l.catId === id)) || S.scheduled.some(s => lines(s).some(l => l.catId === id));
    ask(`Delete ${c.name}?`, used ? [{ label: 'Move its transactions to', name: 'to', type: 'select', value: 'rta', options: [['rta', 'Ready to Assign'], ...regularCats().filter(x => x.id !== id).map(x => [x.id, x.name])] }] : [{ type: 'html', html: '<p class="muted" style="margin:0">This category has no transactions.</p>' }], o => { ui.focus = null; commit(() => { const re = x => { if (x.catId === id) x.catId = o.to || null; (x.splits || []).forEach(s => { if (s.catId === id) s.catId = o.to || null }) }; S.txns.forEach(re); S.scheduled.forEach(re); const g = groupOf(id); g.cats = g.cats.filter(x => x.id !== id); for (const k in S.assigned) delete S.assigned[k][id] }, 'Category deleted') }, 'Delete') },
  txPop: el => txPop(el.dataset.id, el.dataset.back), txBack: el => activityDialog(el.dataset.id),
  txOpen: el => { const t = S.txns.find(x => x.id === el.dataset.id); if (!t) return; closeModal(); ui.q = ''; ui.quick = 'all'; ui.range = 'all'; ui.limit = Math.max(ui.limit, 100000); ui.acct = t.accountId; ui.txSel.clear(); ui.edit = t.id; ui.editSched = null; go('acct/' + t.accountId) },
  txPopDel: el => { const id = el.dataset.id, back = el.dataset.back, t = S.txns.find(x => x.id === id); if (!t) return; confirmBox('Delete this transaction?', `${esc(t.payee)} · ${fmt(t.amount)} on ${fmtDate(t.date)}. You can undo right after.`, () => { commit(() => { S.txns = S.txns.filter(x => x.id !== id && x.id !== t.transferId) }, 'Deleted'); if (back) activityDialog(back) }, 'Delete') },
  // accounts
  addTx: () => addSheet(), quickAdd: () => addSheet(), atMode: el => atMode(el.dataset.k), atDay: el => { const f = $('#txf.addtx'); if (f) f.date.value = el.dataset.d === 'y' ? E.addDays(today(), -1) : today(); atChips() },
  cancelTx: () => { ui.edit = null; ui.editSched = null; render() },
  editSched: (el, e) => { if (e.target.closest('button')) return; ui.editSched = el.dataset.id; ui.edit = null; render() },
  enterNow: el => { const s = S.scheduled.find(x => x.id === el.dataset.id); commit(() => { const id = 's' + s.id + s.date.replace(/-/g, ''); S.txns.push(...E.materialize(S, s, today(), id + 'n')); s.date = E.nextDate(s.date, s.freq, s.dom); if (!s.date) S.scheduled = S.scheduled.filter(x => x !== s) }, 'Entered') },
  skipSched: el => { const s = S.scheduled.find(x => x.id === el.dataset.id); commit(() => { s.date = E.nextDate(s.date, s.freq, s.dom); if (!s.date) S.scheduled = S.scheduled.filter(x => x !== s) }, 'Skipped') },
  delTx: () => { const f = $('#txf'), id = f.dataset.id; if (f.dataset.sched) { commit(() => { S.scheduled = S.scheduled.filter(x => x.id !== id); ui.editSched = null }, 'Scheduled transaction deleted'); return } commit(() => { const t = S.txns.find(x => x.id === id); S.txns = S.txns.filter(x => x.id !== id && x.id !== t?.transferId); ui.edit = null }, 'Deleted') },
  addSplit: () => { const t = $('#splitT'); $('#splits').insertBefore(t.content.cloneNode(true), $('#splits .btns')); splitLeft() },
  rmSplit: el => { el.closest('.srow2').remove(); splitLeft() },
  txSel: el => { const k = el.dataset.id; ui.txSel.has(k) ? ui.txSel.delete(k) : ui.txSel.add(k); render() },
  txSelAll: el => { if (el.checked) $$('tr.tx').forEach(r => ui.txSel.add(r.dataset.tx)); else ui.txSel.clear(); render() },
  bNone: () => { ui.txSel.clear(); render() },
  bApprove: () => bulk(t => { t.approved = true; delete t.review }, 'Approved'), bClear: () => bulk(t => { if (t.cleared !== 'r') t.cleared = 'c' }, 'Marked cleared'), bUnclear: () => bulk(t => { if (t.cleared !== 'r') t.cleared = 'u' }, 'Marked uncleared'),
  bDelete: () => { const n = ui.txSel.size; confirmBox(`Delete ${n} transaction${n > 1 ? 's' : ''}?`, 'You can undo this right after.', () => { commit(() => { const ids = new Set(ui.txSel); S.txns.filter(t => ids.has(t.id) && t.transferId).forEach(t => ids.add(t.transferId)); S.txns = S.txns.filter(t => !ids.has(t.id)); ui.txSel.clear() }, 'Deleted') }, 'Delete') },
  approve: el => commit(() => { const t = S.txns.find(t => t.id === el.dataset.id); t.approved = true; delete t.review }),
  autoCatAll: () => A.recheck(),
  addCatRule: () => { const m = $('#crMatch').value.trim(), c = $('#crCat').value, mn = $('#crMin').value.replace(/[$,\s]/g, ''), mx = $('#crMax').value.replace(/[$,\s]/g, ''); if (!m || !c) return toast('Fill in the text and pick a category'); if ((mn && isNaN(+mn)) || (mx && isNaN(+mx))) return toast('Check the amounts');
    const r = { match: m }; if (c.startsWith('acct:')) r.transferAcct = c.slice(5); else r.catId = c; if (c === 'rta') r.dir = 'in'; if (mn) r.min = +mn; if (mx) r.max = +mx;
    commit(() => { S.catRules.unshift(r); recheck() }, 'Rule added and applied to transactions waiting for review') },
  importRules: () => $('#rulesInput').click(),
  bankSync: () => plLinked().length ? plSync() : sfSync(),
  plSync: () => plSync(), plConnect: () => plConnect(), pushOn, pushOff,
  pushTest: async () => { try { await plCall('/push/test', { endpoint: lsGet('otto-push', null)?.endpoint }); toast('Test sent. It should pop up in a few seconds.') } catch (e) { toast(e.message || 'Test failed') } }, plFix: el => { closeModal(); plConnect(el.dataset.id) },
  plSaveUrl: () => { const v = ($('#plUrl')?.value || '').trim(); if (v && !/^https:\/\/[^\s/]+/.test(v)) return toast('The address should start with https://'); plSave(p => { if (v) p.url = v.replace(/\/+$/, ''); else delete p.url }, v ? 'Plaid helper address saved' : 'Plaid helper address removed') },
  plRemove: el => { const it = (S.plaid?.items || []).find(x => x.id === el.dataset.id); if (!it) return; confirmBox(`Remove ${esc(it.org || 'this bank')}?`, 'OTTO stops pulling from this bank through Plaid. Everything already imported stays.', async () => { try { await plCall('/remove', { tok: it.tok }) } catch (e) { } plSave(p => { p.items = p.items.filter(x => x !== it && x.id !== it.id); for (const k in p.links) if (k.startsWith('pl|' + it.id + '|')) delete p.links[k] }, 'Bank removed') }, 'Remove') },
  sfConnect, sfRefresh, sfSync, sfDisconnect: () => confirmBox('Disconnect SimpleFIN?', 'The app stops pulling transactions from your bank. Everything already imported stays. To fully revoke access, also remove this app in SimpleFIN Bridge.', () => commit(() => { delete S.sfin }, 'SimpleFIN disconnected'), 'Disconnect'),
  clearRules: () => confirmBox('Remove all category rules?', 'Your categories and transactions stay as they are. You can undo right after.', () => commit(() => { S.catRules = [] }, 'Rules removed'), 'Remove all'),
  delCatRule: el => commit(() => S.catRules.splice(+el.dataset.id, 1)),
  approveAll: () => commit(() => S.txns.forEach(t => { if (t.approved === false && (ui.acct === 'all' || t.accountId === ui.acct)) { t.approved = true; delete t.review } }), 'All accepted'),
  recheck: () => { let r; commit(() => { r = recheck() }); toast(`${r.ok} sorted automatically, ${r.flagged} still need${r.flagged === 1 ? 's' : ''} you`); ui.quick = r.flagged ? 'unap' : 'all'; render() },
  clr: el => { const t = S.txns.find(x => x.id === el.dataset.id); if (t.cleared === 'r') return confirmBox('Unlock reconciled transaction?', 'This transaction was reconciled. Changing it may make your balance disagree with your bank.', () => commit(() => t.cleared = 'c'), 'Unlock', false); commit(() => t.cleared = t.cleared === 'c' ? 'u' : 'c') },
  flagCycle: el => commit(() => { const t = S.txns.find(x => x.id === el.dataset.id); const i = FLAGS.indexOf(t.flag); t.flag = i === FLAGS.length - 1 ? '' : FLAGS[i + 1] }),
  quick: el => { ui.quick = el.dataset.id; ui.limit = 200; render() }, moreTx: () => { ui.limit += 300; render() },
  reconcile, importFile: () => $('#impInput').click(),
  recNow: () => { const a = acct(ui.acct); if (!a) return; const bank = plBank(a.id), cl = E.balances(S)[a.id].cleared; if (bank != null && bank === cl) return commit(() => { for (const t of S.txns) if (t.accountId === a.id && t.cleared === 'c') t.cleared = 'r'; acct(a.id).lastReconciled = today() }, 'Reconciled 🔒 matches the bank'); reconcile(bank == null ? null : bank) },
  // reflect
  loanAdd: el => { const id = uid(); commit(() => { (S.settings.loans ||= []).push({ id, name: el.dataset.name || 'New loan', balance: 0, apr: null, payment: +el.dataset.pay || 0, extra: 0, ...(el.dataset.id ? { from: el.dataset.id } : {}) }) }); setTimeout(() => $(`[data-loan="${id}"][data-k="balance"]`)?.focus(), 50) },
  loanDel: el => { const l = (S.settings.loans || []).find(x => x.id === el.dataset.id); if (!l) return; confirmBox(`Remove ${esc(l.name)}?`, 'Only the planner entry is removed; nothing else changes.', () => commit(() => { S.settings.loans = S.settings.loans.filter(x => x !== l && x.id !== l.id) }, 'Loan removed'), 'Remove') },
  notBill: el => commit(() => { const s = S.settings; s.notBills = [...new Set([...(s.notBills || []), el.dataset.id])] }, 'Hidden from Bills & Subscriptions'),
  unhideBill: el => commit(() => { S.settings.notBills = (S.settings.notBills || []).filter(k => k !== el.dataset.id) }, 'Shown again'),
  showHiddenBills: () => { ui.billsHidden = !ui.billsHidden; render() },
  billTx: el => { ui.q = el.dataset.id; ui.quick = 'all'; ui.range = 'all'; go('acct/all') },
  rCatSet: el => { ui.rCat = el.dataset.id || 'all'; render(); scrollTo(0, 0); $('#main').scrollTop = 0 },
  rOpen: el => { ui.rOpen = ui.rOpen === el.dataset.id ? null : el.dataset.id; render() },
  // settings
  signout: () => signOut(auth),
  renamePayee: el => { const p = el.dataset.id; ask('Rename payee', [{ label: 'New name', name: 'n', value: p, req: 1 }], o => commit(() => S.txns.forEach(t => { if (t.payee === p && !t.transferAcct) t.payee = o.n.trim() }), 'Payee renamed')) },
  addRule: () => { const m = $('#ruleMatch').value.trim(), t = $('#ruleTo').value.trim(); if (!m || !t) return toast('Fill in both boxes'); commit(() => S.payeeRules.push({ match: m, to: t }), 'Rule added') },
  delRule: el => commit(() => S.payeeRules.splice(+el.dataset.id, 1)),
  exportJson: () => download(`otto-backup-${today()}.json`, JSON.stringify(S, (k, v) => k === 'access' || k === 'tok' ? undefined : v), 'application/json'),
  exportCsv: () => { const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`; const rows = [['Account', 'Date', 'Payee', 'Category Group', 'Category', 'Memo', 'Outflow', 'Inflow', 'Cleared', 'Flag']]; for (const t of [...S.txns].sort((a, b) => a.date < b.date ? -1 : 1)) for (const l of lines(t)) rows.push([acct(t.accountId)?.name, t.date, t.payee, groupOf(l.catId)?.name || '', catName(l.catId), l.memo || t.memo, l.amount < 0 ? dec(-l.amount) : '', l.amount > 0 ? dec(l.amount) : '', t.cleared === 'r' ? 'Reconciled' : t.cleared === 'c' ? 'Cleared' : 'Uncleared', t.flag || '']); download(`otto-transactions-${today()}.csv`, rows.map(r => r.map(q).join(',')).join('\n'), 'text/csv') },
  importJson: () => $('#jsonInput').click(),
  fresh: () => confirmBox('Fresh start?', 'This removes all accounts, transactions and assigned amounts but keeps your categories and targets. You can undo right after.', () => { commit(() => { S = normalize({ accounts: [{ id: uid(), name: 'Checking', type: 'Checking' }], groups: S.groups, assigned: {}, txns: [], flagNames: S.flagNames, payeeRules: S.payeeRules, settings: S.settings, ...(S.sfin?.access ? { sfin: { access: S.sfin.access, accts: S.sfin.accts || [], links: {}, last: {} } } : {}) }) }, 'Fresh start — add your accounts'); go('plan') }, 'Start fresh'),
  loadSample: () => confirmBox('Load sample data?', 'This replaces everything with a sample budget so you can try features. You can undo right after.', () => { commit(() => { S = normalize(sample()) }, 'Sample data loaded'); go('plan') }, 'Load sample'),
};
function splitLeft() { const f = $('#txf'); if (!f) return; const tot = (parse(f.in.value) || 0) - (parse(f.out.value) || 0); const sum = [...f.querySelectorAll('#splits .srow2')].reduce((s, r) => s + (parse(r.querySelector('[data-s=in]').value) || 0) - (parse(r.querySelector('[data-s=out]').value) || 0), 0); const el = $('#splitLeft'); if (el) el.textContent = sum === tot ? 'Splits add up ✓' : `Remaining to split: ${fmt(tot - sum)}` }
function bulk(fn, msg) { commit(() => { for (const t of S.txns) if (ui.txSel.has(t.id)) fn(t); ui.txSel.clear() }, msg) }
function download(name, text, type) { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000) }

document.addEventListener('click', e => {
  const el = e.target.closest('[data-a]');
  if (el && A[el.dataset.a]) { if (el.tagName !== 'INPUT') e.preventDefault(); A[el.dataset.a](el, e); return }
  const row = e.target.closest('tr.cat');
  if (row && !e.target.closest('input,button')) { const id = row.dataset.cat; ui.sel.clear(); ui.tEdit = null; ui.focus = ui.focus === id ? null : id; render(); if (ui.focus) openSheet(); return }
  const tx = e.target.closest('tr.tx');
  if (tx && Date.now() - swipeAt < 500) return;
  if (tx && !e.target.closest('input,button')) { ui.edit = tx.dataset.tx; ui.editSched = null; render() }
});
$('#ov').addEventListener('mousedown', e => { if (e.target.id === 'ov') closeModal() });
document.addEventListener('change', e => {
  const t = e.target;
  if (t.dataset.asg) { const v = parse(t.value); if (isNaN(v)) { t.value = dec(cell(L(), ui.month, t.dataset.asg).assigned); return toast('Enter a number') } const id = t.dataset.asg; if (v === cell(L(), ui.month, id).assigned) { t.value = dec(v); return } commit(() => { (S.assigned[ui.month] ||= {})[id] = v }); return }
  if (t.dataset.g) { const d = ui.tEdit.g, k = t.dataset.g; d[k] = k === 'amount' ? Math.max(0, parse(t.value) || 0) : ['wd', 'day', 'every'].includes(k) ? +t.value : t.value; if (k === 'repeat' || (k === 'mode' && d.kind === 'payoff')) renderInsp(); return }
  if (t.dataset.note) { const id = t.dataset.note; commit(() => { catObj(id).note = t.value }); return }
  if (t.dataset.sflink != null) { sfLink(t.dataset.sflink, t.value); return }
  if (t.dataset.pllink != null) { const k = t.dataset.pllink, v = t.value; plSave(p => { if (v) p.links[k] = v; else delete p.links[k] }); return }
  if (t.dataset.cfield) { const id = ui.focus; if (t.dataset.cfield === 'name') { if (t.value.trim()) commit(() => catObj(id).name = t.value.trim()) } else commit(() => { const g = groupOf(id), ng = S.groups.find(x => x.id === t.value); if (ng && ng !== g) { const c = catObj(id); g.cats = g.cats.filter(x => x !== c); ng.cats.push(c) } }); return }
  if (t.dataset.loan) { const l = (S.settings.loans || []).find(x => x.id === t.dataset.loan), k = t.dataset.k; if (!l) return; let v = t.value.trim(); if (k === 'name') { if (!v) return; commit(() => { l.name = v }); return } if (k === 'apr') { v = v.replace('%', ''); const n = v === '' ? null : +v; if (n != null && (isNaN(n) || n < 0 || n > 100)) return toast('Enter the rate as a percent, like 6.5'); commit(() => { l.apr = n }); return } const c = v === '' ? 0 : parse(v); if (isNaN(c) || c < 0) return toast('Enter an amount'); commit(() => { l[k] = c }); return }
  if (t.dataset.flagname) { commit(() => { if (t.value.trim()) S.flagNames[t.dataset.flagname] = t.value.trim(); else delete S.flagNames[t.dataset.flagname] }); return }
  const c = t.dataset.c;
  if (c === 'range') { ui.range = t.value; render() }
  else if (c === 'rrange') { ui.rrange = t.value; render() }
  else if (c === 'rCat') { ui.rCat = t.value; render() }
  else if (c === 'ivxCol') { ui.ivxCol = t.value; render() }
  else if (c === 'theme') { lsSet('eb-theme', t.value); try { localStorage.setItem('eb-theme', t.value) } catch (e) { } document.documentElement.dataset.theme = t.value === 'auto' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : t.value }
  else if (c === 'bars') commit(() => S.settings.bars = t.checked);
  else if (c === 'autoApprove') commit(() => S.settings.autoApprove = t.checked);
  else if (c === 'bCat' && t.value) bulk(x => { if (!(x.transferAcct && onBudget(acct(x.transferAcct)))) { x.catId = t.value; delete x.splits; delete x.autoCat; delete x.review; x.approved = true } }, 'Categorized');
  else if (c === 'bFlag' && t.value) bulk(x => x.flag = t.value === 'none' ? '' : t.value, 'Flag updated');
  else if (c === 'bMove' && t.value) bulk(x => { if (!x.transferAcct) x.accountId = t.value }, 'Moved');
  else if (c === 'bXfer' && t.value) { const to = t.value, n = S.txns.filter(x => ui.txSel.has(x.id) && !x.transferAcct && x.accountId !== to).length; if (!n) { t.value = ''; return toast('Pick transactions from a different account') } commit(() => { const list = S.txns.filter(x => ui.txSel.has(x.id) && !x.transferAcct && x.accountId !== to); list.forEach(x => { x._xfer = to; x.approved = true; delete x.review; delete x.autoCat; delete x.splits; if (x.catId === 'split') x.catId = null }); linkTransfers(list); ui.txSel.clear() }, `${n} transaction${n > 1 ? 's' : ''} changed to transfers to ${acct(to).name}`) }
  if (t.id === 'impInput' && t.files[0]) { importFile(t.files[0]); t.value = '' }
  if (t.id === 'rulesInput' && t.files[0]) { const file = t.files[0]; t.value = ''; file.text().then(txt => { let pack; try { pack = JSON.parse(txt) } catch { return toast('That file is not valid JSON') } if (pack.kind !== 'envelope-rules') return toast('That is not a rules file');
    let res, rv; try { commit(() => { res = applyRulePack(S, pack, uid); rv = recheck() }) } catch (e) { return toast(e.message) }
    toast(`Added ${res.nRules} rules and ${res.nRen} renames${res.made.length ? `, ${res.made.length} new categories` : ''}${rv.ok + rv.flagged ? `. ${rv.ok} waiting transactions sorted, ${rv.flagged} still need review` : ''}`) }) }
  if (t.id === 'jsonInput' && t.files[0]) { t.files[0].text().then(x => { try { const o = JSON.parse(x); if (!o.groups || !o.txns || !o.accounts) throw 0; confirmBox('Restore this backup?', `It has ${o.accounts.length} accounts and ${o.txns.length} transactions, and replaces your current budget. You can undo right after.`, () => commit(() => { const keep = S.sfin, keepPl = S.plaid; S = normalize(o); if (keep?.access && !S.sfin?.access) S.sfin = { ...(S.sfin || {}), access: keep.access }; if (keepPl?.items?.length && !(S.plaid?.items || []).some(x => x.tok)) S.plaid = keepPl }, 'Backup restored'), 'Restore') } catch (err) { toast('That backup could not be read') } }); t.value = '' }
  if (t.name === 'xfer' && t.closest('#txf')) { const f = t.closest('#txf'), o = acct(t.value), from = acct(f.acc.value); const noCat = o && from && onBudget(o) === onBudget(from); f.cat.disabled = !!noCat; if (noCat) f.cat.value = ''; if (o) f.payee.value = 'Transfer : ' + o.name; else if (/^Transfer\s*:/i.test(f.payee.value)) f.payee.value = '' }
  if (t.name === 'cat' && t.closest('#txf')) { $('#splits').hidden = t.value !== 'split'; if (t.value === 'split') splitLeft() }
  if (t.name === 'payee' && t.closest('#txf')) { const f = t.closest('#txf'); const sg = makeSuggester(S)(t.value.trim()); const mem = sg && sg.catId; if (mem && !f.cat.value && f.cat.querySelector(`option[value="${mem}"]`)) f.cat.value = mem }
});
document.addEventListener('input', e => {
  const t = e.target;
  if (t.dataset.q) { ui.q = t.value; clearTimeout(A.qh); A.qh = setTimeout(() => { const pos = t.selectionStart; render(); const s = $('#search'); if (s) { s.focus(); s.setSelectionRange(pos, pos) } }, 200) }
  if (t.closest && t.closest('#splits') || (t.closest && t.closest('#txf') && (t.name === 'in' || t.name === 'out'))) splitLeft();
});
document.addEventListener('toggle', e => { const d = e.target; if (!d.dataset || !d.dataset.sec) return; d.open ? ui.open.add(d.dataset.sec) : ui.open.delete(d.dataset.sec); lsSet('eb-open', [...ui.open]) }, true);
document.addEventListener('submit', e => { if (e.target.id === 'txf') { e.preventDefault(); const again = e.submitter && e.submitter.name === 'again'; if (e.target.classList.contains('addtx')) atSubmit(e.target, again); else saveTx(e.target, again) } });
document.addEventListener('focusin', e => { if (e.target.dataset?.asg) e.target.select() });
document.addEventListener('keydown', e => {
  const t = e.target, typing = /INPUT|TEXTAREA|SELECT/.test(t.tagName);
  if (t.dataset?.asg && e.key === 'Enter') { e.preventDefault(); const all = $$('[data-asg]'), i = all.indexOf(t); t.blur(); setTimeout(() => { const n = $$('[data-asg]')[i + 1]; n?.focus(); n?.select() }, 0); return }
  if (e.key === 'Escape') { if ($('#ov').classList.contains('on')) return closeModal(); if (ui.edit || ui.editSched) { ui.edit = ui.editSched = null; render(); return } if (ui.tEdit) { ui.tEdit = null; renderInsp(); return } closeSheet() }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !typing) { e.preventDefault(); e.shiftKey ? doRedo() : doUndo(); return }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y' && !typing) { e.preventDefault(); doRedo(); return }
  if (typing || e.ctrlKey || e.metaKey || e.altKey || $('#ov').classList.contains('on')) return;
  if (e.key === '/' && ui.route === 'acct') { e.preventDefault(); $('#search')?.focus() }
  if (e.key.toLowerCase() === 'n' && ui.route === 'acct') { e.preventDefault(); A.addTx() }
  if (e.key === '[' && ui.route === 'plan') A.prevM(); if (e.key === ']' && ui.route === 'plan') A.nextM();
});
matchMedia('(max-width:760px)').addEventListener?.('change', () => { if (ui.route === 'reflect' && (ui.reflect === 'ivx' || ui.reflect === 'networth')) render() });
// phones: swipe a transaction right to approve it, left to open it in a window (category, memo, amount...)
let swipe = null, swipeAt = 0;
document.addEventListener('touchstart', e => { const row = e.target.closest?.('tr.tx'); if (!row || e.touches.length !== 1 || e.target.closest('input,button,select,textarea')) { swipe = null; return } swipe = { row, x: e.touches[0].clientX, y: e.touches[0].clientY, dx: 0, lock: null } }, { passive: true });
document.addEventListener('touchmove', e => {
  if (!swipe) return; const t = e.touches[0], dx = t.clientX - swipe.x, dy = t.clientY - swipe.y;
  if (swipe.lock == null && (Math.abs(dx) > 12 || Math.abs(dy) > 12)) swipe.lock = Math.abs(dx) > Math.abs(dy) * 1.4 ? 'x' : 'y';
  if (swipe.lock !== 'x') return;
  swipe.dx = Math.max(-140, Math.min(140, dx)); swipe.row.style.transform = `translateX(${swipe.dx}px)`;
  swipe.row.classList.toggle('swr', swipe.dx > 80); swipe.row.classList.toggle('swl', swipe.dx < -80);
}, { passive: true });
document.addEventListener('touchend', () => {
  if (!swipe) return; const { row, dx, lock } = swipe; swipe = null;
  row.style.transition = 'transform .18s'; row.style.transform = ''; setTimeout(() => { row.style.transition = '' }, 200); row.classList.remove('swr', 'swl');
  if (lock !== 'x') return; swipeAt = Date.now(); const id = row.dataset.tx, t = S.txns.find(x => x.id === id); if (!t) return;
  if (dx > 80) { if (t.approved === false) commit(() => { const x = S.txns.find(y => y.id === id); x.approved = true; delete x.review }, `Approved ${t.payee}`); else toast('Already approved') }
  else if (dx < -80) txPop(id);
});
document.addEventListener('touchcancel', () => { if (swipe) { swipe.row.style.transform = ''; swipe.row.classList.remove('swr', 'swl'); swipe = null } });
document.head.insertAdjacentHTML('beforeend', `<style>tr.tx{will-change:transform}tr.tx.swr td{background:rgba(31,71,51,.16)!important}tr.tx.swl td{background:rgba(210,174,92,.3)!important}.swhint{display:none}@media(max-width:760px){.swhint{display:inline}}</style>`);
// phones: pull down from the top of the screen to refresh (reloads OTTO and checks the bank right away)
let pull = null;
const pullEl = () => document.getElementById('ptr') || document.body.appendChild(Object.assign(document.createElement('div'), { id: 'ptr', innerHTML: '<span>$</span>' }));
document.addEventListener('touchstart', e => { pull = null; if (e.touches.length !== 1 || window.scrollY > 0 || $('#ov')?.classList.contains('on') || $('#app')?.classList.contains('inspopen') || e.target.closest('.insp') || e.target.closest('input,select,textarea,.chart,.scard .list,[style*="overflow:auto"]')) return; pull = { y: e.touches[0].clientY, x: e.touches[0].clientX, d: 0 } }, { passive: true });
document.addEventListener('touchmove', e => {
  if (!pull) return; const dy = e.touches[0].clientY - pull.y, dx = Math.abs(e.touches[0].clientX - pull.x);
  if (window.scrollY > 0 || dy < 0 || dx > dy) { pullEl().style.cssText = ''; pull = null; return }
  pull.d = Math.min(120, dy * 0.5); const el = pullEl(); el.style.transform = `translate(-50%, ${pull.d - 50}px) rotateY(${pull.d * 4}deg)`; el.style.opacity = Math.min(1, pull.d / 60); el.classList.toggle('go', pull.d >= 70);
}, { passive: true });
document.addEventListener('touchend', () => {
  if (!pull) return; const go = pull.d >= 70; pull = null; const el = pullEl();
  if (!go) { el.style.cssText = ''; el.classList.remove('go'); return }
  el.classList.add('spin'); el.style.transform = 'translate(-50%, 20px)';
  try { sessionStorage.setItem('otto-pull', '1') } catch (e) { }
  setTimeout(() => location.reload(), 250);
});
document.head.insertAdjacentHTML('beforeend', `<style>#ptr{position:fixed;top:calc(env(safe-area-inset-top) + 8px);left:50%;transform:translate(-50%,-60px);width:42px;height:42px;border-radius:50%;background:radial-gradient(circle at 35% 30%,#f7e2a3 0%,#e2c26f 35%,#c99a3a 70%,#a8792a 100%);border:2px solid #b8893a;box-shadow:inset 0 0 0 3px rgba(255,240,190,.55),inset 0 -3px 5px rgba(120,80,20,.35),0 3px 10px rgba(0,0,0,.25);display:grid;place-items:center;z-index:60;opacity:0;pointer-events:none}#ptr span{color:#7a5416;font:800 21px/1 Georgia,serif;text-shadow:0 1px 0 rgba(255,240,190,.8)}#ptr.go{box-shadow:inset 0 0 0 3px rgba(255,240,190,.7),inset 0 -3px 5px rgba(120,80,20,.35),0 0 14px rgba(210,174,92,.9)}#ptr.spin{animation:ptrs .8s linear infinite}@keyframes ptrs{from{transform:translate(-50%,20px) rotateY(0)}to{transform:translate(-50%,20px) rotateY(360deg)}}</style>`);
// chart tooltips
document.addEventListener('mousemove', e => { const el = e.target.closest?.('[data-tip]'), tip = $('#tip'); if (!el) { tip.style.display = 'none'; return } tip.textContent = el.dataset.tip; tip.style.display = 'block'; const x = Math.min(innerWidth - tip.offsetWidth - 8, e.clientX + 14); tip.style.left = x + 'px'; tip.style.top = (e.clientY + 14) + 'px' });

// ---------- sample data ----------
function sample() {
  const groups = [['Bills', [['Rent / Mortgage', 180000, 1], ['Electric', 12000, 15], ['Internet', 7000, 6], ['Phone', 6000, 8], ['Insurance', 15000, 9]]], ['Needs', [['Groceries', 60000], ['Gas & Transit', 20000], ['Medical', 5000]]], ['Wants', [['Dining Out', 25000], ['Entertainment', 8000], ['Shopping', 15000], ['Subscriptions', 4000]]], ['Savings goals', [['Emergency Fund', 0], ['Vacation', 0], ['Holiday Gifts', 0]]]]
    .map(([name, cs]) => ({ id: uid(), name, cats: cs.map(([n, t, day]) => ({ id: uid(), name: n, ...(t ? { goal: { kind: 'monthly', amount: t, mode: name === 'Bills' ? 'set' : 'refill', day: day || 31 } } : {}) })) }));
  const cat = {}; groups.forEach(g => g.cats.forEach(c => cat[c.name] = c.id));
  const n = today(), cur = ymOf(n), prev = addM(cur, -1), p2 = addM(cur, -2);
  const byName = n2 => groups.flatMap(g => g.cats).find(c => c.name === n2);
  byName('Emergency Fund').goal = { kind: 'custom', amount: 1000000, mode: 'have', start: p2 };
  byName('Vacation').goal = { kind: 'custom', amount: 240000, mode: 'set', due: `${addM(cur, 7)}-15`, start: p2 };
  byName('Holiday Gifts').goal = { kind: 'yearly', amount: 60000, mode: 'set', due: `${cur.slice(0, 4)}-12-15`, start: `${cur.slice(0, 4)}-01` };
  const chk = uid(), sav = uid(), visa = uid(), car = uid();
  const accounts = [{ id: chk, name: 'Checking', type: 'Checking' }, { id: sav, name: 'Savings', type: 'Savings' }, { id: visa, name: 'Visa', type: 'Credit Card' }, { id: car, name: 'Car Loan', type: 'Liability' }];
  const day = (ym, d) => `${ym}-${E.pad(Math.min(d, E.lastDay(ym)))}`;
  const txns = []; const T = (date, acc, payee, c, amt, memo = '', extra = {}) => { if (date > n) return; txns.push({ id: uid(), date, accountId: acc, payee, catId: c === 'rta' ? 'rta' : c ? cat[c] : null, memo, amount: Math.round(amt * 100), cleared: date < addM(cur, 0) + '-01' ? 'r' : 'c', approved: true, flag: '', ...extra }) };
  T(day(p2, 1), chk, 'Starting balance', 'rta', 2400); T(day(p2, 1), sav, 'Starting balance', 'rta', 8000); T(day(p2, 1), visa, 'Starting balance', null, -350); T(day(p2, 1), car, 'Starting balance', null, -14200);
  for (const ym of [p2, prev, cur]) {
    T(day(ym, 1), chk, 'Employer payroll', 'rta', 2850); T(day(ym, 15), chk, 'Employer payroll', 'rta', 2850);
    T(day(ym, 1), chk, 'Maple Street Apartments', 'Rent / Mortgage', -1800); T(day(ym, 4), chk, 'City Power', 'Electric', -(98 + (ym === cur ? 6 : 31)));
    T(day(ym, 6), visa, 'FiberNet', 'Internet', -70); T(day(ym, 8), visa, 'Mobile carrier', 'Phone', -58.4); T(day(ym, 9), chk, 'Auto insurance', 'Insurance', -150);
    T(day(ym, 3), visa, 'Green Market', 'Groceries', -142.36); T(day(ym, 10), chk, 'Green Market', 'Groceries', -118.9); T(day(ym, 17), visa, 'Corner Co-op', 'Groceries', -96.15);
    T(day(ym, 7), visa, 'Shell', 'Gas & Transit', -48.2); T(day(ym, 19), chk, 'Transit card', 'Gas & Transit', -40);
    T(day(ym, 5), visa, 'Taqueria Sol', 'Dining Out', -38.75); T(day(ym, 12), visa, 'Noodle Bar', 'Dining Out', -62.1); T(day(ym, 21), visa, 'Café Luna', 'Dining Out', ym === prev ? -184.4 : -24.5, ym === prev ? 'Team dinner' : '');
    T(day(ym, 2), visa, 'Streaming service', 'Subscriptions', -15.99); T(day(ym, 2), visa, 'Music service', 'Subscriptions', -10.99);
    T(day(ym, 14), visa, 'Cinema', 'Entertainment', -32); T(day(ym, 16), visa, 'Bookshop', 'Shopping', -44.85);
    const pay = uid(), pay2 = uid(); T(day(ym, 25), chk, 'Transfer : Visa', null, -600, '', { id: pay, transferAcct: visa, transferId: pay2 }); T(day(ym, 25), visa, 'Transfer : Checking', null, 600, '', { id: pay2, transferAcct: chk, transferId: pay });
    if (day(ym, 20) <= n) { const lp = uid(), lp2 = uid(); T(day(ym, 20), chk, 'Transfer : Car Loan', null, -320, '', { id: lp, transferAcct: car, transferId: lp2 }); T(day(ym, 20), car, 'Transfer : Checking', null, 320, '', { id: lp2, transferAcct: chk, transferId: lp }) }
  }
  // car loan payment needs a category: add one
  groups[0].cats.push({ id: 'carpay', name: 'Car Payment', goal: { kind: 'monthly', amount: 32000, mode: 'set', day: 20 } }); cat['Car Payment'] = 'carpay';
  txns.forEach(t => { if (t.accountId === chk && t.transferAcct === car) t.catId = 'carpay' });
  T(day(prev, 24), chk, 'Pharmacy', 'Medical', -22.4); T(day(cur, 1), visa, 'Department store', 'Holiday Gifts', -86.3);
  txns.push({ id: uid(), date: n, accountId: chk, payee: 'AMZN MKTP US*2K4', catId: null, memo: '', amount: -2799, cleared: 'c', approved: false, flag: '', importId: 'h:sample' });
  const assigned = {}; const all = groups.flatMap(g => g.cats);
  for (const ym of [p2, prev, cur]) { assigned[ym] = {}; for (const c of all) { const g = c.goal; if (!g) continue; assigned[ym][c.id] = g.kind === 'monthly' ? g.amount : g.kind === 'custom' && g.mode === 'have' ? 50000 : g.kind === 'custom' ? 30000 : 5000 } }
  assigned[p2][ccId(visa)] = 35000;
  delete assigned[cur][cat['Dining Out']]; delete assigned[cur][cat['Shopping']];
  const scheduled = [{ id: uid(), date: day(addM(cur, 1), 1), freq: 'monthly', dom: 1, accountId: chk, payee: 'Maple Street Apartments', catId: cat['Rent / Mortgage'], memo: '', amount: -180000, flag: '' }, { id: uid(), date: `${cur}-${E.pad(Math.min(E.lastDay(cur), +n.slice(8) + 3))}`, freq: 'monthly', dom: Math.min(28, +n.slice(8) + 3), accountId: visa, payee: 'Gym', catId: cat['Entertainment'], memo: '', amount: -4500, flag: '' }];
  return { accounts, groups, assigned, txns, scheduled, sample: true, monthNotes: {}, ccMeta: {}, payeeRules: [{ match: 'AMZN', to: 'Amazon' }], flagNames: { green: 'Reimbursable' }, moves: [], settings: { expectedIncome: 570000 } };
}

// ---------- auth & data ----------
function defaults() { const d = sample(); d.groups.forEach(g => g.cats.forEach(c => { delete c.goal })); return { accounts: [{ id: uid(), name: 'Checking', type: 'Checking' }], groups: d.groups.map(g => ({ ...g, cats: g.cats.filter(c => c.id !== 'carpay') })), assigned: {}, sample: false, scheduled: [], monthNotes: {}, ccMeta: {}, payeeRules: [], flagNames: {}, moves: [], settings: {} } }
function stop() { unsubs.forEach(f => f()); unsubs = []; gotMeta = gotTx = false; S = null; lastSig = ''; undo.length = 0; redo.length = 0 }
const gate = (on, msg) => { $('#gate').classList.toggle('on', on); if (msg) $('#gateMsg').textContent = msg };
const failed = e => { console.error(e); if (e.code === 'permission-denied') { gate(true, "This Google account doesn't have access to this budget. Sign out and use your own account."); $('#signin').textContent = 'Use a different account'; $('#signin').dataset.out = '1' } else setSync('Sync problem: ' + (e.code || e.message), 'err') };
let dueChecked = false;
function afterLoad() {
  if (!gotMeta || !gotTx) return;
  normalize(S);
  if (!dueChecked) { dueChecked = true; const before = clone(S); if (E.enterDue(S, today())) { ver++; persist(before) } setTimeout(() => { if (/[?&]oauth_state_id=/.test(location.search)) plResume(); else plSync(true) }, 0) }
  ver++; sched();
}
onAuthStateChanged(auth, u => {
  stop(); user = u; dueChecked = false;
  if (!u) { gate(true); $('#main').innerHTML = ''; setSync('Signed out'); return }
  gate(false); setSync('Loading…'); readRoute();
  metaRef = doc(fdb, 'users', u.uid, 'budget', 'meta'); txCol = collection(fdb, 'users', u.uid, 'txns');
  S = normalize({ accounts: [], groups: [], assigned: {}, txns: [] });
  unsubs.push(onSnapshot(metaRef, snap => {
    if (snap.exists()) { const d = snap.data(); const tx = S.txns; S = normalize({ ...d, txns: tx }); gotMeta = true }
    else if (!snap.metadata.fromCache) { const d = defaults(); const tx = S.txns; S = normalize({ ...d, txns: tx }); gotMeta = true; const wb = writeBatch(fdb); wb.set(metaRef, clone(d)); pending++; wb.commit().then(() => { pending--; syncLabel() }, failed) }
    afterLoad(); syncLabel();
  }, failed));
  unsubs.push(onSnapshot(txCol, qs => { S.txns = qs.docs.map(d => ({ id: d.id, ...d.data() })); gotTx = true; afterLoad(); syncLabel() }, failed));
});
getRedirectResult(auth).catch(e => gate(true, 'Sign-in failed: ' + (e.code || e.message)));
$('#signin').addEventListener('click', async () => {
  if ($('#signin').dataset.out) { delete $('#signin').dataset.out; $('#signin').textContent = 'Sign in with Google'; await signOut(auth); return }
  const p = new GoogleAuthProvider(); p.setCustomParameters({ prompt: 'select_account' });
  try { await signInWithPopup(auth, p) } catch (e) {
    if (['auth/popup-blocked', 'auth/operation-not-supported-in-this-environment', 'auth/cancelled-popup-request'].includes(e.code)) return signInWithRedirect(auth, p);
    if (e.code !== 'auth/popup-closed-by-user') gate(true, 'Sign-in failed: ' + (e.code || e.message));
  }
});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => { });
// roll the plan over to a new month if the app stays open past midnight
setInterval(() => { if (!S) return; const before = clone(S); if (E.enterDue(S, today())) { ver++; persist(before); sched() } }, 60 * 60 * 1000);
