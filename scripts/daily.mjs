/**
 * DayLog — the once-a-day job.
 *
 * Runs on GitHub's machines, where fetching another site is unrestricted, and
 * writes one plain file next to the app:
 *
 *   gold.json  — four daily series, three years deep:
 *                  gold  24K AED per gram (Dubai retail)
 *                  btc   AED per bitcoin
 *                  inr   rupees per dirham
 *                  dxy   the dollar against six major currencies
 *
 * The app reads it from its own address: no relay, no CORS, no keys.
 * Every source below is free and unauthenticated. Each series fails on its
 * own — one dead endpoint never costs the others their update.
 */

import { readFile, writeFile } from 'node:fs/promises';

const ROOT = new URL('../', import.meta.url);
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';
const get = (url, extra = {}) =>
  fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9', ...extra } });

const AED_PER_USD = 3.6725, GRAMS_PER_OZ = 31.1034768;
const YEARS = 3;
const DAY = 86400000;
const iso = (d) => new Date(d).toISOString().slice(0, 10);
const today = iso(Date.now());
const since = iso(Date.now() - YEARS * 365.25 * DAY);

/** newest wins, sorted, trimmed */
function merge(rows, add, keep = 1300) {
  const map = new Map((rows || []).filter((r) => r && r.d && r.v > 0).map((r) => [r.d, r.v]));
  for (const [d, v] of add) if (v > 0 && isFinite(v)) map.set(d, round(v));
  return [...map.entries()]
    .map(([d, v]) => ({ d, v }))
    .sort((a, b) => (a.d < b.d ? -1 : 1))
    .slice(-keep);
}
const round = (v) => (v >= 1000 ? Math.round(v) : Math.round(v * 100) / 100);
const sane = (v, lo, hi) => v > lo && v < hi;

/* ------------------------------------------------------- 1. the dirham --- *
 * The ECB publishes a daily reference rate for the rupee and for every
 * currency in the dollar index, so one request covers two of the four
 * series. The dirham is pegged to the dollar at 3.6725, so rupees per
 * dirham is just the dollar rate divided by the peg.                       */

const DXY_BASKET = ['EUR', 'JPY', 'GBP', 'CAD', 'SEK', 'CHF'];

/** The published ICE formula, from rates quoted per one US dollar. */
function dxy(r) {
  const eur = 1 / r.EUR, gbp = 1 / r.GBP;         // quoted the other way round
  const v = 50.14348112 *
    Math.pow(eur, -0.576) * Math.pow(r.JPY, 0.136) * Math.pow(gbp, -0.119) *
    Math.pow(r.CAD, 0.091) * Math.pow(r.SEK, 0.042) * Math.pow(r.CHF, 0.036);
  return sane(v, 50, 200) ? Math.round(v * 100) / 100 : null;
}

async function ecbSeries() {
  const url = `https://api.frankfurter.dev/v1/${since}..${today}` +
              `?base=USD&symbols=INR,PLN,${DXY_BASKET.join(',')}`;
  const res = await get(url, { accept: 'application/json' });
  if (!res.ok) throw new Error(`frankfurter ${res.status}`);
  const rates = (await res.json()).rates || {};
  const inr = [], idx = [], pln = {};
  for (const [d, r] of Object.entries(rates)) {
    if (r.PLN > 0) pln[d] = r.PLN;
    if (r.INR && sane(r.INR / AED_PER_USD, 5, 100)) inr.push([d, r.INR / AED_PER_USD]);
    if (DXY_BASKET.every((c) => r[c] > 0)) {
      const v = dxy(r);
      if (v) idx.push([d, v]);
    }
  }
  return { inr, idx, pln };
}

/** today only, when the series endpoint is down */
async function ecbLatest() {
  const res = await get(`https://open.er-api.com/v6/latest/USD`, { accept: 'application/json' });
  if (!res.ok) throw new Error(`er-api ${res.status}`);
  const r = (await res.json()).rates || {};
  const out = { inr: [], idx: [], pln: {} };
  if (r.INR > 0) out.inr.push([today, r.INR / AED_PER_USD]);
  if (DXY_BASKET.every((c) => r[c] > 0)) {
    const v = dxy(r);
    if (v) out.idx.push([today, v]);
  }
  return out;
}

/* ---------------------------------------------------------- 2. bitcoin --- */

