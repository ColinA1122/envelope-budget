// Automatic categorization: suggests a category for a payee (and optional bank category).
// Order: your category rules > what you chose before for this payee > your bank's category > common-store guesses.
import { lines } from './engine.js';

// "SQ *BLUE BOTTLE #1234 NEW YORK" -> "blue bottle"
const PREFIX = /^(sq|tst|sp|pp|paypal|py|dd|doordash|ubr|in|wpy|bt|pos|dbt|ach|chk|ckcd|checkcard|debit card purchase|purchase authorized on|recurring payment|card purchase|visa purchase|point of sale)\b[\s*#:-]*(\d{2}\/\d{2}\s*)?/i;
export function normPayee(p) {
  let s = String(p || '').toLowerCase().trim();
  for (let i = 0; i < 3; i++) s = s.replace(PREFIX, '').trim();
  s = s.replace(/\*/g, ' ').replace(/#\s*\d+/g, ' ').replace(/\S*\d\S*/g, ' ').replace(/https?:\/\/|www\.|\.com\b/g, ' ');
  s = s.replace(/[^a-z& ]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.split(' ').filter(w => w.length > 1 || w === '&').slice(0, 3).join(' ');
}

// common stores -> words that might appear in your category names
const GUESS = [
  [/\b(starbucks|dunkin|mcdonald|chipotle|wendy|burger|taco|pizza|domino|subway|panera|chick fil|chickfil|kfc|popeyes|sushi|grill|diner|cafe|coffee|bakery|restaurant|bistro|kitchen|tavern|pub|brewery|doordash|grubhub|uber eats|ubereats|seamless|postmates|shake shack|five guys|sweetgreen|noodle|ramen|bbq|deli|bars?|sports bar|brew\w*|brewdog|taqueria|pho|burrito\w*|sandwich\w*|italian|chinese|thai|mexican|wings|tacos?|bagels?|pie\w*|food court|steakhouse|smokehouse)\b/, ['dining', 'restaurant', 'eating out', 'take out', 'takeout', 'food out', 'fast food']],
  [/\b(kroger|safeway|whole foods|wholefds|trader joe|aldi|publix|wegmans|costco|sam s club|walmart supercenter|grocery|groceries|market|supermarket|h e b|heb|food lion|stop & shop|shoprite|giant|harris teeter|meijer|hy vee|winco|sprouts|fresh|food bazaar|instacart)\b/, ['grocer', 'food']],
  [/\b(shell|exxon|exxonmobil|mobil|chevron|bp|sunoco|citgo|speedway|wawa|sheetz|valero|marathon|circle k|quiktrip|qt|gas|fuel|arco|phillips|getty)\b/, ['gas', 'fuel', 'auto', 'car', 'transport']],
  [/\b(uber|lyft|transit|mta|metro|metrocard|omny|nj transit|amtrak|parking|park mobile|parkmobile|toll|e zpass|ezpass|sunpass|taxi|trains?|rail|buses|bus|tfl|airport)\b/, ['transit', 'transport', 'commute', 'gas', 'car', 'auto']],
  [/\b(netflix|spotify|hulu|disney|apple com bill|itunes|youtube|prime video|hbo|max|paramount|peacock|patreon|audible|siriusxm|icloud|google storage|dropbox|adobe|microsoft|openai|chatgpt|claude|anthropic|subscription)\b/, ['subscri', 'streaming', 'software', 'membership']],
  [/\b(verizon wireless|t mobile|tmobile|at&t|att|sprint|mint mobile|cricket|boost mobile|visible|google fi)\b/, ['phone', 'cell', 'mobile']],
  [/\b(comcast|xfinity|spectrum|fios|optimum|cox|frontier|centurylink|starlink|internet)\b/, ['internet', 'wifi', 'cable']],
  [/\b(con ed|coned|duke energy|pg&e|pge|national grid|dominion|eversource|pseg|electric|power|energy|utility|utilities|water|sewer)\b/, ['electric', 'utilit', 'power', 'water']],
  [/\b(geico|progressive|state farm|allstate|liberty mutual|usaa|nationwide|farmers|insurance)\b/, ['insurance']],
  [/\b(cvs|walgreens|rite aid|pharmacy|doctor|medical|dental|dentist|hospital|clinic|urgent care|optometr|vision|labcorp|quest)\b/, ['medical', 'health', 'doctor', 'pharmacy']],
  [/\b(amc|regal|cinema|theater|theatre|ticketmaster|stubhub|steam|playstation|xbox|nintendo|bowling|museum|concert)\b/, ['entertain', 'fun', 'movies', 'hobbies']],
  [/\b(apartments|apartment|property|properties|rent|landlord|mortgage|realty|hoa)\b/, ['rent', 'mortgage', 'housing', 'home']],
  [/\b(gym|fitness|planet fitness|equinox|crossfit|peloton|ymca|yoga)\b/, ['gym', 'fitness', 'health']],
  [/\b(amazon|amzn|target|best buy|ebay|etsy|walmart|kohls|macy|tj maxx|marshalls|home depot|lowe|ikea|wayfair|old navy|nike|apple store)\b/, ['shopping', 'household', 'stuff', 'clothing']],
  [/\b(airbnb|hotel|marriott|hilton|hyatt|delta|united|american airlines|southwest|jetblue|expedia|booking com)\b/, ['travel', 'vacation', 'trip']],
  [/\b(petco|petsmart|chewy|vet|veterinary)\b/, ['pet']],
  [/\b(salon|barber|haircut|spa|sephora|ulta)\b/, ['personal', 'hair', 'beauty', 'care']],
  [/\b(venmo|zelle|cash app|atm)\b/, []],
];
// bank category labels (Chase, Amex, Capital One, etc.) -> words in your category names
const BANKCAT = [
  [/food|drink|restaurant|dining/, ['dining', 'restaurant', 'eating out']], [/grocer/, ['grocer']], [/gas|fuel|automotive/, ['gas', 'fuel', 'auto', 'car']],
  [/transport|travel.*(taxi|transit)|parking/, ['transit', 'transport', 'gas']], [/shop|merchandise|retail/, ['shopping']], [/entertain/, ['entertain', 'fun']],
  [/bill|utilit/, ['electric', 'utilit', 'internet', 'phone']], [/health|medical|pharm/, ['medical', 'health']], [/travel|airline|lodging|hotel/, ['travel', 'vacation']],
  [/personal/, ['personal']], [/home|household/, ['household', 'home']], [/insurance/, ['insurance']], [/subscri|streaming/, ['subscri']], [/education/, ['education', 'school']],
];
const findCat = (cats, words) => { for (const w of words) { const c = cats.find(x => !x.hidden && x.name.toLowerCase().includes(w)); if (c) return c.id } return null };

// Does a category rule apply? amount is in cents (negative = money out). min/max are dollars of the absolute amount.
export function ruleHits(r, lp, lr, amount) {
  const m = String(r.match || '').toLowerCase(); if (!m || !(lp.includes(m) || lr.includes(m))) return false;
  if (amount != null) {
    const a = Math.abs(amount) / 100;
    if (r.dir === 'out' && amount > 0) return false; if (r.dir === 'in' && amount < 0) return false;
    if (r.min != null && r.min !== '' && a < +r.min) return false; if (r.max != null && r.max !== '' && a >= +r.max) return false;
  }
  return true;
}
// a rule can point at a category or at an account (a transfer). transferName matches any open account whose name contains it.
export function ruleAccount(S, r) {
  if (r.transferAcct && S.accounts.some(a => a.id === r.transferAcct && !a.closed)) return r.transferAcct;
  if (r.transferName) { const n = r.transferName.toLowerCase(); const a = S.accounts.find(a => !a.closed && a.name.toLowerCase().includes(n)); if (a) return a.id }
  return null;
}
export function ruleText(r) {
  const amt = r.min != null && r.min !== '' && r.max != null && r.max !== '' ? ` and $${r.min}–$${r.max}` : r.min != null && r.min !== '' ? ` and $${r.min} or more` : r.max != null && r.max !== '' ? ` and under $${r.max}` : '';
  return `Payee contains "${r.match}"${r.dir === 'in' ? ' (money in)' : r.dir === 'out' ? ' (money out)' : ''}${amt}`;
}

// Learns from your categorized transactions. Build once per import.
export function makeSuggester(S) {
  const cats = S.groups.flatMap(g => g.cats);
  const known = new Set(cats.map(c => c.id)); known.add('rta');
  const exact = {}, byKey = {}, byBank = {};
  const add = (o, k, id) => { if (!k) return; (o[k] ||= {})[id] = ((o[k] || {})[id] || 0) + 1 };
  for (const t of [...S.txns].sort((a, b) => a.date < b.date ? -1 : 1)) {
    if (t.transferAcct || !t.payee || t.payee === 'Starting balance' || t.approved === false) continue;
    const ls = lines(t); if (ls.length !== 1) continue; const id = ls[0].catId; if (!id || !known.has(id)) continue;
    const sign = t.amount < 0 ? '-' : '+';
    exact[sign + t.payee.toLowerCase()] = id; add(byKey, sign + normPayee(t.payee), id); if (t.importPayee) add(byKey, sign + normPayee(t.importPayee), id); if (t.bankCat) add(byBank, t.bankCat.toLowerCase(), id);
  }
  const top = o => { if (!o) return null; let best = null, n = 0; for (const k in o) if (o[k] >= n) { best = k; n = o[k] } return best };
  const rules = (S.catRules || []).filter(r => r.match && (known.has(r.catId) || r.transferAcct || r.transferName));
  return (payee, bankCat, rawPayee, amount) => {
    const p = String(payee || ''), raw = String(rawPayee || ''), lp = p.toLowerCase(), lr = raw.toLowerCase();
    for (const r of rules) if (ruleHits(r, lp, lr, amount)) {
      const acc = ruleAccount(S, r); if (acc) return { transfer: acc, why: 'rule', rule: r };
      if (known.has(r.catId)) return { catId: r.catId, why: 'rule', rule: r };
      if (r.transferName) return { needAcct: r.transferName, why: 'rule', rule: r };
    }
    const sign = amount == null ? null : amount < 0 ? '-' : '+';
    const look = (o, k) => sign ? o[sign + k] : (o['-' + k] || o['+' + k]);
    if (look(exact, lp)) return { catId: look(exact, lp), why: 'history' };
    const k = normPayee(p), kr = normPayee(raw);
    const h = top(look(byKey, k)) || top(look(byKey, kr)); if (h) return { catId: h, why: 'history' };
    if (amount > 0) return null; // money in from somewhere new: don't guess
    const bc = String(bankCat || '').toLowerCase();
    if (bc) { const b = top(byBank[bc]); if (b) return { catId: b, why: 'bank' } }
    const text = ` ${k} ${kr} ${lp.replace(/[^a-z& ]+/g, ' ').replace(/\s+/g, ' ')} `;
    for (const [re, words] of GUESS) if (re.test(text)) { const id = findCat(cats, words); if (id) return { catId: id, why: 'guess' }; if (!words.length) break }
    if (bc) for (const [re, words] of BANKCAT) if (re.test(bc)) { const id = findCat(cats, words); if (id) return { catId: id, why: 'bank' } }
    return null;
  };
}

// ---------- review: auto-approve the confident ones, flag the rest with a reason ----------
const fmt$ = c => '$' + (Math.abs(c) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const days = (a, b) => Math.round((Date.parse(a) - Date.parse(b)) / 864e5);
const median = xs => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 };
// list: the newly imported transactions (already auto-filled). Sets t.review = [{k,msg}] and t.approved.
export function reviewImport(S, list, opts = {}) {
  const fresh = new Set(list.map(t => t.id));
  const hist = {}; // key|catId -> [abs cents]
  for (const t of S.txns) {
    if (fresh.has(t.id) || t.approved === false || t.transferAcct || !t.payee || t.payee === 'Starting balance') continue;
    const k = normPayee(t.importPayee || t.payee); if (!k) continue; ((hist[k + '|' + t.catId] ||= [])).push(Math.abs(t.amount));
  }
  let ok = 0, flagged = 0;
  for (const t of list) {
    const r = [], k = normPayee(t.importPayee || t.payee), cat = t.transferAcct ? 'xfer' : t.catId;
    if (t._needAcct) { r.push({ k: 'nocat', msg: `Add your ${t._needAcct} account so this becomes a transfer` }); delete t._needAcct }
    else if (!t.transferAcct && !t.catId) r.push({ k: 'nocat', msg: t.amount > 0 ? 'Money in: where is it from?' : 'No category found' });
    else if (t.autoCat === 'guess' || t.autoCat === 'bank') r.push({ k: 'new', msg: 'New payee: category is a guess' });
    if (t.catId && !t.transferAcct && t.autoCat !== 'rule') {
      const h = hist[k + '|' + t.catId] || [];
      if (h.length >= 3) {
        const med = median(h), a = Math.abs(t.amount), fixed = h.every(x => Math.abs(x - med) <= med * 0.03);
        if (fixed && Math.abs(a - med) > med * 0.1) r.push({ k: 'changed', msg: `Usually ${fmt$(med)}, this is ${fmt$(a)}` });
        else if (!fixed && a > med * 2.5 && a - med >= 2000) r.push({ k: 'unusual', msg: `Bigger than usual (usually about ${fmt$(med)})` });
      }
    } else if (t.autoCat === 'rule' && t.catId) {
      const h = hist[k + '|' + t.catId] || [];
      if (h.length >= 3) { const med = median(h), a = Math.abs(t.amount), fixed = h.every(x => Math.abs(x - med) <= med * 0.03); if (fixed && Math.abs(a - med) > med * 0.1) r.push({ k: 'changed', msg: `Usually ${fmt$(med)}, this is ${fmt$(a)}` }); else if (!fixed && a > med * 3 && a - med >= 5000) r.push({ k: 'unusual', msg: `Bigger than usual (usually about ${fmt$(med)})` }) }
    }
    // same charge twice: same account, amount and payee within 2 days (in this file only if the same day)
    const twin = S.txns.find(x => x !== t && x.accountId === t.accountId && x.amount === t.amount && !x.transferId && normPayee(x.importPayee || x.payee) === k &&
      (fresh.has(x.id) ? x.date === t.date && list.indexOf(x) < list.indexOf(t) : Math.abs(days(x.date, t.date)) <= 2));
    if (twin) r.push({ k: 'dupe', msg: `Possible duplicate of ${fmt$(twin.amount)} on ${twin.date.slice(5).replace('-', '/')}` });
    if (r.length) { t.review = r; t.approved = false; flagged++ }
    else { delete t.review; t.approved = opts.autoApprove === false ? false : true; ok++ }
  }
  return { ok, flagged };
}

// ---------- rule packs: a .json file of categories, rename rules and category rules ----------
// { kind:'envelope-rules', categories:[{group,name,aliases:[]}], rename:[{match,to}], rules:[{match,cat|transferName,min,max,dir}] }
export function applyRulePack(S, pack, newId) {
  if (!pack || pack.kind !== 'envelope-rules') throw new Error('That is not a rules file');
  const low = s => String(s || '').toLowerCase().trim();
  const allCats = () => S.groups.flatMap(g => g.cats);
  const made = [], ids = {};
  for (const c of pack.categories || []) {
    const names = [c.name, ...(c.aliases || [])].map(low);
    let cat = null; for (const n of names) { cat = allCats().find(x => low(x.name) === n); if (cat) break }
    if (!cat) { let g = S.groups.find(x => low(x.name) === low(c.group)); if (!g) { g = { id: newId(), name: c.group, cats: [] }; S.groups.push(g) } cat = { id: newId(), name: c.name }; g.cats.push(cat); made.push(c.name) }
    if (cat.hidden) delete cat.hidden;
    ids[low(c.name)] = cat.id;
  }
  const catFor = n => n === 'Ready to Assign' ? 'rta' : ids[low(n)] || allCats().find(x => low(x.name) === low(n))?.id;
  let nRen = 0, nRules = 0;
  S.payeeRules ||= []; S.catRules ||= [];
  for (const r of pack.rename || []) if (!S.payeeRules.some(x => low(x.match) === low(r.match))) { S.payeeRules.push({ match: r.match, to: r.to }); nRen++ }
  const same = (a, b) => low(a.match) === low(b.match) && (a.min ?? '') === (b.min ?? '') && (a.max ?? '') === (b.max ?? '') && (a.dir || '') === (b.dir || '');
  for (const r of pack.rules || []) {
    const o = { match: r.match }; if (r.min != null) o.min = r.min; if (r.max != null) o.max = r.max; if (r.dir) o.dir = r.dir;
    if (r.transferName) o.transferName = r.transferName;
    const c = r.cat ? catFor(r.cat) : null; if (c) o.catId = c; if (!o.catId && !o.transferName) continue;
    const i = S.catRules.findIndex(x => same(x, o)); if (i >= 0) S.catRules[i] = o; else { S.catRules.push(o); nRules++ }
  }
  return { made, nRen, nRules };
}
