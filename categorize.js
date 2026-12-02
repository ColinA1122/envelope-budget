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
  [/\b(starbucks|dunkin|mcdonald|chipotle|wendy|burger|taco|pizza|domino|subway|panera|chick fil|chickfil|kfc|popeyes|sushi|grill|diner|cafe|coffee|bakery|restaurant|bistro|kitchen|tavern|pub|brewery|doordash|grubhub|uber eats|ubereats|seamless|postmates|shake shack|five guys|sweetgreen|noodle|ramen|bbq|deli)\b/, ['dining', 'restaurant', 'eating out', 'take out', 'takeout', 'food out', 'fast food']],
  [/\b(kroger|safeway|whole foods|wholefds|trader joe|aldi|publix|wegmans|costco|sam s club|walmart supercenter|grocery|groceries|market|supermarket|h e b|heb|food lion|stop & shop|shoprite|giant|harris teeter|meijer|hy vee|winco|sprouts|fresh|food bazaar|instacart)\b/, ['grocer', 'food']],
  [/\b(shell|exxon|exxonmobil|mobil|chevron|bp|sunoco|citgo|speedway|wawa|sheetz|valero|marathon|circle k|quiktrip|qt|gas|fuel|arco|phillips|getty)\b/, ['gas', 'fuel', 'auto', 'car', 'transport']],
  [/\b(uber|lyft|transit|mta|metro|metrocard|omny|nj transit|amtrak|parking|park mobile|parkmobile|toll|e zpass|ezpass|sunpass|taxi)\b/, ['transit', 'transport', 'commute', 'gas', 'car', 'auto']],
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

// Learns from your categorized transactions. Build once per import.
export function makeSuggester(S) {
  const cats = S.groups.flatMap(g => g.cats);
  const known = new Set(cats.map(c => c.id));
  const exact = {}, byKey = {}, byBank = {};
  const add = (o, k, id) => { if (!k) return; (o[k] ||= {})[id] = ((o[k] || {})[id] || 0) + 1 };
  for (const t of [...S.txns].sort((a, b) => a.date < b.date ? -1 : 1)) {
    if (t.transferAcct || !t.payee || t.payee === 'Starting balance' || t.approved === false) continue;
    const ls = lines(t); if (ls.length !== 1) continue; const id = ls[0].catId; if (!id || !known.has(id)) continue;
    exact[t.payee.toLowerCase()] = id; add(byKey, normPayee(t.payee), id); if (t.importPayee) add(byKey, normPayee(t.importPayee), id); if (t.bankCat) add(byBank, t.bankCat.toLowerCase(), id);
  }
  const top = o => { if (!o) return null; let best = null, n = 0; for (const k in o) if (o[k] >= n) { best = k; n = o[k] } return best };
  const rules = (S.catRules || []).filter(r => r.match && known.has(r.catId));
  return (payee, bankCat, rawPayee) => {
    const p = String(payee || ''), raw = String(rawPayee || ''), lp = p.toLowerCase(), lr = raw.toLowerCase();
    for (const r of rules) { const m = r.match.toLowerCase(); if (lp.includes(m) || lr.includes(m)) return { catId: r.catId, why: 'rule' } }
    if (exact[lp]) return { catId: exact[lp], why: 'history' };
    const k = normPayee(p), kr = normPayee(raw);
    const h = top(byKey[k]) || top(byKey[kr]); if (h) return { catId: h, why: 'history' };
    const bc = String(bankCat || '').toLowerCase();
    if (bc) { const b = top(byBank[bc]); if (b) return { catId: b, why: 'bank' } }
    const text = ` ${k} ${kr} ${lp.replace(/[^a-z& ]+/g, ' ').replace(/\s+/g, ' ')} `;
    for (const [re, words] of GUESS) if (re.test(text)) { const id = findCat(cats, words); if (id) return { catId: id, why: 'guess' }; if (!words.length) break }
    if (bc) for (const [re, words] of BANKCAT) if (re.test(bc)) { const id = findCat(cats, words); if (id) return { catId: id, why: 'bank' } }
    return null;
  };
}