async function btcSeries() {
  /* one call covers the whole window */
  try {
    const res = await get(`https://min-api.cryptocompare.com/data/v2/histoday?fsym=BTC&tsym=USD&limit=1100`,
      { accept: 'application/json' });
    if (res.ok) {
      const rows = (await res.json())?.Data?.Data || [];
      const out = rows
        .filter((r) => r.close > 0)
        .map((r) => [iso(r.time * 1000), r.close * AED_PER_USD])
        .filter(([, v]) => sane(v, 1000, 1e8));
      if (out.length > 100) return out;
    }
  } catch (e) { console.log('btc: cryptocompare —', e.message); }

  /* Coinbase hands out 300 candles at a time, so walk back in chunks */
  try {
    const out = [];
    let end = Date.now();
    for (let page = 0; page < 5; page++) {
      const start = end - 300 * DAY;
      const u = `https://api.exchange.coinbase.com/products/BTC-USD/candles` +
                `?granularity=86400&start=${new Date(start).toISOString()}&end=${new Date(end).toISOString()}`;
      const r = await get(u, { accept: 'application/json' });
      if (!r.ok) break;
      const rows = await r.json();              // [time, low, high, open, close, volume]
      if (!Array.isArray(rows) || !rows.length) break;
      for (const c of rows) {
        const v = c[4] * AED_PER_USD;
        if (sane(v, 1000, 1e8)) out.push([iso(c[0] * 1000), v]);
      }
      end = start;
      if (new Date(end) < new Date(since)) break;
    }
    if (out.length > 100) return out;
  } catch (e) { console.log('btc: coinbase candles —', e.message); }

  /* last resort: just today */
  for (const ep of [
    { u: 'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=aed', pick: (j) => j?.bitcoin?.aed },
    { u: 'https://api.coinbase.com/v2/prices/BTC-USD/spot', pick: (j) => Number(j?.data?.amount) * AED_PER_USD }
  ]) {
    try {
      const r = await get(ep.u, { accept: 'application/json' });
      if (!r.ok) continue;
      const v = Number(ep.pick(await r.json()));
      if (sane(v, 1000, 1e8)) return [[today, v]];
    } catch {}
  }
  return [];
}

/* ------------------------------------------------------------- 3. gold --- *
 * Two different numbers are in play. dubaicityofgold.com publishes the
 * retail jewellery rate, which is what the app has always shown and what you
 * would actually pay; the world spot price is a few dirhams under it. Only
 * spot has years of free history, so the backbone is spot, lifted by today's
 * retail-to-spot ratio to meet the figures already recorded. Days scraped
 * for real are never overwritten by it.                                    */

/** Every 24K-looking figure on the page, each with a little of the text
 *  around it. On 4 Dec 2026 the first such number stopped being the gram
 *  rate (it read 966 when gold was about 450), so the figure is now chosen
 *  by agreeing with the world price rather than by position on the page. */
function goldCandidates(html) {
  const text = String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/,/g, '')
    .replace(/\s+/g, ' ');
  const out = [], seen = new Set();
  const add = (v, at, len) => {
    if (!sane(v, 50, 5000) || seen.has(v) || out.length >= 15) return;
    seen.add(v);
    out.push({ v: Math.round(v * 100) / 100, ctx: text.slice(Math.max(0, at - 40), at + len + 25).trim() });
  };
  let m;
  const after = /24\s*[Kk](?:\s*(?:Gold|Carat))?[^0-9]{0,40}?(\d{3,4}(?:\.\d{1,2})?)/g;
  while ((m = after.exec(text))) add(parseFloat(m[1]), m.index, m[0].length);
  const before = /(\d{3,4}(?:\.\d{1,2})?)[^0-9]{0,20}?24\s*[Kk]/g;
  while ((m = before.exec(text))) add(parseFloat(m[1]), m.index, m[0].length);
  return out;
}

/** Every 22K-looking figure — the purity a pavan (8 g) is sold in. */
function gold22Candidates(html) {
  const text = String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/,/g, '')
    .replace(/\s+/g, ' ');
  const out = new Set();
  let m;
  const re = /22\s*[Kk](?:\s*(?:Gold|Carat))?[^0-9]{0,40}?(\d{3,4}(?:\.\d{1,2})?)/g;
  while ((m = re.exec(text))) { const v = parseFloat(m[1]); if (sane(v, 50, 5000)) out.add(Math.round(v * 100) / 100); }
  return [...out];
}

