'use strict';
/* Turns one year of daily candles into game prices.
   One real trading day is played in one game "day" (1 minute by default). Days are drawn at random, and every
   stock uses the same day, so sectors and the whole market still move together as they really did.
   The year's average rise or fall is taken out, so knowing last year's winners does not help a team. */
const MIN_DAYS = 40;
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const dayKey = (t) => new Date(t).toISOString().slice(0, 10);

/* candles: { SYM: [[time, open, high, low, close, volume], ...] } */
function buildDays(candles) {
  const moves = {}, dates = new Map();
  for (const sym of Object.keys(candles)) {
    const m = new Map();
    let prev = null;
    for (const [t, o, h, l, c] of candles[sym]) {
      if (![o, h, l, c].every((x) => x > 0)) continue;
      // A one-day jump above 20% is nearly always a split or demerger, not trading, so that day is left still.
      if (prev && Math.abs(Math.log(c / prev)) <= 0.2) m.set(dayKey(t), [Math.log(o / prev), Math.log(Math.max(o, h, l, c) / prev), Math.log(Math.min(o, h, l, c) / prev), Math.log(c / prev)]);
      prev = c;
    }
    if (m.size < MIN_DAYS) continue;
    moves[sym] = m;
    for (const d of m.keys()) dates.set(d, (dates.get(d) || 0) + 1);
  }
  const syms = Object.keys(moves);
  const days = [...dates].filter(([, n]) => n >= syms.length * 0.6).map(([d]) => d).sort();
  if (!syms.length || days.length < MIN_DAYS) return { days: [], bySym: {} };
  const bySym = {};
  for (const sym of syms) {
    const rows = days.map((d) => moves[sym].get(d) || null), real = rows.filter(Boolean);
    bySym[sym] = { rows, drift: real.reduce((n, r) => n + r[3], 0) / real.length, typical: real.reduce((n, r) => n + Math.abs(r[3]), 0) / real.length };
  }
  return { days, bySym };
}

/* Log price at part f (0 to 1) of a day: start, open, first extreme, other extreme, close. */
function pathAt(row, drift, f) {
  if (!row) return 0;
  const [o, h, l, c] = row, up = c >= o;
  const pts = [[0, 0], [0.1, o], [0.4, up ? l : h], [0.75, up ? h : l], [1, c]];
  let i = 1;
  while (i < 4 && f > pts[i][0]) i++;
  const [a, x] = pts[i - 1], [b, y] = pts[i];
  return x + (y - x) * (f - a) / (b - a) - drift * f;
}

function createPlayer(random = Math.random) {
  let set = { days: [], bySym: {} }, day = -1, step = 0, noise = {};
  return {
    load(candles) { set = buildDays(candles); day = -1; step = 0; noise = {}; return { days: set.days.length, symbols: Object.keys(set.bySym) }; },
    ready: () => set.days.length > 0,
    has: (sym) => !!set.bySym[sym],
    typical: (sym) => set.bySym[sym]?.typical || 0.01,
    summary: () => ({ days: set.days.length, symbols: Object.keys(set.bySym), from: set.days[0] || null, to: set.days.at(-1) || null }),
    /* Moves the game clock one tick. ticks = how many ticks one game day takes. */
    next(ticks) {
      if (day < 0 || step >= ticks) { day = Math.floor(random() * set.days.length); step = 0; }
      const from = step / ticks, to = (step + 1) / ticks;
      step++;
      return (sym) => {
        const s = set.bySym[sym];
        if (!s) return null;
        const row = s.rows[day], shake = (random() - 0.5) * s.typical * 0.12, was = noise[sym] || 0;
        noise[sym] = shake;
        return pathAt(row, s.drift, to) - pathAt(row, s.drift, from) + shake - was;
      };
    }
  };
}

/* Buying and selling by teams. Full strength at a net 5 lakh in the last minute; fades by half every 3 minutes. */
const FULL_FLOW = 500_000, FLOW_TICKS = 20, DEMAND_MAX = 0.02, FADE = Math.pow(0.5, 1 / 60);
function demandStep(ins, share, typical) {
  const f = ins.flow || (ins.flow = []);
  const net = f.reduce((n, x) => n + x[1], 0);
  ins.flow = f.map((x) => [x[0] - 1, x[1]]).filter((x) => x[0] > 0);
  const old = ins.dem || 0;
  ins.dem = clamp(old * FADE + share * typical * clamp(net / FULL_FLOW, -1, 1) / FLOW_TICKS, -DEMAND_MAX, DEMAND_MAX);
  if (Math.abs(ins.dem) < 1e-7) ins.dem = 0;
  return ins.dem - old;
}
const addFlow = (ins, value) => { (ins.flow || (ins.flow = [])).push([FLOW_TICKS, value]); };
/* The buyer pays the price that the buying itself creates, and the seller gets the lower one. */
const impact = (share, typical, value) => share * typical * Math.min(1, value / FULL_FLOW);

/* Daily prices from a CSV file: NSE, Yahoo and similar layouts with Date, Open, High, Low and Close. */
function parseCsv(text) {
  const split = (line) => (line.match(/("([^"]|"")*"|[^,]*)(,|$)/g) || []).map((x) => x.replace(/,$/, '').replace(/^"|"$/g, '').trim());
  const lines = String(text).replace(/^\ufeff/, '').split(/\r?\n/).filter((x) => x.trim());
  const head = split(lines[0] || '').map((x) => x.toLowerCase().replace(/[^a-z]/g, ''));
  const at = (...names) => head.findIndex((h) => names.includes(h));
  const ix = [at('date'), at('open', 'openprice'), at('high', 'highprice'), at('low', 'lowprice'), at('close', 'closeprice', 'price')], vol = at('volume', 'totaltradedquantity', 'vol');
  if (ix.some((i) => i < 0)) return { err: 'The file needs Date, Open, High, Low and Close columns.' };
  const num = (v) => Number(String(v).replace(/[^0-9.\-]/g, '')), out = new Map();
  for (const line of lines.slice(1)) {
    const c = split(line), raw = c[ix[0]] || '';
    const dmy = raw.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
    const t = Date.parse(dmy ? `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}T00:00:00Z` : raw + (/^\d{4}-\d\d-\d\d$/.test(raw) ? 'T00:00:00Z' : ' UTC'));
    const v = ix.slice(1).map((i) => num(c[i]));
    if (Number.isFinite(t) && v.every((x) => x > 0)) out.set(dayKey(t), [t, ...v, vol >= 0 ? num(c[vol]) || 0 : 0]);
  }
  const rows = [...out.values()].sort((a, b) => a[0] - b[0]).slice(-260);
  return rows.length < MIN_DAYS ? { err: 'Only ' + rows.length + ' days could be read. At least ' + MIN_DAYS + ' are needed.' } : { rows };
}

/* Daily rupee candles: world price x that day's USD/INR. */
function rupeeCandles(usd, fx) {
  const rates = new Map(fx.map((c) => [dayKey(c[0]), c[4]]));
  let rate = fx[0]?.[4];
  return usd.map((c) => { rate = rates.get(dayKey(c[0])) || rate; return [c[0], ...c.slice(1, 5).map((x) => Math.round(x * rate * 100) / 100), c[5]]; });
}
module.exports = { buildDays, pathAt, createPlayer, demandStep, addFlow, impact, parseCsv, rupeeCandles, MIN_DAYS };