/** the page's candidates, or nothing if the page cannot be read */
async function goldPage() {
  try {
    const res = await get('https://dubaicityofgold.com/');
    if (!res.ok) throw new Error(`http ${res.status}`);
    const html = await res.text();
    return { cands: goldCandidates(html), c22: gold22Candidates(html), from: 'dubaicityofgold.com' };
  } catch (e) {
    console.log('gold: page —', e.message);
    return null;
  }
}

/** today's world spot in AED per gram, for when the history sources are down */
async function goldSpotNow() {
  for (const ep of [
    { u: 'https://api.gold-api.com/price/XAU', pick: (j) => j?.price },
    { u: 'https://data-asg.goldprice.org/dbXRates/USD', pick: (j) => j?.items?.[0]?.xauPrice }
  ]) {
    try {
      const r = await get(ep.u, { accept: 'application/json' });
      if (!r.ok) continue;
      const v = Number(ep.pick(await r.json())) * AED_PER_USD / GRAMS_PER_OZ;
      if (sane(v, 50, 5000)) return v;
    } catch {}
  }
  return 0;
}

/** Three years of daily gold, as AED per gram of spot.
 *  Several free sources are tried in turn and every attempt is recorded in
 *  gold.json under notes.goldHistory — the run logs are not readable from
 *  where this gets maintained, so the file has to say what happened. */
async function goldSpotSeries(notes, pln) {
  const tryOne = async (label, fn, min = 60) => {
    try {
      const rows = await fn();
      notes.push({ src: label, n: rows.length });
      return rows.length >= min ? rows : null;
    } catch (e) {
      notes.push({ src: label, err: String(e.message || e).slice(0, 120) });
      return null;
    }
  };
  const toRow = (dms, usdPerOz) => {
    const v = usdPerOz * AED_PER_USD / GRAMS_PER_OZ;
    return sane(v, 50, 5000) ? [iso(dms), v] : null;
  };

  let rows;
  /* Poland's central bank posts a daily gold fixing in zloty per gram and,
     unlike the finance sites, does not turn away a datacentre. Divided by
     the same day's zloty-per-dollar from the ECB it becomes dollars per
     gram, and the peg does the rest. Asked in year-long slices, which is
     all the API will serve at once. */
  rows = await tryOne('nbp', async () => {
    if (!Object.keys(pln || {}).length) throw new Error('no zloty rates');
    const days = Object.keys(pln).sort();
    const out = [];
    let from = new Date(since + 'T00:00:00Z');
    const stop = new Date(today + 'T00:00:00Z');
    for (let slice = 0; slice < 4 && from < stop; slice++) {
      let to = new Date(from.getTime() + 360 * DAY);
      if (to > stop) to = stop;
      const r = await get(`https://api.nbp.pl/api/cenyzlota/${iso(from)}/${iso(to)}/?format=json`,
        { accept: 'application/json' });
      if (r.ok) {
        for (const row of await r.json()) {
          const d = row.data, perGramPln = Number(row.cena);
          if (!(perGramPln > 0)) continue;
          /* the nearest zloty rate at or before that day */
          let rate = 0;
          for (let i = days.length - 1; i >= 0; i--) if (days[i] <= d) { rate = pln[days[i]]; break; }
          if (!(rate > 0)) continue;
          const v = (perGramPln / rate) * AED_PER_USD;
          if (sane(v, 50, 5000)) out.push([d, v]);
        }
      }
      from = new Date(to.getTime() + DAY);
    }
    return out;
  });
  if (rows) return { rows, from: 'NBP daily fixing' };

  rows = await tryOne('cryptocompare', async () => {
    const r = await get('https://min-api.cryptocompare.com/data/v2/histoday?fsym=XAU&tsym=USD&limit=1100',
      { accept: 'application/json' });
    if (!r.ok) throw new Error(`http ${r.status}`);
    const j = await r.json();
    if (j.Response === 'Error') throw new Error(j.Message || 'error');
    return (j?.Data?.Data || []).map((c) => toRow(c.time * 1000, c.close)).filter(Boolean);
  });
  if (rows) return { rows, from: 'CryptoCompare XAU' };

  for (const host of ['query1', 'query2']) {
    for (const sym of ['GC=F', 'XAUUSD=X']) {
      rows = await tryOne(`yahoo ${host} ${sym}`, async () => {
        const r = await get(
          `https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=3y&interval=1d`,
          { accept: 'application/json' });
        if (!r.ok) throw new Error(`http ${r.status}`);
        const res = (await r.json())?.chart?.result?.[0];
        const ts = res?.timestamp || [], close = res?.indicators?.quote?.[0]?.close || [];
        return ts.map((t, i) => (close[i] > 0 ? toRow(t * 1000, close[i]) : null)).filter(Boolean);
      });
      if (rows) return { rows, from: `Yahoo ${sym}` };
    }
  }

  rows = await tryOne('stooq', async () => {
    const d1 = since.replace(/-/g, ''), d2 = today.replace(/-/g, '');
    const r = await get(`https://stooq.com/q/d/l/?s=xauusd&d1=${d1}&d2=${d2}&i=d`);
    if (!r.ok) throw new Error(`http ${r.status}`);
    const lines = (await r.text()).trim().split('\n');
    if (!/^Date/i.test(lines[0] || '')) throw new Error((lines[0] || 'empty').slice(0, 60));
    return lines.slice(1).map((line) => {
      const c = line.split(',');
      return /^\d{4}-\d{2}-\d{2}$/.test(c[0]) && parseFloat(c[4]) > 0
        ? (() => { const v = parseFloat(c[4]) * AED_PER_USD / GRAMS_PER_OZ;
                   return sane(v, 50, 5000) ? [c[0], v] : null; })()
        : null;
    }).filter(Boolean);
  });
  if (rows) return { rows, from: 'Stooq' };

  /* monthly LBMA, published as a plain file on GitHub. Coarse, but it fills
     years of chart with real numbers when nothing daily will answer. */
  rows = await tryOne('datahub monthly', async () => {
    const r = await get('https://raw.githubusercontent.com/datasets/gold-prices/main/data/monthly.csv');
    if (!r.ok) throw new Error(`http ${r.status}`);
    const lines = (await r.text()).trim().split('\n').slice(1);
    return lines.map((line) => {
      const [d, p] = line.split(',');
      if (!/^\d{4}-\d{2}/.test(d || '') || !(parseFloat(p) > 0)) return null;
      return toRow(Date.parse(d.length === 7 ? d + '-01' : d), parseFloat(p));
    }).filter(Boolean).filter(([d]) => d >= since);
  }, 12);
  if (rows) return { rows, from: 'LBMA monthly' };

  return { rows: [], from: '' };
}


/* ------------------------------------------------------ 4. why it moved --- *
 * The app marks the biggest single-day moves in whatever range is on screen.
 * For each of those days this looks up the news from around that date and
 * keeps the headline that best explains it: one that names the asset, moves
 * in the same direction as the price did, and gives a reason ("as", "after",
 * "amid"). Price-move headlines nearly always carry their own cause, so the
 * best one usually reads as the explanation. Found headlines are kept; days
 * with nothing convincing are retried after a fortnight.
 *
 * The workflow only commits gold.json, so the results live in there too.   */

const WHY = {
  gold: { q: 'gold price',    kw: /\bgold\b|bullion|precious metal/i },
  btc:  { q: 'bitcoin price', kw: /bitcoin|\bbtc\b|crypto/i },
  inr:  { q: 'rupee dollar',  kw: /rupee|\binr\b/i },
  dxy:  { q: 'dollar index',  kw: /dollar|greenback|\bdxy\b|\busd\b/i }
};
const UP_WORDS = /\b(rise[sn]?|rose|jump(s|ed)?|surge[sd]?|rall(y|ies|ied)|gain(s|ed)?|soar(s|ed)?|climb(s|ed)?|rebound(s|ed)?|record high|hits? record|spike[sd]?|strengthen(s|ed)?|firm(s|ed)?|tops?|highest)\b/i;
const DOWN_WORDS = /\b(fall(s|en)?|fell|drop(s|ped)?|slump(s|ed)?|plunge[sd]?|tumble[sd]?|slide[sd]?|slid|sinks?|sank|crash(es|ed)?|retreat(s|ed)?|record low|weaken(s|ed)?|dip(s|ped)?|sell-?off|lose[s]?|lost|slips?|slipped|lowest)\b/i;
const CAUSE_WORDS = /\b(as|after|amid|on|over|following|despite|ahead of|on hopes|on fears)\b/i;

/* The first run showed the loose check's two failures: a headline whose
   direction word belonged to something else ("Gold jumps as oil slumps" was
   taken for a gold fall), and pieces that mention the asset without
   explaining a move (forecasts, earnings, opinion). So the direction now has
   to come from the verb right after the asset's own name, and those kinds of
   piece are pushed down. Bump JUDGE when this changes: older picks are then
   looked up again under the new rules. */
const JUDGE = 2;
const VERB_UP = /^(rises?|rose|risen|jumps?|jumped|surges?|surged|rall(y|ies|ied)|gains?|gained|soars?|soared|climbs?|climbed|rebounds?|rebounded|tops?|topped|higher|spikes?|spiked|strengthens?|strengthened|firms?|firmed|advances?|advanced|recovers?|recovered|rockets?|skyrockets?|booms?|leaps?|leapt)$/i;
const VERB_DOWN = /^(falls?|fell|fallen|drops?|dropped|slumps?|slumped|plunges?|plunged|tumbles?|tumbled|slides?|slid|sinks?|sank|sunk|crash(es|ed)?|retreats?|retreated|lower|weakens?|weakened|dips?|dipped|slips?|slipped|loses?|lost|declines?|declined|sheds?|plummets?|plummeted|sags?|sagged|craters?|cratered|tanks?|tanked)$/i;
const JUNK = /\b(predictions?|predicts?|forecasts?|price analysis|technical analysis|what'?s next|stocks? (to watch|in focus)|earnings|should you|top \d+|\d+ (stocks|coins|cryptos)|is bad|opinion|explained|what'?s going on|could|might|targets?)\b/i;
const REPUTABLE = /reuters|bloomberg|cnbc|associated press|financial times|wall street journal|\bwsj\b|\bbbc\b|coindesk|the block|economic times|livemint|\bmint\b|business standard|kitco|marketwatch|nikkei|barron/i;

/** up, down, or '' — from the verb within a few words after the asset's name */
function moveOf(title, kw) {
  const words = title.split(/\s+/).map((w) => w.replace(/^[^\w$]+|[^\w%]+$/g, ''));
  for (let i = 0; i < words.length; i++) {
    if (!kw.test(words[i])) continue;
    for (let j = i + 1; j < Math.min(words.length, i + 6); j++) {
      const w = words[j];
      if (/^(hits?|at|to|touches|nears|reaches)$/i.test(w)) {
        const rest = words.slice(j + 1, j + 4).join(' ');
        if (/\blows?\b/i.test(rest)) return 'down';
        if (/\b(highs?|record)\b/i.test(rest)) return 'up';
        continue;
      }
      if (VERB_UP.test(w)) return 'up';
      if (VERB_DOWN.test(w)) return 'down';
    }
  }
  return '';
}

function decode(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ').trim();
}
const tagOf = (block, name) => {
  const m = block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`));
  return m ? decode(m[1]) : '';
};

/** The same calendar-day series the app draws: gaps carried forward. */
function dailySeries(rows, rangeDays) {
  if (!rows.length) return [];
  const have = new Map(rows.map((r) => [r.d, r.v]));
  const last = rows[rows.length - 1].d;
  const end = last > today ? last : today;
  let start = rangeDays ? iso(Date.parse(end + 'T00:00:00Z') - (rangeDays - 1) * DAY) : rows[0].d;
  if (start < rows[0].d) start = rows[0].d;
  let cur = null;
  for (const r of rows) { if (r.d <= start) cur = r.v; else break; }
  const out = [];
  for (let t = Date.parse(start + 'T00:00:00Z'); t <= Date.parse(end + 'T00:00:00Z'); t += DAY) {
    const d = iso(t);
    if (have.has(d)) { cur = have.get(d); out.push({ d, v: cur, real: true }); }
    else if (cur !== null) out.push({ d, v: cur, real: false });
  }
  return out;
}

/** The app's marker rule, ported as-is so both pick the same days. */
function bigMoves(s) {
  const moves = [], abs = [];
  for (let i = 1; i < s.length; i++) {
    if (!s[i].real) continue;
    let j = i - 1;
    while (j > 0 && !s[j].real) j--;
    if (!(s[j].v > 0)) continue;
    const p = (s[i].v - s[j].v) / s[j].v * 100;
    if (!p) continue;
    moves.push({ i, p, d: s[i].d });
    abs.push(Math.abs(p));
  }
  if (!moves.length) return [];
  abs.sort((a, b) => a - b);
  const floor = (abs[Math.floor(abs.length / 2)] || 0) * 2.2;
  const gap = Math.max(2, Math.round(s.length / 45));
  moves.sort((a, b) => Math.abs(b.p) - Math.abs(a.p));
  const out = [];
  for (const m of moves) {
    if (out.length >= 5 || Math.abs(m.p) < floor) break;
    if (!out.some((o) => Math.abs(o.i - m.i) < gap)) out.push(m);
  }
  return out;
}

async function explainMoves(series, known) {
  const events = {};
  for (const [key, v] of Object.entries(known || {})) if (key !== '_meta') events[key] = v;
  const meta = { at: today, wanted: 0, looked: 0, found: 0, none: 0, errors: 0 };

  /* every day the app could mark, across the range buttons it offers */
  const wanted = new Map();
  for (const k of Object.keys(WHY)) {
    const rows = series[k]?.rows || [];
    for (const range of [0, 365, 180, 90, 30]) {
      for (const m of bigMoves(dailySeries(rows, range))) wanted.set(`${k}|${m.d}`, m.p);
    }
  }
  meta.wanted = wanted.size;

  const usedTitles = new Set();
  for (const [key, v] of Object.entries(events)) {
    if (v && v.t && v.v === JUDGE) usedTitles.add(key.split('|')[0] + '|' + v.t.toLowerCase());
  }
  let budget = 45;                     /* a first run fills in over a couple of days */
  for (const [key, p] of wanted) {
    const have = events[key];
    if (have && have.t && have.v === JUDGE) continue;
    if (have && have.none && (Date.now() - Date.parse(have.at + 'T00:00:00Z')) < 14 * DAY) continue;
    if (budget-- <= 0) break;

    const [k, d] = key.split('|');
    const t0 = Date.parse(d + 'T00:00:00Z');
    /* for the rupee the series is rupees per dirham, so a rise is the rupee falling */
    const wantUp = k === 'inr' ? p < 0 : p > 0;
    const q = `${WHY[k].q} after:${iso(t0 - 2 * DAY)} before:${iso(t0 + 2 * DAY)}`;
    meta.looked++;
    try {
      const res = await get(`https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`);
      if (!res.ok) throw new Error(`http ${res.status}`);
      const xml = await res.text();
      let best = null, bestScore = -99;
      for (const b of xml.split(/<item[\s>]/).slice(1, 21)) {
        const raw = tagOf(b, 'title');
        const title = raw.replace(/\s+[-–|]\s+[^-–|]{2,48}$/, '').trim();   /* drop " - Reuters" */
        if (!title) continue;
        /* the same story should not explain two different days */
        if (usedTitles.has(k + '|' + title.toLowerCase()) && events[key]?.t !== title.slice(0, 110)) continue;
        const move = moveOf(title, WHY[k].kw);
        if (!move) continue;                          /* names no move of its own */
        if ((move === 'up') !== wantUp) continue;     /* moves the wrong way */
        const src = tagOf(b, 'source');
        let sc = 5;
        if (JUNK.test(title)) sc -= 4;
        if (CAUSE_WORDS.test(title)) sc += 1;
        if (REPUTABLE.test(src)) sc += 1;
        const pt = Date.parse(tagOf(b, 'pubDate'));
        if (pt && Math.abs(pt - t0) <= 1.5 * DAY) sc += 1;
        if (sc > bestScore) {
          bestScore = sc;
          const link = decode((b.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || '');
          best = { t: title.slice(0, 110), src, url: link };
        }
      }
      if (best && bestScore >= 6) {
        usedTitles.add(k + '|' + best.t.toLowerCase());
        events[key] = { ...best, at: today, v: JUDGE };
        meta.found++;
      } else {
        events[key] = { none: 1, at: today };
        meta.none++;
      }
    } catch (e) {
      meta.errors++;
      meta.lastError = String(e.message || e).slice(0, 80);
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  events._meta = meta;
  console.log(`why: wanted ${meta.wanted}, looked ${meta.looked}, found ${meta.found}, none ${meta.none}, errors ${meta.errors}`);
  return events;
}

/* ----------------------------------------------------------------- run --- */

const goldNotes = [];
let plnRates = {};
let cur = {};
try { cur = JSON.parse(await readFile(new URL('gold.json', ROOT), 'utf8')); } catch {}
const old = cur.series || {};
const prev = (k, fallback) => (old[k]?.rows) || fallback || [];

const series = {
  gold: { unit: 'AED per gram', note: '24K, Dubai retail', rows: prev('gold', cur.history) },
  btc:  { unit: 'AED per coin', note: 'Bitcoin',           rows: prev('btc', cur.btc) },
  inr:  { unit: 'INR per AED',  note: 'Rupees per dirham', rows: prev('inr') },
  dxy:  { unit: 'index',        note: 'US dollar vs six majors', rows: prev('dxy') }
};
const sources = {};

/* --- currencies --- */
try {
  const { inr, idx, pln } = await ecbSeries();
  plnRates = pln;
  series.inr.rows = merge(series.inr.rows, inr);
  series.dxy.rows = merge(series.dxy.rows, idx);
  sources.inr = sources.dxy = 'ECB via Frankfurter';
  console.log(`inr: ${inr.length} days · dxy: ${idx.length} days`);
} catch (e) {
  console.log('currencies: series failed —', e.message);
  try {
    const { inr, idx, pln } = await ecbLatest();
    plnRates = pln;
    series.inr.rows = merge(series.inr.rows, inr);
    series.dxy.rows = merge(series.dxy.rows, idx);
    sources.inr = sources.dxy = 'open.er-api.com';
    console.log('currencies: today only');
  } catch (e2) { console.log('currencies: nothing today —', e2.message); }
}

/* --- bitcoin --- */
try {
  const rows = await btcSeries();
  if (rows.length) {
    series.btc.rows = merge(series.btc.rows, rows);
    sources.btc = rows.length > 100 ? 'CryptoCompare / Coinbase' : 'spot price';
    console.log(`btc: ${rows.length} days`);
  } else console.log('btc: nothing today');
} catch (e) { console.log('btc: failed —', e.message); }

/* --- gold --- */
let goldToday = {};
let gold22 = cur.gold22 || null;
try {
  const page = await goldPage();
  let spot = [], spotFrom = '';
  try { const g = await goldSpotSeries(goldNotes, plnRates); spot = g.rows; spotFrom = g.from; }
  catch (e) { goldNotes.push({ src: 'all', err: String(e.message || e).slice(0, 120) }); }
  if (spot.length) sources.goldHistory = spotFrom;

  /* spot on any day: that day's fixing, else the latest before it */
  const spotDays = spot.map(([d]) => d), spotVal = spot.map(([, v]) => v);
  const spotOn = (d) => {
    for (let i = spotDays.length - 1; i >= 0; i--) if (spotDays[i] <= d) return spotVal[i];
    return 0;
  };

  /* Dubai retail normally sits a steady few percent over spot. Take the
     usual gap from the last six weeks of stored days — the median, so a
     bad day or two cannot drag it — rather than from today's page figure,
     which is the very number being checked. */
  const ratios = series.gold.rows
    .filter((r) => r.d < today)
    .slice(-45)
    .map((r) => { const sp = spotOn(r.d); return sp ? r.v / sp : 0; })
    .filter((x) => x > 0.9 && x < 1.2)
    .sort((a, b) => a - b);
  const lift = ratios.length ? ratios[Math.floor(ratios.length / 2)] : 1;

  /* days not stored yet get spot lifted to the retail level; stored days stay */
  if (spot.length) {
    const stored = series.gold.rows.map((r) => [r.d, r.v]);
    series.gold.rows = merge(merge([], spot.map(([d, v]) => [d, v * lift])), stored);
  }

  /* Repair the last three weeks: a stored day more than 10% away from what
     spot says it should be is a misread, not a market move — the largest
     one-day gold moves on record are about that size, and here it would
     have to persist. It is replaced in place rather than deleted, so a
     phone that cached the bad figure is corrected on its next load. */
  const repaired = [];
  const since21 = iso(Date.now() - 21 * DAY);
  for (const r of series.gold.rows) {
    if (r.d < since21 || r.d >= today) continue;
    const sp = spotOn(r.d);
    if (!sp) continue;
    const e = sp * lift;
    if (Math.abs(r.v / e - 1) > 0.10) {
      repaired.push({ d: r.d, was: r.v, now: Math.round(e * 100) / 100 });
      r.v = Math.round(e * 100) / 100;
    }
  }

  /* today: the page's figure that agrees with spot and with yesterday */
  let spotToday = spotOn(today);
  if (!spotToday) spotToday = await goldSpotNow();
  const expect = spotToday * lift;
  /* without spot, judge by the past week's median rather than yesterday
     alone, which may itself be the bad reading */
  const week = series.gold.rows.filter((r) => r.d < today).slice(-7).map((r) => r.v).sort((x, y) => x - y);
  const prev = week.length ? { v: week[Math.floor(week.length / 2)] } : null;
  const cands = (page && page.cands) || [];
  let pick = null;
  for (const c of cands) {
    const okSpot = !expect || Math.abs(c.v / expect - 1) <= 0.08;
    const okPrev = expect || !prev || Math.abs(c.v / prev.v - 1) <= 0.12;
    if (!okSpot || !okPrev) continue;
    if (!pick || Math.abs(c.v - (expect || prev.v)) < Math.abs(pick.v - (expect || prev.v))) pick = c;
  }
  let todayV = 0;
  if (pick) {
    todayV = pick.v;
    sources.gold = page.from;
  } else if (expect) {
    todayV = Math.round(expect * 100) / 100;
    sources.gold = 'spot price × usual Dubai premium';
  }
  if (todayV) series.gold.rows = merge(series.gold.rows, [[today, todayV]]);

  /* 22K, for the pavan price. It must sit where 22K normally sits against
     24K (about 92.6%); otherwise the last known ratio is used instead. */
  const lastRatio = (cur.gold22 && cur.gold22.ratio) || 0.926;
  let g22 = null;
  if (pick && page && page.c22) {
    for (const v of page.c22) {
      const r = v / pick.v;
      if (r < 0.89 || r > 0.95) continue;
      if (!g22 || Math.abs(r - lastRatio) < Math.abs(g22 / pick.v - lastRatio)) g22 = v;
    }
  }
  if (todayV) {
    gold22 = g22
      ? { d: today, v: g22, ratio: +(g22 / todayV).toFixed(4), from: 'page' }
      : { d: today, v: Math.round(todayV * lastRatio * 100) / 100, ratio: lastRatio, from: 'ratio' };
  }

  goldToday = {
    at: today,
    page: cands.map((c) => ({ v: c.v, ctx: c.ctx.slice(0, 110) })),
    picked: pick ? pick.v : null,
    used: todayV || null,
    expected: expect ? Math.round(expect * 100) / 100 : null,
    usualPremium: +((lift - 1) * 100).toFixed(2),
    repaired
  };
  console.log(`gold: ${today} = ${todayV || '—'} (${sources.gold || 'no figure'}); ` +
              `page offered ${cands.map((c) => c.v).join(', ') || 'nothing'}; expected ${goldToday.expected}; ` +
              `repaired ${repaired.length}`);
} catch (e) { console.log('gold: failed —', e.message); }

/* --- the reasons behind the big moves --- */
let events = cur.events || {};
try { events = await explainMoves(series, cur.events); }
catch (e) { console.log('why: failed —', e.message); }

/* --- write --- */
const counts = Object.entries(series).map(([k, s]) => `${k} ${s.rows.length}`).join(', ');
if (!Object.keys(sources).length && !Object.values(series).some((s) => s.rows.length)) {
  console.log('nothing to write today');
} else {
  await writeFile(new URL('gold.json', ROOT),
    JSON.stringify({
      updated: today,
      usdAed: AED_PER_USD,
      sources,
      notes: { goldHistory: goldNotes, goldToday },
      series,
      /* today's 22K rate, AED per gram — 8 g of it is a pavan */
      gold22,
      events,
      /* kept so an app that has not updated yet still finds its data */
      unit: 'AED per gram',
      purity: '24K',
      history: series.gold.rows,
      btc: series.btc.rows
    }, null, 2) + '\n');
  console.log(`gold.json: ${counts}`);
}
