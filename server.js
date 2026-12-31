'use strict';

/* =====================================================================
   Panic or Profit  -  Live mock stock-trading competition  (server.js, v3)
   Udyamita, The Entrepreneurship Cell
   Competition state is in memory (+ auto-save to data.json).
   ===================================================================== */

const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { yahooProvider, technicals } = require('./stock-details');

const { createHeadlineFeed, tagHeadline, createRankTracker, createStageStream } = require('./stage');
const mailer = require('./mailer');
const { createIpoDesk } = require('./ipo');
const { createPlayer, demandStep, addFlow, impact, parseCsv, rupeeCandles } = require('./past-market');
const { emailKey, validEmail, newPassword, hashPassword, checkPassword } = require('./teams');
let pgstore;
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '8mb' }));

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');

const START_CASH = 1000000;
const LEVERAGE = 2;
const CIRCUIT_LIMIT = 0.20;
const CIRCUIT_DURATION_MS = 5 * 60_000;
const DEFAULT_FEES = { brokerage: 0.03, tax: 0.1, platform: 0.01, slippage: 0.01 }; // % of the trade value, on every buy and every sell
const BSE_GAP_MAX = 0.0008; // NSE and BSE prices never differ by more than 0.08%, so switching exchange cannot beat the charges
const TICK_MS = 3000;
const HIST_MAX = 1200;
const CANDLE_MAX = 600;
const EQ_HIST_MAX = 600;
const MAX_QTY = 100000;

/* ------------------------------ helpers ------------------------------ */
const r2 = (x) => Math.round(x * 100) / 100;
const r05 = (x) => Math.max(0.05, Math.round(x * 20) / 20);
const sha = (x) => crypto.createHash('sha256').update(String(x)).digest('hex');
const inr = (n) => '\u20B9' + Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const rid = (n) => crypto.randomBytes(n).toString('hex');

function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(a) {
  return function () {
    a |= 0;
    a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

function cleanName(s) {
  return String(s || '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
}
function cleanText(s, n) {
  return String(s || '').replace(/[<>]/g, '').trim().slice(0, n || 200);
}
function clientIp(req) {
  return String((req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')).split(',')[0].trim();
}
function istNow() {
  const d = new Date(Date.now() + 330 * 60000);
  return { date: d.toISOString().slice(0, 10), hm: d.toISOString().slice(11, 16) };
}
function csvCell(v) {
  const s = String(v === undefined || v === null ? '' : v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCsv(rows) {
  return rows.map((r) => r.map(csvCell).join(',')).join('\n');
}

/* ------------------------------ state ------------------------------ */
function defaultConfig() {
  return {
    open: false,
    singleDevice: true,
    round: 'all',
    sector: null,
    roundEndsAt: null,
    roundEnded: false,
    autoSquareOff: true,
    squareOffTime: '15:15',
    lastSquareOffDate: '',
    announcement: '',
    volMult: 1,
    priceMode: 'past', // past = 1-year data, sim = random moves, frozen = only news and hand moves
    daySeconds: 60,
    demandShare: 20, // % of the price move that comes from teams buying and selling; the rest comes from the data
    allocationLimit: 0.4,
    fees: { ...DEFAULT_FEES }
  };
}

const DB = {
  config: defaultConfig(),
  users: Object.create(null),
  news: [],
  stageFreeze: null,
  stageWhales: [],
  prediction: null,
  ipos: [],
  newsBank: [],
  walletLog: [],
  bonusCodes: {},
  modeSnap: null,
  seq: 0,
  orderSeq: 0,
  tradeSeq: 0,
  newsSeq: 0,
  audit: []
};

let SESSIONS = {};
const LOCKS = {};
let TICKNO = 0;
let BOARD_CACHE = null;

function audit(type, msg) {
  DB.audit.unshift({ t: Date.now(), type: type, msg: msg });
  if (DB.audit.length > 300) DB.audit.length = 300;
}

/* ------------------------- instruments / market ------------------------- */
const INSTR = [];
const BY = {};
const HISTORY = {};
const HISTORY_SEEDS = {};
const CANDLES = {}; // sym -> [[minute start, open, high, low, close, shares traded], ...]

/* The 20 competition stocks come from stocks.json and the 3 commodities from commodities.json. */
const STOCK_DATA = JSON.parse(fs.readFileSync(path.join(__dirname, 'stocks.json'), 'utf8'));
const COMMODITY_DATA = JSON.parse(fs.readFileSync(path.join(__dirname, 'commodities.json'), 'utf8'));
const NEWS_BANK = JSON.parse(fs.readFileSync(path.join(__dirname, 'news-bank.json'), 'utf8'));
DB.newsBank = NEWS_BANK.map((n) => ({ ...n, shownAt: null }));
const HAVE = new Set(STOCK_DATA.map((d) => d.s));
/* One year of daily candles and company numbers, loaded once before the event and then kept with the game data. */
let PAST = { loadedAt: null, source: '', candles: {}, info: {}, practice: [] }; // practice: symbols whose prices are made up
const player = createPlayer();
const pick = (arr) => arr.filter((x) => HAVE.has(x));
const baseOf = (k, d) => Number(process.env['BASE_' + k]) || d;
const N50 = ['RELIANCE','TCS','HDFCBANK','ICICIBANK','INFY','BHARTIARTL','SBIN','LT','ITC','HINDUNILVR','KOTAKBANK','AXISBANK','BAJFINANCE','MARUTI','SUNPHARMA','M&M','TITAN','ULTRACEMCO','NTPC','ONGC','POWERGRID','ASIANPAINT','COALINDIA','TATASTEEL','JSWSTEEL','HCLTECH','WIPRO','TECHM','BAJAJFINSV','NESTLEIND','ADANIENT','ADANIPORTS','GRASIM','HINDALCO','CIPLA','DRREDDY','EICHERMOT','APOLLOHOSP','BRITANNIA','TATACONSUM','SBILIFE','HDFCLIFE','INDUSINDBK','BEL','SHRIRAMFIN','TRENT','JIOFIN','ETERNAL','BAJAJ-AUTO','HEROMOTOCO','TMPV'];
const SENSEX30 = ['RELIANCE','TCS','HDFCBANK','ICICIBANK','INFY','BHARTIARTL','SBIN','LT','ITC','HINDUNILVR','KOTAKBANK','AXISBANK','BAJFINANCE','MARUTI','SUNPHARMA','M&M','TITAN','ULTRACEMCO','NTPC','POWERGRID','ASIANPAINT','TATASTEEL','HCLTECH','TECHM','BAJAJFINSV','NESTLEIND','ADANIPORTS','INDUSINDBK','ETERNAL','TRENT'];
const BANKS = ['HDFCBANK','ICICIBANK','SBIN','AXISBANK','KOTAKBANK','INDUSINDBK','BANKBARODA','PNB','FEDERALBNK','IDFCFIRSTB','AUBANK','BANDHANBNK'];
const ITS = ['TCS','INFY','HCLTECH','WIPRO','TECHM','LTIM','PERSISTENT','COFORGE','MPHASIS','OFSS'];
// Index levels are approximate until you set BASE_NIFTY, BASE_BANKNIFTY, BASE_SENSEX, BASE_NIFTYIT (env vars) to the real closing values.
const INDEX_DEFS = [
  { sym: 'NIFTY', name: 'Nifty 50', base: baseOf('NIFTY', 24000), cons: pick(N50) },
  { sym: 'BANKNIFTY', name: 'Bank Nifty', base: baseOf('BANKNIFTY', 51500), cons: pick(BANKS) },
  { sym: 'SENSEX', name: 'Sensex', base: baseOf('SENSEX', 79000), cons: pick(SENSEX30) },
  { sym: 'NIFTYIT', name: 'Nifty IT', base: baseOf('NIFTYIT', 38000), cons: pick(ITS) }
];

const tradable = (ins) => ins.kind === 'EQ' || ins.kind === 'COM';

function addInstr(o) {
  if (tradable(o)) {
    o.anchor = o.price;
    if (o.kind === 'EQ') o.gap = r2((hashStr(o.sym) % 13 - 6) / 6 * 5) / 10000; // game BSE gap, at most 0.05%
    o.raw = o.price; o.dem = 0; o.flow = []; o.cData = 0; o.cNews = 0;
    o.recent = [[Date.now(), o.price]];
    o.circuitUntil = 0;
    o.circuitDirection = null;
  }
  INSTR.push(o);
  BY[o.sym] = o;
}

/* Trading in a stock stops for 5 minutes when it moves 20% inside any 5 minutes. */
function checkCircuit(ins) {
  if (!tradable(ins)) return;
  const now = Date.now();
  // Prices set before the market opens are the starting point, not a sudden move.
  if (!DB.config.open) { ins.recent = [[now, ins.price]]; return; }
  ins.recent.push([now, ins.price]);
  while (ins.recent.length > 1 && now - ins.recent[0][0] > CIRCUIT_DURATION_MS) ins.recent.shift();
  if (now < ins.circuitUntil) return;
  const seen = ins.recent.map((x) => x[1]);
  const up = ins.price / Math.min(...seen) >= 1 + CIRCUIT_LIMIT - 1e-10, down = ins.price / Math.max(...seen) <= 1 - CIRCUIT_LIMIT + 1e-10;
  if (!up && !down) return;
  ins.circuitUntil = now + CIRCUIT_DURATION_MS;
  ins.circuitDirection = up ? 'upper' : 'lower';
  ins.recent = [[now, ins.price]];
  audit('CIRCUIT', ins.sym + ' ' + ins.circuitDirection + ' circuit triggered');
}

function setPrice(ins, p) {
  ins.price = p;
  checkCircuit(ins);
  if (p > ins.high) ins.high = p;
  if (p < ins.low) ins.low = p;
  if (ins.hi52 != null && p > ins.hi52) ins.hi52 = p;
  if (ins.lo52 != null && p < ins.lo52) ins.lo52 = p;
}

/* One share, two exchanges: BSE is the NSE price plus a small, capped gap. */
function bsePrice(ins) {
  const p = r2(Math.max(0.05, ins.price * (1 + (ins.gap || 0))));
  return Math.abs(p / ins.price - 1) > 0.001 ? ins.price : p;
}
const priceOn = (ins, ex) => (ex === 'BSE' && ins.kind === 'EQ' ? bsePrice(ins) : ins.price);

const demandShare = () => DB.config.demandShare / 100;
/* What a team really pays or gets: a large order pushes the price against itself. */
function fillPrice(ins, side, ex, qty) {
  const p = priceOn(ins, ex), k = impact(demandShare(), player.typical(ins.sym), p * qty * ins.lot);
  return Math.max(0.05, r2(p * (1 + (side === 'BUY' ? k : -k))));
}

/* Moves one price by hand (news or organiser). The data and demand then continue from the new price. */
function shock(ins, factor) {
  const next = Math.max(0.05, r2(ins.price * factor));
  ins.cNews += Math.log(next / ins.price);
  ins.anchor *= next / ins.price;
  ins.raw = next;
  setPrice(ins, next);
}

function computeDerived() {
  INDEX_DEFS.forEach((d) => {
    let s = 0;
    d.cons.forEach((c) => { s += BY[c].price / BY[c].base - 1; });
    setPrice(BY[d.sym], r2(d.base * (1 + s / d.cons.length)));
  });
}

function lazyHist(ins) {
  const t = Date.now(), step = 60000;
  const ref = ins.prev !== undefined ? ins.prev : ins.open;
  const pts = ins.kind === 'EQ' && !ins.ipo ? [ins.open, ins.high, ins.low, ins.price] : [ref, ins.price];
  return pts.map((p, i) => [t - (pts.length - 1 - i) * step, p]);
}

/* One-minute candles built from the prices teams actually trade at. */
function addCandle(ins, traded) {
  const a = CANDLES[ins.sym] || (CANDLES[ins.sym] = []);
  const minute = Math.floor(Date.now() / 60000) * 60000;
  let c = a[a.length - 1];
  if (!c || c[0] !== minute) {
    const open = c ? c[4] : ins.price;
    c = [minute, open, Math.max(open, ins.price), Math.min(open, ins.price), ins.price, 0];
    a.push(c);
    if (a.length > CANDLE_MAX) a.shift();
  }
  if (ins.price > c[2]) c[2] = ins.price;
  if (ins.price < c[3]) c[3] = ins.price;
  c[4] = ins.price;
  if (traded) c[5] += traded;
}

function pushHist(ins) {
  addCandle(ins);
  const a = HISTORY[ins.sym];
  if (!a) return;
  const last = a[a.length - 1];
  if (last && last[1] === ins.price) return;
  a.push([Date.now(), ins.price]);
  if (a.length > HIST_MAX) { const removed = a.length - HIST_MAX; a.splice(0, removed); HISTORY_SEEDS[ins.sym] = Math.max(0, (HISTORY_SEEDS[ins.sym] || 0) - removed); }
}

function buildMarket() {
  INSTR.length = 0;
  Object.keys(BY).forEach((k) => delete BY[k]);
  Object.keys(HISTORY).forEach((k) => delete HISTORY[k]);
  Object.keys(HISTORY_SEEDS).forEach((k) => delete HISTORY_SEEDS[k]);
  Object.keys(CANDLES).forEach((k) => delete CANDLES[k]);

  // With 1-year data loaded, every share starts at its last real closing price.
  const start = STOCK_DATA.map((d) => {
    const c = PAST.candles[d.s], last = c && c.at(-1), before = c && c.at(-2);
    return last && before ? { ...d, o: last[1], h: last[2], l: last[3], p: last[4], pc: before[4] } : d;
  });
  start.forEach((d) => {
    addInstr({
      sym: d.s, name: d.n, mkt: 'IN', sector: d.sec, kind: 'EQ', lot: 1,
      base: d.p, price: d.p, open: d.o || d.p, prev: d.pc || d.p, high: d.h || d.p, low: d.l || d.p,
      hi52: null, lo52: null, vol: 0.002, turnover: d.t || 0, n500: !!d.n5
    });
  });

  INDEX_DEFS.forEach((d) => {
    if (!d.cons.length) d.cons = STOCK_DATA.slice().sort((x, y) => y.t - x.t).slice(0, 10).map((x) => x.s);
    const chg = d.cons.reduce((sum, c) => sum + (BY[c].price / BY[c].prev - 1), 0) / d.cons.length;
    const prev = r2(d.base / (1 + chg));
    addInstr({
      sym: d.sym, name: d.name, mkt: 'IDX', sector: 'Index', kind: 'IDX', lot: 1,
      base: d.base, price: d.base, open: prev, prev: prev, high: d.base, low: d.base,
      hi52: null, lo52: null, vol: 0
    });
  });

  COMMODITY_DATA.forEach((d) => {
    addInstr({
      sym: d.s, name: d.n, unit: d.unit, mkt: 'COM', sector: 'Commodities', kind: 'COM', lot: 1,
      base: d.p, price: d.p, open: d.pc, prev: d.pc, high: Math.max(d.p, d.pc), low: Math.min(d.p, d.pc), hi52: null, lo52: null, vol: 0.0014, turnover: 0
    });
  });

  computeDerived();

  INSTR.forEach((ins) => {
    if (ins.kind !== 'EQ') { HISTORY[ins.sym] = lazyHist(ins); HISTORY_SEEDS[ins.sym] = HISTORY[ins.sym].length; }
  });
}

buildMarket();

function addIpoInstrument(sym, name, issuePrice, listPrice) {
  const ins = {
    sym: sym, name: name, mkt: 'IN', sector: 'IPO', kind: 'EQ', lot: 1,
    base: listPrice, price: listPrice, open: issuePrice,
    high: Math.max(issuePrice, listPrice), low: Math.min(issuePrice, listPrice),
    hi52: Math.max(issuePrice, listPrice), lo52: Math.min(issuePrice, listPrice),
    vol: 0.0035, turnover: 0, ipo: true
  };
  addInstr(ins);
  HISTORY[sym] = [[Date.now() - TICK_MS, issuePrice], [Date.now(), listPrice]];
  HISTORY_SEEDS[sym] = HISTORY[sym].length;
  return ins;
}

function removeIpoInstruments() {
  for (let i = INSTR.length - 1; i >= 0; i--) {
    if (INSTR[i].ipo) {
      delete BY[INSTR[i].sym];
      delete HISTORY[INSTR[i].sym];
      delete CANDLES[INSTR[i].sym];
      INSTR.splice(i, 1);
    }
  }
}

function depthOf(ins) {
  const rnd = mulberry32(hashStr(ins.sym) * 31 + TICKNO);
  const step = Math.max(0.05, r05(ins.price * 0.0002));
  const bids = [], asks = [];
  for (let i = 1; i <= 5; i++) {
    bids.push({ p: r2(Math.max(0.05, ins.price - step * i)), q: Math.floor(50 + rnd() * 950) });
    asks.push({ p: r2(ins.price + step * i), q: Math.floor(50 + rnd() * 950) });
  }
  return { bids: bids, asks: asks };
}

function instrView(ins, withDepth) {
  const ref = ins.prev !== undefined ? ins.prev : ins.open;
  const chg = ins.price - ref;
  const o = {
    sym: ins.sym, name: ins.name, mkt: ins.mkt, sector: ins.sector, kind: ins.kind, lot: ins.lot,
    ltp: ins.price, open: ins.open, prev: ref, high: ins.high, low: ins.low, hi52: ins.hi52, lo52: ins.lo52,
    chg: r2(chg), chgPct: ref ? r2(chg / ref * 100) : 0
  };
  if (ins.kind === 'EQ') o.bse = bsePrice(ins);
  if (tradable(ins)) o.impact = demandShare() * player.typical(ins.sym);
  if (ins.unit) o.unit = ins.unit;
  o.ipo = !!ins.ipo;
  if (tradable(ins) && ins.circuitUntil > Date.now()) {
    o.circuit = { direction: ins.circuitDirection, until: ins.circuitUntil };
  } else o.circuit = null;
  if (withDepth && ins.kind !== 'IDX') o.depth = depthOf(ins);
  return o;
}

/* ------------------------------ users ------------------------------ */
function normUser(u) {
  u.positions = u.positions || {};
  u.bonus = Number(u.bonus) || 0;
  u.ipoHeld = Number(u.ipoHeld) || 0;
  u.fees = Object.assign({ brokerage: 0, tax: 0, platform: 0, slippage: 0 }, u.fees);
  u.orders = u.orders || [];
  u.trades = u.trades || [];
  u.watchlist = u.watchlist || [];
  u.alerts = u.alerts || [];
  u.notifs = u.notifs || [];
  u.equityHist = u.equityHist || [];
  u.nseq = u.nseq || 0;
  u.noticeRead = u.noticeRead || 0;
  u.noticeMuted = u.noticeMuted === true;
  if (typeof u.cash !== 'number') u.cash = START_CASH;
  if (typeof u.capital !== 'number') u.capital = START_CASH;
  u.ipoBlocked = u.ipoBlocked || 0;
  u.realized = u.realized || 0;
  u.feesPaid = u.feesPaid || 0;
  u.tradeCount = u.tradeCount || 0;
  u.team = u.team || '';
  u.recent = [];
  return u;
}

function makeUser(name, email, password) {
  DB.seq++;
  const id = 'TEAM-' + String(DB.seq).padStart(2, '0');
  const u = normUser({
    id: id, name: name, team: name, email: email, passHash: hashPassword(password), createdAt: Date.now(),
    banned: false, disabled: false, lastSeen: 0, lastIp: '',
    watchlist: ['RELIANCE', 'TCS', 'GOLD']
  });
  DB.users[id] = u;
  if (DB.modeSnap) DB.modeSnap.eq[id] = START_CASH;
  return u;
}
const teamByEmail = (email) => { const k = emailKey(email); return k ? Object.values(DB.users).find((u) => emailKey(u.email) === k) : undefined; };
const teamByName = (name) => Object.values(DB.users).find((u) => u.name.toLowerCase() === String(name).toLowerCase());
const eachTeam = (fn) => Object.values(DB.users).forEach(fn);
const notifyAll = (msg, type) => eachTeam((u) => { if (!u.disabled) notify(u, msg, type); });

/* Every rupee an organiser, bonus code or poll adds or removes is written here. */
function walletEntry(u, amount, reason, by) {
  DB.walletLog.unshift({ t: Date.now(), id: u.id, team: u.name, amount: r2(amount), reason, by, after: r2(u.cash) });
  if (DB.walletLog.length > 1000) DB.walletLog.length = 1000;
}

function notify(u, msg, type) {
  u.nseq++;
  u.notifs.unshift({ id: u.nseq, t: Date.now(), msg: msg, type: type || 'info' });
  if (u.notifs.length > 40) u.notifs.length = 40;
  if (u.email && mailer.configured() && ['alert', 'broadcast'].includes(type)) {
    queueNoticeEmail({ to: u.email, name: u.name, subject: 'Panic or Profit notification', text: msg });
  }
}
const noticeEmails = [];
let sendingNotices = false;
function queueNoticeEmail(message) {
  noticeEmails.push(message);
  if (sendingNotices) return;
  sendingNotices = true;
  setImmediate(async () => {
    try {
      while (noticeEmails.length) {
        const batch = noticeEmails.splice(0, 5);
        await Promise.all(batch.map(async (mail) => {
          const result = await mailer.sendMail(mail);
          if (!result.ok) console.error('Notification email delivery failed.');
        }));
      }
    } finally { sendingNotices = false; }
  });
}

function equityOf(u) {
  let e = u.cash + u.ipoBlocked + u.ipoHeld;
  Object.keys(u.positions).forEach((k) => {
    const p = u.positions[k];
    const ins = BY[p.sym];
    if (!p.qty || !ins) return;
    if (p.product === 'CNC') e += p.qty * ins.price * ins.lot;
    else e += p.margin + (ins.price - p.avg) * p.qty * ins.lot;
  });
  return e;
}

function killSessions(uid) {
  Object.keys(SESSIONS).forEach((t) => { if (SESSIONS[t] === uid) delete SESSIONS[t]; });
}

/* ------------------------------ trading engine ------------------------------ */
function charges(turnover) {
  const f = DB.config.fees, part = (k) => r2(turnover * f[k] / 100);
  const bill = { brokerage: part('brokerage'), tax: part('tax'), platform: part('platform'), slippage: part('slippage') };
  bill.total = r2(bill.brokerage + bill.tax + bill.platform + bill.slippage);
  return bill;
}

/* Pure simulation on copies; returns {err} or the new state to commit. */
function simulate(u, ins, product, side, qty, price) {
  const key = ins.sym + '|' + product;
  const old = u.positions[key] || { sym: ins.sym, product: product, qty: 0, avg: 0, margin: 0 };
  const pos = { sym: old.sym, product: old.product, qty: old.qty, avg: old.avg, margin: old.margin };
  let cash = u.cash, realized = 0;
  const m = ins.lot;
  const turnover = price * qty * m;
  const bill = charges(turnover), fees = bill.total;
  const dir = side === 'BUY' ? 1 : -1;

  if (product === 'CNC') {
    if (side === 'BUY') {
      const cost = turnover + fees;
      if (cash < cost - 1e-9) return { err: 'Insufficient funds. Required ' + inr(cost) + ', available ' + inr(cash) + '.' };
      cash -= cost;
      const tq = pos.qty + qty;
      pos.avg = (pos.avg * pos.qty + price * qty) / tq;
      pos.qty = tq;
    } else {
      if (pos.qty < qty) return { err: 'Insufficient holdings. You hold ' + pos.qty + ' (delivery short-selling is not allowed; use Intraday to short).' };
      realized = (price - pos.avg) * qty * m;
      cash += turnover - fees;
      pos.qty -= qty;
      if (pos.qty === 0) pos.avg = 0;
    }
  } else {
    let remaining = qty;
    if (pos.qty !== 0 && Math.sign(pos.qty) !== dir) {
      const closeQ = Math.min(remaining, Math.abs(pos.qty));
      const rel = pos.margin * closeQ / Math.abs(pos.qty);
      const pnl = (price - pos.avg) * closeQ * m * Math.sign(pos.qty);
      realized += pnl;
      cash += rel + pnl;
      pos.margin -= rel;
      pos.qty += dir * closeQ;
      remaining -= closeQ;
      if (pos.qty === 0) { pos.avg = 0; pos.margin = 0; }
    }
    cash -= fees;
    if (remaining > 0) {
      const mg = price * remaining * m / LEVERAGE;
      if (cash < mg - 1e-9) return { err: 'Insufficient margin. Required ' + inr(mg + fees) + ' (2x leverage), available ' + inr(u.cash) + '.' };
      cash -= mg;
      pos.margin += mg;
      const aq = Math.abs(pos.qty);
      pos.avg = aq === 0 ? price : (pos.avg * aq + price * remaining) / (aq + remaining);
      pos.qty += dir * remaining;
    }
  }
  return { key: key, pos: pos, cash: cash, realized: realized, fees: fees, bill: bill, turnover: turnover };
}

function allocationError(u, ins, proposed) {
  if (!tradable(ins)) return null;
  const team = String(u.team || '').trim().toLowerCase();
  const members = team ? Object.values(DB.users).filter((member) => String(member.team || '').trim().toLowerCase() === team) : [u];
  let equity = 0, before = 0, after = 0;
  for (const member of members) {
    equity += equityOf(member);
    for (const p of Object.values(member.positions)) {
      if (p.sym === ins.sym) before += Math.abs(p.qty) * ins.price * ins.lot;
    }
  }
  after = before - Math.abs((u.positions[proposed.key] || {}).qty || 0) * ins.price * ins.lot +
    Math.abs(proposed.pos.qty) * ins.price * ins.lot;
  // Existing over-limit positions may always be reduced.
  if (after <= before + 1e-7) return null;
  const old = u.positions[proposed.key];
  const contribution = (p) => !p || !p.qty ? 0 : p.product === 'CNC'
    ? p.qty * ins.price * ins.lot
    : p.margin + (ins.price - p.avg) * p.qty * ins.lot;
  const postEquity = equity + proposed.cash - u.cash + contribution(proposed.pos) - contribution(old);
  const limit = DB.config.allocationLimit === 0.3 ? 0.3 : 0.4;
  if (!(postEquity > 0) || after > postEquity * limit + 1e-7) {
    return 'Stock exposure would exceed ' + Math.round(limit * 100) + '% of ' + (team ? 'team' : 'account') + ' net worth.';
  }
  return null;
}

function resetCircuits() {
  for (const ins of INSTR) {
    if (!tradable(ins)) continue;
    ins.recent = [[Date.now(), ins.price]];
    ins.circuitUntil = 0;
    ins.circuitDirection = null;
  }
}
function circuitError(ins) {
  if (!tradable(ins) || ins.circuitUntil <= Date.now()) return null;
  return (ins.circuitDirection === 'upper' ? 'Upper' : 'Lower') + ' circuit active for ' + ins.sym +
    '. Trading resumes at ' + new Date(ins.circuitUntil).toISOString() + '.';
}

function commitTrade(u, ins, product, side, qty, price, r, orderType, note, ex) {
  u.cash = r.cash;
  if (r.pos.qty === 0) delete u.positions[r.key];
  else u.positions[r.key] = r.pos;
  u.realized += r.realized;
  u.feesPaid = r2(u.feesPaid + r.fees);
  Object.keys(u.fees).forEach((k) => { u.fees[k] = r2(u.fees[k] + r.bill[k]); });
  addCandle(ins, qty);
  u.tradeCount++;
  const tr = {
    id: 'T' + (++DB.tradeSeq), t: Date.now(), sym: ins.sym, name: ins.name,
    side: side, product: product, type: orderType, qty: qty, lot: ins.lot,
    price: price, value: r2(r.turnover), fees: r.fees, bill: r.bill, ex: ex, pnl: r2(r.realized), note: note || ''
  };
  u.trades.unshift(tr);
  if (u.trades.length > 500) u.trades.length = 500;
  return tr;
}

function modeError(ins, product, isExit) {
  if (isExit) return null;
  const c = DB.config;
  if (c.sector && ins.sector !== c.sector) return 'Sector challenge is live: only ' + c.sector + ' instruments can be traded.';
  if (c.round === 'R1') {
    if (product !== 'CNC') return 'Round 1 allows only Delivery orders.';
  } else if (c.round === 'R2') {
    if (product !== 'MIS') return 'Round 2 allows only Intraday orders.';
  }
  return null;
}

function closeable(u, ins, product, side) {
  const p = u.positions[ins.sym + '|' + product];
  if (!p || !p.qty) return 0;
  if (product === 'CNC') return side === 'SELL' ? p.qty : 0;
  return (side === 'BUY' ? p.qty < 0 : p.qty > 0) ? Math.abs(p.qty) : 0;
}

function executeOrder(u, o, ins, price, immediate) {
  const halt = circuitError(ins);
  if (halt) return { err: halt };
  let qty = o.qty;
  if (o.reduceOnly) {
    const c = closeable(u, ins, o.product, o.side);
    if (c <= 0) {
      o.status = 'CANCELLED';
      o.reason = 'No open position to exit.';
      return { err: o.reason };
    }
    qty = Math.min(qty, c);
  }
  const r = simulate(u, ins, o.product, o.side, qty, price);
  if (!r.err) r.err = allocationError(u, ins, r);
  if (r.err) {
    if (!immediate) {
      o.status = 'REJECTED';
      o.reason = r.err;
      notify(u, 'Order rejected: ' + o.side + ' ' + o.sym + '. ' + r.err, 'danger');
    }
    return { err: r.err };
  }
  addFlow(ins, (o.side === 'BUY' ? 1 : -1) * r.turnover);
  const short = o.side === 'SELL' && o.product !== 'CNC' && (u.positions[r.key]?.qty || 0) <= 0;
  const tr = commitTrade(u, ins, o.product, o.side, qty, price, r, o.type, o.reduceOnly ? 'EXIT' : '', o.ex);
  if (r.turnover >= 500_000) {
    DB.stageWhales.unshift({ t: tr.t, team: u.team || 'Independent trader', sym: tr.sym,
      side: short ? 'SHORTED' : o.side === 'BUY' ? 'BOUGHT' : 'SOLD', value: tr.value, price: tr.price });
    DB.stageWhales.length = Math.min(DB.stageWhales.length, 12);
  }
  o.status = 'EXECUTED';
  o.fillPrice = price;
  o.filledAt = Date.now();
  o.filledQty = qty;
  o.tradeId = tr.id;
  notify(u, o.type + ' ' + o.side + ' ' + qty + ' ' + o.sym + ' (' + o.ex + ') executed @ ' + inr(price) + (tr.pnl ? ' (P&L ' + inr(tr.pnl) + ')' : ''), tr.pnl < 0 ? 'warn' : 'success');
  return { ok: true, trade: tr };
}

function placeOrder(u, b) {
  const ins = BY[String(b.sym || '').toUpperCase()];
  if (!ins || ins.kind === 'IDX') return { err: 'Unknown or non-tradable instrument.' };
  const side = String(b.side || '').toUpperCase();
  if (side !== 'BUY' && side !== 'SELL') return { err: 'Side must be BUY or SELL.' };
  const product = String(b.product || 'CNC').toUpperCase();
  if (product !== 'CNC' && product !== 'MIS') return { err: 'Product must be Delivery (CNC) or Intraday (MIS).' };
  const ex = ins.kind === 'COM' ? 'MCX' : String(b.ex || 'NSE').toUpperCase();
  if (ins.kind === 'EQ' && ex !== 'NSE' && ex !== 'BSE') return { err: 'Exchange must be NSE or BSE.' };
  const type = String(b.type || 'MARKET').toUpperCase();
  if (type !== 'MARKET' && type !== 'LIMIT' && type !== 'SL') return { err: 'Order type must be MARKET, LIMIT or SL.' };
  const qty = Math.floor(Number(b.qty));
  if (!(qty >= 1)) return { err: 'Quantity must be at least 1.' };
  if (qty > MAX_QTY) return { err: 'Quantity exceeds the allowed maximum.' };
  if (u.banned) return { err: 'Your account is suspended from trading. Contact the organisers.' };
  if (!DB.config.open) return { err: 'Market is closed. Orders are accepted only while the market is open.' };
  const halt = circuitError(ins);
  if (halt) return { err: halt };

  const reduceOnly = !!b.reduceOnly;
  const exitQty = closeable(u, ins, product, side);
  const merr = modeError(ins, product, reduceOnly || exitQty >= qty);
  if (merr) return { err: merr };

  let price = null, trigger = null;
  if (type === 'LIMIT') {
    price = r2(Number(b.price));
    if (!(price > 0)) return { err: 'Enter a valid limit price.' };
  }
  if (type === 'SL') {
    trigger = r2(Number(b.trigger));
    if (!(trigger > 0)) return { err: 'Enter a valid trigger price.' };
    if (side === 'SELL' && trigger >= priceOn(ins, ex)) return { err: 'Stop-loss SELL trigger must be below the current price (' + inr(priceOn(ins, ex)) + ').' };
    if (side === 'BUY' && trigger <= priceOn(ins, ex)) return { err: 'Stop-loss BUY trigger must be above the current price (' + inr(priceOn(ins, ex)) + ').' };
  }

  const now = Date.now();
  u.recent = (u.recent || []).filter((t) => now - t < 60000);
  u.recent.push(now);
  if (u.recent.length === 26) audit('FLAG', u.id + ' (' + u.name + ') placed 25+ orders in one minute.');
  if (u.orders.filter((o) => o.status === 'OPEN').length >= 40) return { err: 'Too many open orders (max 40). Cancel some first.' };

  const o = {
    id: 'O' + (++DB.orderSeq), t: now, sym: ins.sym, name: ins.name,
    side: side, product: product, type: type, ex: ex, qty: qty, price: price, trigger: trigger,
    reduceOnly: reduceOnly, status: 'OPEN', ltpAtPlace: priceOn(ins, ex)
  };

  let fp = null;
  if (type === 'MARKET') fp = fillPrice(ins, side, ex, reduceOnly ? Math.min(qty, exitQty) : qty);
  else if (type === 'LIMIT') fp = limitFill(ins, side, price, ex, qty);

  if (fp !== null) {
    const res = executeOrder(u, o, ins, fp, true);
    if (res.err) return { err: res.err };
    u.orders.unshift(o);
    trimOrders(u);
    return { ok: true, order: o, trade: res.trade, executed: true };
  }

  u.orders.unshift(o);
  trimOrders(u);
  notify(u, o.type + ' ' + o.side + ' ' + o.qty + ' ' + o.sym + ' placed (' + (type === 'LIMIT' ? 'limit ' + inr(price) : 'trigger ' + inr(trigger)) + ').', 'info');
  return { ok: true, order: o, executed: false };
}

function limitFill(ins, side, limit, ex, qty) {
  const p = priceOn(ins, ex), f = fillPrice(ins, side, ex, qty);
  if (side === 'BUY') return p <= limit ? Math.min(f, limit) : null;
  return p >= limit ? Math.max(f, limit) : null;
}

function trimOrders(u) {
  if (u.orders.length > 200) {
    const open = u.orders.filter((o) => o.status === 'OPEN');
    const rest = u.orders.filter((o) => o.status !== 'OPEN').slice(0, 200 - open.length);
    u.orders = open.concat(rest).sort((a, b) => b.t - a.t);
  }
}

function processOrders() {
  Object.keys(DB.users).forEach((id) => {
    const u = DB.users[id];
    u.orders.forEach((o) => {
      if (o.status !== 'OPEN') return;
      if (u.banned) { o.status = 'CANCELLED'; o.reason = 'Account suspended.'; return; }
      const ins = BY[o.sym];
      if (!ins) { o.status = 'CANCELLED'; return; }
      if (circuitError(ins)) return;
      let fp = null;
      if (o.type === 'LIMIT') fp = limitFill(ins, o.side, o.price, o.ex, o.qty);
      else if (o.type === 'SL') {
        const p = priceOn(ins, o.ex);
        if ((o.side === 'SELL' && p <= o.trigger) || (o.side === 'BUY' && p >= o.trigger)) fp = fillPrice(ins, o.side, o.ex, o.qty);
      }
      if (fp !== null) executeOrder(u, o, ins, fp, false);
    });
  });
}

function processAlerts() {
  Object.keys(DB.users).forEach((id) => {
    const u = DB.users[id];
    if (!u.alerts.length) return;
    u.alerts = u.alerts.filter((a) => {
      const ins = BY[a.sym];
      if (!ins) return false;
      if ((a.dir === 'ABOVE' && ins.price >= a.price) || (a.dir === 'BELOW' && ins.price <= a.price)) {
        notify(u, 'Price alert: ' + a.sym + ' is ' + (a.dir === 'ABOVE' ? 'above ' : 'below ') + inr(a.price) + ' (LTP ' + inr(ins.price) + ').', 'alert');
        return false;
      }
      return true;
    });
  });
}

function closePosition(u, p, note) {
  const ins = BY[p.sym];
  if (!ins || !p.qty) return false;
  const side = p.qty > 0 ? 'SELL' : 'BUY';
  const price = ins.price;
  const r = simulate(u, ins, p.product, side, Math.abs(p.qty), price);
  if (r.err) return false;
  const q = Math.abs(p.qty);
  const tr = commitTrade(u, ins, p.product, side, q, price, r, 'MARKET', note, ins.kind === 'COM' ? 'MCX' : 'NSE');
  notify(u, note + ': ' + side + ' ' + q + ' ' + ins.sym + ' @ ' + inr(price) + ' (P&L ' + inr(tr.pnl) + ')', 'warn');
  return true;
}

function squareOffAll(note) {
  let n = 0;
  Object.keys(DB.users).forEach((id) => {
    const u = DB.users[id];
    Object.keys(u.positions).forEach((k) => {
      const p = u.positions[k];
      if (p && p.product === 'MIS' && p.qty) {
        if (closePosition(u, p, note)) n++;
      }
    });
    u.orders.forEach((o) => {
      if (o.status === 'OPEN' && o.product === 'MIS') { o.status = 'CANCELLED'; o.reason = note; }
    });
  });
  return n;
}

function marginCalls() {
  Object.keys(DB.users).forEach((id) => {
    const u = DB.users[id];
    Object.keys(u.positions).forEach((k) => {
      const p = u.positions[k];
      const ins = p && BY[p.sym];
      if (!p || p.product !== 'MIS' || !p.qty || !ins) return;
      const pnl = (ins.price - p.avg) * p.qty * ins.lot;
      if (pnl <= -0.9 * p.margin) closePosition(u, p, 'MARGIN CALL');
    });
  });
}

/* ------------------------------ market tick ------------------------------ */
/* The mode in force: without loaded data the game falls back to random moves so the event never stands still. */
const activeMode = () => (DB.config.priceMode === 'past' && !player.ready() ? 'sim' : DB.config.priceMode);
function stepPrices() {
  const mode = activeMode();
  if (mode === 'frozen') { INSTR.forEach((ins) => { ins.flow = []; }); return; }
  const move = mode === 'past' ? player.next(Math.max(1, Math.round(DB.config.daySeconds * 1000 / TICK_MS))) : () => null;
  const vm = DB.config.volMult || 1, share = demandShare(), common = (Math.random() - 0.5) * 0.0012;
  INSTR.forEach((ins) => {
    if (!tradable(ins)) return;
    let m = move(ins.sym); // null: random mode, or a share without past data such as a new IPO
    if (m === null) m = (ins.kind === 'EQ' ? common * 0.7 : 0) + (Math.random() + Math.random() - 1) * ins.vol + Math.log(ins.anchor / ins.price) * 0.002;
    if (ins.circuitUntil > Date.now()) return;
    const d = demandStep(ins, share, player.typical(ins.sym));
    m *= (1 - share) * vm;
    ins.cData += m;
    if (r2(ins.raw) !== ins.price) ins.raw = ins.price;
    ins.raw = Math.max(0.05, ins.raw * Math.exp(m + d));
    setPrice(ins, r2(ins.raw));
    if (ins.kind === 'EQ') ins.gap = Math.max(-BSE_GAP_MAX, Math.min(BSE_GAP_MAX, ins.gap + (Math.random() - 0.5) * 0.00015));
  });
  computeDerived();
}

function sampleEquity() {
  const t = Date.now();
  Object.keys(DB.users).forEach((id) => {
    const u = DB.users[id];
    u.equityHist.push([t, r2(equityOf(u))]);
    if (u.equityHist.length > EQ_HIST_MAX) u.equityHist.splice(0, u.equityHist.length - EQ_HIST_MAX);
  });
}

function checkTimers() {
  const c = DB.config;
  const now = Date.now();
  if (c.roundEndsAt && now >= c.roundEndsAt) {
    c.roundEndsAt = null;
    c.roundEnded = true;
    c.open = false;
    const n = squareOffAll('ROUND END SQUARE-OFF');
    DB.news.unshift({ id: ++DB.newsSeq, t: now, headline: 'Round ended. Market closed. ' + n + ' intraday position(s) squared off.', target: 'ALL', pct: 0, system: true });
    audit('ROUND', 'Round timer expired. Market closed, ' + n + ' MIS positions squared off.');
  }
  if (c.autoSquareOff && c.open) {
    const ist = istNow();
    if (ist.hm === c.squareOffTime && c.lastSquareOffDate !== ist.date) {
      c.lastSquareOffDate = ist.date;
      const n = squareOffAll('AUTO SQUARE-OFF ' + c.squareOffTime);
      DB.news.unshift({ id: ++DB.newsSeq, t: now, headline: 'Auto square-off at ' + c.squareOffTime + ' IST: ' + n + ' intraday position(s) closed.', target: 'ALL', pct: 0, system: true });
      audit('SQUAREOFF', 'Auto square-off executed (' + n + ' positions).');
    }
  }
}

function tick() {
  TICKNO++;
  ipoDesk.tick();
  if (DB.config.open) {
    stepPrices();
    INSTR.forEach(pushHist);
    processAlerts();
    processOrders();
    marginCalls();
  }
  if (TICKNO % 5 === 0) sampleEquity();
  checkTimers();
}

/* ------------------------------ leaderboard / views ------------------------------ */
function computeBoard() {
  const t = Date.now();
  if (BOARD_CACHE && t - BOARD_CACHE.t < 1500) return BOARD_CACHE.v;

  const rows = Object.keys(DB.users).map((k) => DB.users[k]).filter((u) => !u.banned && !u.disabled).map((u) => {
    const eq = equityOf(u);
    const pnl = eq - u.capital;
    const snap = DB.modeSnap ? DB.modeSnap.eq[u.id] : undefined;
    const base = snap === undefined ? u.capital : snap;
    return {
      id: u.id, name: u.name, team: u.team, equity: r2(eq), pnl: r2(pnl), bonus: r2(u.bonus), tradePnl: r2(pnl - u.bonus),
      pct: r2(pnl / u.capital * 100), modePnl: DB.modeSnap ? r2(eq - base) : null, trades: u.tradeCount
    };
  });
  rows.sort((a, b) => b.pnl - a.pnl);
  rows.forEach((r, i) => { r.rank = i + 1; });

  const teamMap = Object.create(null);
  rows.forEach((r) => {
    if (!r.team) return;
    const tm = teamMap[r.team] || (teamMap[r.team] = { team: r.team, members: 0, pnl: 0, equity: 0 });
    tm.members++;
    tm.pnl += r.pnl;
    tm.equity += r.equity;
  });
  const teams = Object.keys(teamMap).map((k) => {
    const x = teamMap[k];
    return { team: x.team, members: x.members, pnl: r2(x.pnl), equity: r2(x.equity), pct: r2(x.pnl / (x.members * START_CASH) * 100) };
  }).sort((a, b) => b.pnl - a.pnl);
  teams.forEach((x, i) => { x.rank = i + 1; });

  let modeRows = [];
  if (DB.modeSnap) {
    modeRows = rows.map((r) => ({ id: r.id, name: r.name, team: r.team, modePnl: r.modePnl })).sort((a, b) => b.modePnl - a.modePnl);
    modeRows.forEach((r, i) => { r.rank = i + 1; });
  }

  const v = { ts: t, open: DB.config.open, mode: modeInfo(), rows: rows.slice(0, 300), teams: teams, modeRows: modeRows.slice(0, 100), total: rows.length };
  BOARD_CACHE = { t: t, v: v };
  return v;
}

function publicBoard() {
  const frozen = DB.stageFreeze;
  return frozen ? { ...frozen.board, open: DB.config.open, mode: modeInfo(), frozenAt: frozen.at } : computeBoard();
}

function stageTeams(board = computeBoard()) {
  const capitals = new Map();
  for (const u of Object.values(DB.users)) {
    if (!u.team || u.banned || u.disabled) continue;
    capitals.set(u.team, (capitals.get(u.team) || 0) + u.capital);
  }
  return board.teams.map(({ team, rank, equity, pnl, members }) => {
    const label = /^(.*?)\s+\(([^()]+)\)$/.exec(team);
    const capital = capitals.get(team);
    return { key: team, name: label?.[1] || team, college: label?.[2] || '', members, rank, equity,
      pct: capital > 0 ? r2(pnl / capital * 100) : null };
  });
}

function modeInfo() {
  const c = DB.config;
  return { round: c.round, sector: c.sector, roundEndsAt: c.roundEndsAt, roundEnded: c.roundEnded };
}

function meView(u) {
  const eq = equityOf(u);
  const positions = [];
  let marginUsed = 0, invested = 0, unrealized = 0;

  Object.keys(u.positions).forEach((k) => {
    const p = u.positions[k];
    const ins = BY[p.sym];
    if (!p.qty || !ins) return;
    const pnl = (ins.price - p.avg) * p.qty * ins.lot;
    const basis = Math.abs(p.avg * p.qty * ins.lot);
    unrealized += pnl;
    if (p.product === 'MIS') marginUsed += p.margin;
    else invested += p.avg * p.qty * ins.lot;
    positions.push({
      key: k, sym: p.sym, name: ins.name, mkt: ins.mkt, product: p.product,
      qty: p.qty, avg: r2(p.avg), ltp: ins.price, lot: ins.lot,
      pnl: r2(pnl), pnlPct: basis ? r2(pnl / basis * 100) : 0,
      value: r2(ins.price * Math.abs(p.qty) * ins.lot), margin: r2(p.margin || 0)
    });
  });

  const board = publicBoard();
  const me = board.rows.find((r) => r.id === u.id);
  const pr = DB.prediction ? predView(u) : null;

  return {
    user: { id: u.id, name: u.name, team: u.team, banned: u.banned },
    cash: r2(u.cash), equity: r2(eq), capital: r2(u.capital),
    pnl: r2(eq - u.capital), pct: r2((eq - u.capital) / u.capital * 100),
    marginUsed: r2(marginUsed), invested: r2(invested), unrealized: r2(unrealized),
    realized: r2(u.realized), feesPaid: r2(u.feesPaid), fees: u.fees, bonus: r2(u.bonus), ipoBlocked: r2(u.ipoBlocked), ipoHeld: r2(u.ipoHeld),
    rank: me ? me.rank : null, totalPlayers: board.total, modePnl: me ? me.modePnl : null, frozenAt: board.frozenAt ?? null,
    positions: positions, orders: u.orders.slice(0, 100), trades: u.trades.slice(0, 200),
    allocationLimit: DB.config.allocationLimit, feeRates: DB.config.fees,
    wallet: DB.walletLog.filter((w) => w.id === u.id).slice(0, 20).map(({ t, amount, reason }) => ({ t, amount, reason })),
    watchlist: u.watchlist, alerts: u.alerts, notifs: u.notifs.slice(0, 25), noticeRead: u.noticeRead, noticeMuted: u.noticeMuted,
    unreadNotices: u.notifs.filter((n) => n.id > u.noticeRead).length,
    equityHist: u.equityHist, ipos: ipoDesk.teamView(u), prediction: pr, mode: modeInfo(), open: DB.config.open, leverage: LEVERAGE
  };
}

function predView(u) {
  const p = DB.prediction;
  const out = { id: p.id, question: p.question, options: p.options, bonus: p.bonus, status: p.status, myVote: p.votes[u.id] || null, answer: p.answer || null };
  if (p.status !== 'OPEN') {
    out.counts = {};
    p.options.forEach((o) => { out.counts[o] = 0; });
    Object.keys(p.votes).forEach((k) => { out.counts[p.votes[k]]++; });
  }
  return out;
}

/* ------------------------------ auth ------------------------------ */
function auth(req, res, next) {
  const tk = req.headers['x-token'] || req.query.token;
  const uid = tk && SESSIONS[sha(tk)];
  const u = uid && DB.users[uid];
  if (!u || u.disabled) return res.status(401).json({ error: 'Session expired. Please log in again.' });
  u.lastSeen = Date.now();
  u.lastIp = clientIp(req);
  req.u = u;
  req.token = tk;
  next();
}

function adminAuth(req, res, next) {
  const k = req.headers['x-admin-key'] || req.query.key;
  if (!k || k !== ADMIN_PASSWORD) return res.status(401).json({ error: 'Invalid admin password.' });
  next();
}

function issueToken(u) {
  if (DB.config.singleDevice) killSessions(u.id);
  const tk = rid(24);
  SESSIONS[sha(tk)] = u.id; // only a hash is kept, so teams stay signed in after a server restart
  return tk;
}

function lockCheck(key) {
  const L = LOCKS[key];
  if (L && L.until && L.until > Date.now()) return Math.ceil((L.until - Date.now()) / 1000);
  return 0;
}

function lockFail(key) {
  const L = LOCKS[key] || (LOCKS[key] = { n: 0, until: 0 });
  L.n++;
  if (L.n >= 5) { L.n = 0; L.until = Date.now() + 60000; }
}

// Persist successful mutations before reporting success to the client.
app.use('/api', (req, res, next) => {
  if (req.method !== 'POST') return next();
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode >= 400 || body?.ok === false) return json(body);
    void persistState().then(() => json(body), () => {
      res.status(503);
      json({ error: 'Could not save changes. Check current state before retrying.' });
    });
    return res;
  };
  next();
});

const addNews = (headline, target) => {
  DB.news.unshift({ id: ++DB.newsSeq, t: Date.now(), headline, target, pct: 0, system: true });
  if (DB.news.length > 60) DB.news.length = 60;
};
const ipoDesk = createIpoDesk({
  DB, notify, notifyAll, audit, addNews, inr, symbolTaken: (sym) => !!BY[sym],
  listInstrument: (i) => { addIpoInstrument(i.sym, i.name, i.cutoff, i.listPrice); addCandle(BY[i.sym]); }
});

app.post('/api/notifications', auth, (req, res) => {
  const { muted, readThrough } = req.body || {};
  if (typeof muted === 'boolean') req.u.noticeMuted = muted;
  if (Number.isSafeInteger(readThrough) && readThrough >= 0) {
    req.u.noticeRead = Math.max(req.u.noticeRead, Math.min(readThrough, req.u.nseq));
  }
  res.json({ ok: true, noticeMuted: req.u.noticeMuted, noticeRead: req.u.noticeRead });
});

/* ------------------------------ public routes ------------------------------ */
app.get('/healthz', (req, res) => res.json({ ok: true, t: Date.now() }));

app.get('/api/config', (req, res) => {
  res.json({
    event: 'Panic or Profit \u00B7 Udyamita',
    feeRates: DB.config.fees,
    open: DB.config.open,
    startCash: START_CASH,
    leverage: LEVERAGE,
    mode: modeInfo()
  });
});

app.post('/api/login', (req, res) => {
  const b = req.body || {};
  const ip = clientIp(req);
  const u = teamByEmail(b.email);
  const lk = u ? u.id + ':' + ip : 'ip:' + ip;
  const wait = lockCheck(lk);
  if (wait) return res.status(429).json({ error: 'Too many failed attempts. Try again in ' + wait + ' seconds.' });
  if (!checkPassword(String(b.password || '').trim().slice(0, 100), u && u.passHash)) {
    lockFail(lk);
    audit('LOGIN_FAIL', 'Failed team login from ' + ip);
    return res.status(400).json({ error: 'Wrong Gmail or password.' });
  }
  delete LOCKS[lk];

  if (u.disabled) return res.status(403).json({ error: 'This account has been disabled. Please contact the organisers.' });
  u.lastIp = ip;
  u.lastSeen = Date.now();
  const token = issueToken(u);
  audit('LOGIN', u.id + ' (' + u.name + ') logged in from ' + ip);
  res.json({ token: token, user: { id: u.id, name: u.name, team: u.team } });
});

app.post('/api/logout', auth, (req, res) => {
  delete SESSIONS[sha(req.token)];
  res.json({ ok: true });
});

let MOV = { t: 0, v: null };
function movers() {
  const t = Date.now();
  if (MOV.v && t - MOV.t < 3000) return MOV.v;
  const a = INSTR.filter((i) => i.kind === 'EQ').map((i) => instrView(i, false)).sort((x, y) => y.chgPct - x.chgPct);
  MOV = { t: t, v: { up: a.slice(0, 8), down: a.slice(-8).reverse() } };
  return MOV.v;
}

app.get('/api/prices', (req, res) => {
  res.json({
    ts: Date.now(), tick: TICKNO, open: DB.config.open, mode: modeInfo(), 
    announcement: DB.config.announcement,
    squareOffTime: DB.config.autoSquareOff ? DB.config.squareOffTime : null,
    instruments: INSTR.filter((i) => i.kind !== 'EQ' || i.ipo).map((i) => instrView(i, false)),
    movers: movers(),
    news: DB.news.slice(0, 30)
  });
});

app.get('/api/sectors', (req, res) => {
  const m = {};
  INSTR.forEach((i) => { if (i.kind === 'EQ' && !i.ipo) m[i.sector] = (m[i.sector] || 0) + 1; });
  res.json({ sectors: Object.keys(m).sort().map((k) => ({ name: k, count: m[k] })) });
});

app.get('/api/market', (req, res) => {
  const q = String(req.query.q || '').trim().toUpperCase().slice(0, 30);
  const sec = String(req.query.sector || '');
  const sort = String(req.query.sort || 'pop');
  const limit = Math.max(1, Math.min(300, parseInt(req.query.limit, 10) || 50));
  let a = INSTR.filter((i) => (q ? tradable(i) : i.kind === 'EQ' && !i.ipo) && (!sec || i.sector === sec));
  if (q) {
    a = a.map((i) => {
      const s = i.sym.toUpperCase(), n = i.name.toUpperCase();
      const sc = s === q ? 4 : s.indexOf(q) === 0 ? 3 : n.indexOf(q) === 0 ? 2 : (s.indexOf(q) >= 0 || n.indexOf(q) >= 0) ? 1 : 0;
      return { i: i, sc: sc };
    }).filter((x) => x.sc).sort((x, y) => y.sc - x.sc || (y.i.turnover || 0) - (x.i.turnover || 0)).map((x) => x.i);
  } else if (sort === 'az') a.sort((x, y) => (x.sym < y.sym ? -1 : 1));
  else if (sort === 'gain' || sort === 'loss') {
    const c = (i) => (i.prev ? (i.price - i.prev) / i.prev : 0);
    a.sort((x, y) => (sort === 'gain' ? c(y) - c(x) : c(x) - c(y)));
  } else if (sort === 'price') a.sort((x, y) => y.price - x.price);
  else a.sort((x, y) => (y.n500 ? 1 : 0) - (x.n500 ? 1 : 0) || (y.turnover || 0) - (x.turnover || 0));
  res.json({ total: a.length, items: a.slice(0, limit).map((i) => instrView(i, false)) });
});

app.get('/api/quotes', (req, res) => {
  const syms = String(req.query.syms || '').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean).slice(0, 60);
  const dep = req.query.depth === '1' && syms.length === 1;
  res.json({ items: syms.map((x) => BY[x]).filter(Boolean).map((i) => instrView(i, dep)) });
});

/* Charts and company numbers come from the saved 1-year data, so the event needs no outside website. */
const detailsCache = new Map();
app.get('/api/stock/:symbol/details', (req, res) => {
  const sym = req.params.symbol.trim().toUpperCase(), ins = BY[sym], past = PAST.candles[sym];
  if (!ins || !tradable(ins) || ins.ipo) return res.json({ status: 'unsupported' });
  if (!past) return res.json({ status: 'unavailable', error: 'Past prices are not loaded yet.' });
  const k = ins.kind === 'COM' ? ins.base / past.at(-1)[4] : 1, key = sym + '|' + k + '|' + PAST.loadedAt;
  if (!detailsCache.has(key)) {
    const d = k === 1 ? past : past.map((c) => [c[0], ...c.slice(1, 5).map((x) => r2(x * k)), c[5]]), t = technicals(d), info = PAST.info[sym] || {};
    if (detailsCache.size > 60) detailsCache.clear();
    detailsCache.set(key, { status: 'ok', symbol: sym, source: PAST.source, practice: PAST.practice.includes(sym), asOf: PAST.loadedAt, candles: { d }, technicals: t && t.technicals, series: t && t.series, fundamentals: info.fundamentals || null, profile: info.profile || null });
  }
  res.json(detailsCache.get(key));
});

app.get('/api/candles/:sym', (req, res) => {
  const sym = String(req.params.sym || '').toUpperCase();
  if (!BY[sym]) return res.status(404).json({ error: 'Unknown instrument.' });
  res.json({ sym, candles: CANDLES[sym] || [] });
});

app.get('/api/history/:sym', (req, res) => {
  const sym = String(req.params.sym || '').toUpperCase();
  const ins = BY[sym];
  if (!ins) return res.status(404).json({ error: 'Unknown instrument.' });
  if (!HISTORY[sym]) { HISTORY[sym] = lazyHist(ins); HISTORY_SEEDS[sym] = HISTORY[sym].length; }
  res.json({ sym: sym, points: HISTORY[sym], seedCount: HISTORY_SEEDS[sym] || 0 });
});

app.get('/api/leaderboard', (req, res) => res.json(publicBoard()));

const trackStageRanks = createRankTracker();
const hasCollegeLogo = fs.existsSync(path.join(__dirname, 'public', 'college-logo.png'));
const stageFeed = createHeadlineFeed({ enabled: process.env.STAGE_RSS_DISABLED !== '1' });
function stageSnapshot() {
  const now = Date.now();
  const quote = (ins) => {
    const { sym, ltp, chg, chgPct } = instrView(ins, false);
    return { sym, ltp, chg, chgPct };
  };
  const equities = INSTR.filter(tradable);
  const stocks = equities.map(quote);
  const allStocks = stocks;
  const ordered = [...allStocks].sort((a, b) => b.chgPct - a.chgPct || a.sym.localeCompare(b.sym));
  const instruments = [...equities, BY.NIFTY, BY.BANKNIFTY, BY.SENSEX];
  const known = new Set(instruments.map((ins) => ins.sym));
  const eventNews = DB.news.slice(0, 12).map(({ headline, t, target }) =>
    ({ headline, t, tag: known.has(target?.toUpperCase()) ? target.toUpperCase() : tagHeadline(headline, instruments), source: 'Event desk' }));
  const rss = stageFeed.headlines().map(({ headline, t }) =>
    ({ headline, t, tag: tagHeadline(headline, instruments), source: 'Economic Times' }));
  const frozen = DB.stageFreeze;
  const teams = frozen?.teams || stageTeams();
  const breaking = DB.news.find((n) => n.stageBreaking);
  return {
    now, roundEndsAt: DB.config.roundEndsAt, ipo: ipoDesk.stageView(),
    open: DB.config.open, announcement: DB.config.announcement,
    indices: [BY.NIFTY, BY.SENSEX].map(quote), stocks,
    gainers: ordered.filter((p) => p.chgPct > 0).slice(0, 3),
    losers: ordered.filter((p) => p.chgPct < 0).reverse().slice(0, 3),
    moverCount: allStocks.length,
    collegeLogo: hasCollegeLogo, teams: trackStageRanks(teams), teamCount: teams.length, frozenAt: frozen?.at ?? null,
    whales: DB.stageWhales,
    news: eventNews.concat(rss).sort((a, b) => b.t - a.t).slice(0, 24),
    rssAvailable: rss.length > 0,
    breaking: breaking && now - breaking.t < 5000 ? { id: breaking.stageBreaking, t: breaking.t, headline: breaking.headline } : null
  };
}
const stageStream = createStageStream(stageSnapshot);
app.get('/api/stage/stream', (req, res) => {
  void stageFeed.refresh();
  stageStream.connect(req, res);
});
setInterval(() => {
  if (!stageStream.watching()) return;
  void stageFeed.refresh();
  stageStream.publish();
}, 1500);

/* ------------------------------ participant routes ------------------------------ */
app.get('/api/me', auth, (req, res) => {
  res.json(meView(req.u));
});

app.post('/api/trade', auth, (req, res) => {
  const r = placeOrder(req.u, req.body || {});
  if (r.err) return res.status(400).json({ error: r.err });
  res.json(r);
});

app.post('/api/order/cancel', auth, (req, res) => {
  const o = req.u.orders.find((x) => x.id === String((req.body || {}).id));
  if (!o) return res.status(404).json({ error: 'Order not found.' });
  if (o.status !== 'OPEN') return res.status(400).json({ error: 'Only open orders can be cancelled.' });
  o.status = 'CANCELLED';
  o.reason = 'Cancelled by you.';
  res.json({ ok: true });
});

app.post('/api/watchlist', auth, (req, res) => {
  const b = req.body || {};
  const sym = String(b.sym || '').toUpperCase();
  if (!BY[sym]) return res.status(400).json({ error: 'Unknown instrument.' });
  const u = req.u;
  const i = u.watchlist.indexOf(sym);
  if (b.on && i < 0) {
    if (u.watchlist.length >= 40) return res.status(400).json({ error: 'Watchlist is full (max 40).' });
    u.watchlist.push(sym);
  }
  if (!b.on && i >= 0) u.watchlist.splice(i, 1);
  res.json({ ok: true, watchlist: u.watchlist });
});

app.post('/api/alert', auth, (req, res) => {
  const b = req.body || {};
  const sym = String(b.sym || '').toUpperCase();
  const price = r2(Number(b.price));
  const dir = String(b.dir || '').toUpperCase();
  if (!BY[sym]) return res.status(400).json({ error: 'Unknown instrument.' });
  if (!(price > 0) || (dir !== 'ABOVE' && dir !== 'BELOW')) return res.status(400).json({ error: 'Enter a valid alert price and direction.' });
  if (req.u.alerts.length >= 20) return res.status(400).json({ error: 'Maximum 20 alerts.' });
  req.u.alerts.push({ id: 'A' + rid(3), sym: sym, price: price, dir: dir, t: Date.now() });
  res.json({ ok: true, alerts: req.u.alerts });
});

app.post('/api/alert/remove', auth, (req, res) => {
  const id = String((req.body || {}).id);
  req.u.alerts = req.u.alerts.filter((a) => a.id !== id);
  res.json({ ok: true, alerts: req.u.alerts });
});

app.post('/api/bonus', auth, (req, res) => {
  const code = String((req.body || {}).code || '').trim().toUpperCase();
  const bc = DB.bonusCodes[code];
  const u = req.u;
  if (!code || !bc) return res.status(400).json({ error: 'Invalid bonus code.' });
  if (bc.used.indexOf(u.id) >= 0) return res.status(400).json({ error: 'You have already redeemed this code.' });
  if (bc.maxUses > 0 && bc.used.length >= bc.maxUses) return res.status(400).json({ error: 'This code has reached its redemption limit.' });
  bc.used.push(u.id);
  u.cash += bc.amount;
  u.bonus = r2(u.bonus + bc.amount);
  walletEntry(u, bc.amount, 'Bonus code ' + code, 'Bonus code');
  notify(u, 'Bonus code redeemed: +' + inr(bc.amount), 'success');
  audit('BONUS', u.id + ' redeemed ' + code + ' (+' + inr(bc.amount) + ')');
  res.json({ ok: true, amount: bc.amount });
});

app.post('/api/predict', auth, (req, res) => {
  const p = DB.prediction;
  const opt = String((req.body || {}).option || '');
  if (!p || p.status !== 'OPEN') return res.status(400).json({ error: 'No prediction poll is open right now.' });
  if (p.options.indexOf(opt) < 0) return res.status(400).json({ error: 'Invalid option.' });
  if (p.votes[req.u.id]) return res.status(400).json({ error: 'You have already voted in this poll.' });
  p.votes[req.u.id] = opt;
  res.json({ ok: true, prediction: predView(req.u) });
});

app.post('/api/ipo/bid', auth, (req, res) => {
  const b = req.body || {};
  const r = ipoDesk.bid(req.u, String(b.id || ''), b.lots, b.price);
  if (r.err) return res.status(400).json({ error: r.err });
  res.json({ ok: true, ipos: ipoDesk.teamView(req.u) });
});

/* ------------------------------ admin routes ------------------------------ */
app.post('/api/admin/login', (req, res) => {
  const ip = clientIp(req);
  const lk = 'admin:' + ip;
  const wait = lockCheck(lk);
  if (wait) return res.status(429).json({ error: 'Too many attempts. Try again in ' + wait + ' seconds.' });
  if (!ADMIN_PASSWORD || String((req.body || {}).password || '') !== ADMIN_PASSWORD) {
    lockFail(lk);
    return res.status(401).json({ error: 'Invalid admin password.' });
  }
  delete LOCKS[lk];
  res.json({ ok: true });
});

/* ------------------------------ 1-year data ------------------------------ */
const provider = yahooProvider();
let loadingPast = false;
const pastStatus = () => ({ loadedAt: PAST.loadedAt, source: PAST.source, loading: loadingPast, practice: PAST.practice, ...player.summary(), missing: INSTR.filter((i) => tradable(i) && !i.ipo && !player.has(i.sym)).map((i) => i.sym), active: activeMode() });
const gameStarted = () => DB.tradeSeq > 0 || DB.ipos.some((i) => i.status === 'LISTED') || Object.values(DB.users).some((u) => Object.keys(u.positions).length);

/* Uses new data. Starting prices change only while no team has traded. */
async function usePast(next) {
  const before = PAST;
  PAST = next;
  if (!player.load(PAST.candles).days) { PAST = before; player.load(PAST.candles); return false; }
  detailsCache.clear();
  if (!gameStarted()) rebuildMarket();
  await savePast();
  return true;
}
/* Commodity prices set by the organisers stay when the market is rebuilt. */
function rebuildMarket() {
  const keep = COMMODITY_DATA.map((d) => [d.s, BY[d.s].base]);
  buildMarket();
  keep.forEach(([sym, p]) => { const ins = BY[sym]; ins.price = ins.raw = ins.base = ins.anchor = p; ins.high = Math.max(ins.high, p); ins.low = Math.min(ins.low, p); ins.recent = [[Date.now(), p]]; });
  BOARD_CACHE = null; MOV.t = 0;
}

app.post('/api/admin/load-past', adminAuth, async (req, res) => {
  if (DB.config.open) return res.status(400).json({ error: 'Close the market first.' });
  if (loadingPast) return res.status(409).json({ error: 'Data is already loading.' });
  loadingPast = true;
  const candles = {}, info = {}, failed = [];
  const twice = async (fn) => { try { return await fn(); } catch { await new Promise((r) => setTimeout(r, 700)); return fn(); } };
  try {
    const fx = await twice(() => provider.chart('INR=X', '1y', '1d')).catch(() => null);
    const jobs = STOCK_DATA.map((d) => async () => {
      candles[d.s] = await twice(() => provider.chart(d.s + '.NS', '1y', '1d'));
      info[d.s] = await provider.summary(d.s + '.NS').catch(() => PAST.info[d.s] || {}); // company numbers are optional
    }).concat(COMMODITY_DATA.map((d) => async () => {
      if (!fx) throw new Error('No USD/INR rate.');
      candles[d.s] = rupeeCandles(await twice(() => provider.chart(d.y, '1y', '1d')), fx);
    }));
    const names = STOCK_DATA.concat(COMMODITY_DATA).map((d) => d.s);
    let n = 0;
    await Promise.all([0, 1, 2].map(async () => { while (n < jobs.length) { const i = n++; try { await jobs[i](); } catch { failed.push(names[i]); } } }));
    if (DB.config.open) return res.status(400).json({ error: 'The market was opened while loading. Close it and load again.' });
    // Keep earlier data for anything that did not come this time.
    if (!Object.keys(candles).length || !await usePast({ loadedAt: Date.now(), source: 'Yahoo Finance', candles: { ...PAST.candles, ...candles }, info: { ...PAST.info, ...info }, practice: PAST.practice.filter((s) => !candles[s]) })) {
      return res.status(502).json({ error: 'Yahoo Finance did not give any data. Try again later, or upload CSV files.' });
    }
    audit('DATA', '1-year data loaded for ' + Object.keys(candles).length + ' of ' + names.length);
    res.json({ ok: true, loaded: Object.keys(candles).length, failed });
  } catch { res.status(500).json({ error: 'The data could not be saved. Try again.' }); }
  finally { loadingPast = false; }
});

app.post('/api/admin/past-csv', adminAuth, async (req, res) => {
  const files = Array.isArray(req.body?.files) ? req.body.files.slice(0, 30) : [], candles = {}, problems = [];
  if (DB.config.open) return res.status(400).json({ error: 'Close the market first.' });
  const known = STOCK_DATA.concat(COMMODITY_DATA).map((d) => d.s);
  const practice = [];
  if (req.body?.practice === true) for (const s of known) files.push({ name: s + '.csv', text: fs.readFileSync(path.join(__dirname, 'practice-data', s + '-PRACTICE.csv'), 'utf8') });
  for (const f of files) {
    const name = String(f.name || '').slice(0, 100), sym = name.toUpperCase().split(/[^A-Z0-9]+/).find((x) => known.includes(x));
    if (!sym) { problems.push(name + ': the file name must contain the symbol, for example RELIANCE.csv'); continue; }
    const r = parseCsv(f.text);
    if (r.err) { problems.push(name + ': ' + r.err); continue; }
    candles[sym] = r.rows;
    if (/^[^\r\n]*PRACTICE DATA/i.test(String(f.text))) practice.push(sym);
  }
  try {
    if (!Object.keys(candles).length || !await usePast({ loadedAt: Date.now(), source: practice.length === 23 ? 'Practice data' : 'Uploaded files', candles: { ...PAST.candles, ...candles }, info: PAST.info, practice: PAST.practice.filter((s) => !candles[s]).concat(practice) })) return res.status(400).json({ error: problems[0] || 'No usable file.' });
    audit('DATA', 'CSV data loaded for ' + Object.keys(candles).join(', '));
    res.json({ ok: true, loaded: Object.keys(candles).length, problems });
  } catch { res.status(500).json({ error: 'The data could not be saved. Try again.' }); }
});

app.get('/api/admin/state', adminAuth, (req, res) => {
  const now = Date.now();
  const online = {};
  Object.keys(SESSIONS).forEach((t) => { online[SESSIONS[t]] = true; });
  const ipMap = {};
  const users = Object.keys(DB.users).sort().map((k) => {
    const u = DB.users[k];
    const eq = equityOf(u);
    if (u.lastIp) (ipMap[u.lastIp] = ipMap[u.lastIp] || []).push(u.id);
    return {
      id: u.id, name: u.name, email: u.email, bonus: r2(u.bonus), ipoBlocked: r2(u.ipoBlocked), feesPaid: r2(u.feesPaid),
      cash: r2(u.cash), equity: r2(eq), pnl: r2(eq - u.capital),
      banned: u.banned, disabled: u.disabled, online: !!online[u.id],
      lastSeen: u.lastSeen, lastIp: u.lastIp, trades: u.tradeCount,
      openOrders: u.orders.filter((o) => o.status === 'OPEN').length
    };
  });
  const sharedIps = Object.keys(ipMap).filter((ip) => ipMap[ip].length > 1).map((ip) => ({ ip: ip, users: ipMap[ip] }));
  const bonusCodes = Object.keys(DB.bonusCodes).map((c) => ({
    code: c, amount: DB.bonusCodes[c].amount, maxUses: DB.bonusCodes[c].maxUses, used: DB.bonusCodes[c].used.length
  }));

  let pred = null;
  if (DB.prediction) {
    const p = DB.prediction;
    const counts = {};
    p.options.forEach((o) => { counts[o] = 0; });
    Object.keys(p.votes).forEach((k) => { counts[p.votes[k]]++; });
    pred = {
      id: p.id, question: p.question, options: p.options, bonus: p.bonus,
      status: p.status, answer: p.answer, counts: counts,
      votes: Object.keys(p.votes).length, winners: p.winners || 0
    };
  }

  res.json({
    now: now, stageFrozenAt: DB.stageFreeze?.at ?? null, config: DB.config, past: pastStatus(), users: users, sharedIps: sharedIps,
    bonusCodes: bonusCodes, prediction: pred, ipos: ipoDesk.adminView(), newsBank: DB.newsBank, walletLog: DB.walletLog.slice(0, 200),
    instruments: INSTR.filter(tradable).map((i) => ({ sym: i.sym, name: i.name, sector: i.sector, price: i.price, bse: i.kind === 'EQ' ? bsePrice(i) : null, chgPct: instrView(i, false).chgPct, fromData: r2((Math.exp(i.cData) - 1) * 100), fromDemand: r2((Math.exp(i.dem) - 1) * 100), fromNews: r2((Math.exp(i.cNews) - 1) * 100) })),
    feeTotals: Object.values(DB.users).reduce((t, u) => { Object.keys(t).forEach((k) => { t[k] = r2(t[k] + u.fees[k]); }); return t; }, { brokerage: 0, tax: 0, platform: 0, slippage: 0 }),
    news: DB.news.slice(0, 30), audit: DB.audit.slice(0, 120),
    sectors: Array.from(new Set(INSTR.filter((i) => i.kind === 'EQ' && !i.ipo).map((i) => i.sector))).sort(),
    stats: {
      users: users.length, online: Object.keys(online).length,
      trades: DB.tradeSeq, orders: DB.orderSeq,
      equityTotal: r2(users.reduce((s, x) => s + x.equity, 0))
    },
    leverage: LEVERAGE, startCash: START_CASH
  });
});

/* A target is ALL (every stock), a sector, "Commodities" or one symbol. */
function matchTarget(ins, target) {
  if (!tradable(ins)) return false;
  const t = String(target || '').trim().toUpperCase();
  if (t === 'ALL') return ins.kind === 'EQ';
  return ins.sector.toUpperCase() === t || ins.sym === t;
}
function readImpacts(list) {
  if (!Array.isArray(list) || list.length > 12) return { err: 'Add up to 12 price moves.' };
  const out = [];
  for (const x of list) {
    const target = cleanText(x && x.target, 30), pct = r2(Number(x && x.pct));
    if (!target) continue;
    if (!Number.isFinite(pct) || Math.abs(pct) > 25) return { err: 'Price moves must be from -25% to +25%.' };
    if (!INSTR.some((ins) => matchTarget(ins, target))) return { err: 'Unknown sector or stock: ' + target };
    if (pct) out.push({ target, pct });
  }
  return { impacts: out };
}
function applyImpacts(impacts) {
  const hit = new Set();
  // One stock can be named by itself and through its sector; the direct mention wins.
  INSTR.forEach((ins) => {
    const m = impacts.filter((x) => matchTarget(ins, x.target));
    if (!m.length) return;
    const best = m.find((x) => x.target.toUpperCase() === ins.sym) || m.find((x) => x.target.toUpperCase() !== 'ALL') || m[0];
    shock(ins, 1 + best.pct / 100);
    hit.add(ins.sym);
  });
  computeDerived();
  INSTR.forEach(pushHist);
  MOV.t = 0;
  return hit.size;
}
function publishNews(headline, impacts, breaking) {
  const hit = applyImpacts(impacts);
  DB.news.unshift({ id: ++DB.newsSeq, t: Date.now(), headline, impacts, target: impacts[0] ? impacts[0].target : '', pct: impacts[0] ? impacts[0].pct : 0, ...(breaking ? { stageBreaking: crypto.randomUUID() } : {}) });
  if (DB.news.length > 60) DB.news.length = 60;
  notifyAll('News: ' + headline, 'news');
  audit('NEWS', headline + ' [' + (impacts.map((x) => x.target + ' ' + (x.pct > 0 ? '+' : '') + x.pct + '%').join(', ') || 'no price move') + ']');
  return hit;
}

function takeModeSnapshot() {
  const c = DB.config;
  if (c.round === 'all' && !c.sector) { DB.modeSnap = null; return; }
  const eq = {};
  Object.keys(DB.users).forEach((k) => { eq[k] = r2(equityOf(DB.users[k])); });
  DB.modeSnap = { key: c.round + '|' + (c.sector || ''), at: Date.now(), eq: eq };
}

function resetTradingState(wipeUsers) {
  if (wipeUsers) { DB.users = Object.create(null); DB.seq = 0; SESSIONS = {}; }
  Object.keys(DB.users).forEach((k) => {
    const u = DB.users[k];
    u.cash = START_CASH; u.capital = START_CASH;
    u.positions = {}; u.orders = []; u.trades = []; u.alerts = [];
    u.equityHist = []; u.notifs = []; u.ipoBlocked = 0;
    u.realized = 0; u.bonus = 0; u.ipoHeld = 0; u.fees = { brokerage: 0, tax: 0, platform: 0, slippage: 0 }; u.feesPaid = 0; u.tradeCount = 0; u.recent = [];
  });
  rebuildMarket();
  ipoDesk.resetAll(); DB.walletLog = []; DB.newsBank.forEach((n) => { n.shownAt = null; });
  DB.prediction = null; DB.news = []; DB.modeSnap = null;
  DB.stageFreeze = null; DB.stageWhales = [];
  DB.orderSeq = 0; DB.tradeSeq = 0; DB.newsSeq = 0;
  Object.keys(DB.bonusCodes).forEach((c) => { DB.bonusCodes[c].used = []; });
  const c = DB.config;
  c.open = false; c.round = 'all'; c.sector = null;
  c.roundEndsAt = null; c.roundEnded = false; c.announcement = ''; c.lastSquareOffDate = '';
  BOARD_CACHE = null;
}

app.post('/api/admin/action', adminAuth, (req, res) => {
  const b = req.body || {};
  const a = String(b.action || '');
  const c = DB.config;
  const fail = (m) => res.status(400).json({ error: m });
  const ok = (extra) => { BOARD_CACHE = null; res.json(Object.assign({ ok: true }, extra || {})); };
  let u;

  switch (a) {
    case 'market': {
      c.open = !!b.open;
      if (c.open) { c.roundEnded = false; INSTR.forEach(checkCircuit); }
      if (!c.open) void saveCandles().catch(() => {});
      audit('MARKET', 'Market ' + (c.open ? 'OPENED' : 'CLOSED'));
      return ok();
    }
    case 'setSingleDevice': {
      c.singleDevice = !!b.on;
      audit('ACCESS', 'Single-device lock ' + (c.singleDevice ? 'ON' : 'OFF'));
      return ok();
    }
    case 'createTeam': case 'bulkTeams': {
      const rows = a === 'createTeam' ? [{ name: b.name, email: b.email, password: b.password }]
        : String(b.text || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean).slice(0, 60).map((x) => { const p = x.split(/[,\t]/); return { name: p[0], email: p[1], password: p[2] }; });
      if (!rows.length) return fail('Write at least one team, one on each line.');
      const ready = [], names = new Set(), mails = new Set();
      for (const [n, r] of rows.entries()) {
        const at = rows.length > 1 ? 'Line ' + (n + 1) + ': ' : '';
        const name = cleanName(r.name), email = String(r.email || '').trim(), password = String(r.password || '').trim() || newPassword();
        if (name.length < 2) return fail(at + 'Enter the team name.');
        if (!validEmail(email)) return fail(at + 'Enter a valid Gmail address.');
        if (password.length < 6 || password.length > 100) return fail(at + 'The password must have at least 6 characters.');
        if (teamByName(name) || names.has(name.toLowerCase())) return fail(at + 'A team named "' + name + '" already exists.');
        if (teamByEmail(email) || mails.has(emailKey(email))) return fail(at + 'This Gmail is already used by another team.');
        names.add(name.toLowerCase()); mails.add(emailKey(email));
        ready.push({ name, email, password });
      }
      const created = ready.map((r) => { const t = makeUser(r.name, r.email, r.password); return { id: t.id, ...r }; });
      audit('USER', 'Created ' + created.length + ' team(s): ' + created.map((t) => t.name).join(', '));
      return ok({ created });
    }
    case 'editTeam': {
      u = DB.users[String(b.id || '').toUpperCase()];
      if (!u) return fail('Team not found.');
      const name = cleanName(b.name), email = String(b.email || '').trim(), other = teamByName(name), mailOwner = teamByEmail(email);
      if (name.length < 2) return fail('Enter the team name.');
      if (!validEmail(email)) return fail('Enter a valid Gmail address.');
      if (other && other !== u) return fail('Another team already has this name.');
      if (mailOwner && mailOwner !== u) return fail('This Gmail is already used by another team.');
      audit('USER', u.id + ' changed: ' + u.name + ' to ' + name);
      u.name = name; u.team = name; u.email = email;
      return ok();
    }
    case 'resetPassword': {
      u = DB.users[String(b.id || '').toUpperCase()];
      if (!u) return fail('Team not found.');
      const password = String(b.password || '').trim() || newPassword();
      if (password.length < 6 || password.length > 100) return fail('The password must have at least 6 characters.');
      u.passHash = hashPassword(password);
      killSessions(u.id);
      audit('USER', 'Password reset for ' + u.name);
      return ok({ id: u.id, name: u.name, email: u.email, password });
    }
    case 'setDisabled': {
      u = DB.users[String(b.id || '').toUpperCase()];
      if (!u) return fail('Team not found.');
      u.disabled = !!b.on;
      if (u.disabled) killSessions(u.id);
      audit('USER', u.id + (u.disabled ? ' disabled' : ' enabled'));
      return ok();
    }
    case 'ban': {
      u = DB.users[String(b.id || '').toUpperCase()];
      if (!u) return fail('Team not found.');
      u.banned = !!b.on;
      if (u.banned) u.orders.forEach((o) => { if (o.status === 'OPEN') { o.status = 'CANCELLED'; o.reason = 'Account suspended.'; } });
      audit('USER', u.id + (u.banned ? ' BANNED (disqualified)' : ' unbanned'));
      return ok();
    }
    case 'deleteUser': {
      u = DB.users[String(b.id || '').toUpperCase()];
      if (!u) return fail('Team not found.');
      killSessions(u.id);
      DB.ipos.forEach((i) => { if (!i.results) delete i.bids[u.id]; });
      delete DB.users[u.id];
      audit('USER', 'Deleted ' + u.id);
      return ok();
    }
    case 'wallet': {
      const mode = String(b.mode || ''), value = r2(Number(b.amount)), reason = cleanText(b.reason, 80), all = b.id === 'ALL';
      if (!['add', 'deduct', 'set'].includes(mode)) return fail('Choose add, deduct or set.');
      if (!Number.isFinite(value) || value < 0 || value > 1e9 || (mode !== 'set' && value === 0)) return fail('Enter a correct amount.');
      if (!reason) return fail('Write a reason. The team will see it.');
      const targets = all ? Object.values(DB.users) : [DB.users[String(b.id || '').toUpperCase()]];
      if (!targets[0]) return fail('Team not found.');
      const skipped = [];
      let n = 0;
      targets.forEach((t) => {
        const amt = mode === 'add' ? value : mode === 'deduct' ? -value : r2(value - t.cash);
        if (r2(t.cash + amt) < 0) { skipped.push(t.name); return; }
        if (!amt) return;
        t.cash = r2(t.cash + amt);
        if (b.countInRank === false) t.capital = r2(t.capital + amt); else t.bonus = r2(t.bonus + amt);
        walletEntry(t, amt, reason, 'Admin');
        notify(t, inr(Math.abs(amt)) + (amt > 0 ? ' added to' : ' taken from') + ' your wallet: ' + reason, amt > 0 ? 'success' : 'warn');
        n++;
      });
      if (!all && skipped.length) return fail(skipped[0] + ' has only ' + inr(targets[0].cash) + ' in cash. Cash cannot go below zero.');
      audit('WALLET', mode + ' ' + inr(value) + ' for ' + (all ? n + ' teams' : targets[0].name) + ': ' + reason);
      return ok({ affected: n, skipped });
    }
    case 'broadcast': {
      const msg = cleanText(b.message, 200);
      if (!msg) return fail('Write a message first.');
      const one = b.id && b.id !== 'ALL' ? DB.users[String(b.id).toUpperCase()] : null;
      if (b.id && b.id !== 'ALL' && !one) return fail('Team not found.');
      if (one) notify(one, msg, 'broadcast'); else notifyAll(msg, 'broadcast');
      if (b.banner && !one) c.announcement = msg;
      audit('NOTIFY', 'Message to ' + (one ? one.name : 'all teams') + ': ' + msg);
      return ok({ sent: one ? 1 : Object.keys(DB.users).length });
    }
    case 'movePrice': {
      const target = cleanText(b.target, 30);
      if (b.price !== undefined && b.price !== '') {
        const ins = BY[target.toUpperCase()], price = r2(Number(b.price));
        if (!ins || !tradable(ins)) return fail('Choose one stock or commodity to set an exact price.');
        if (!(price >= 0.05) || price > 1e7) return fail('Enter a correct price.');
        const pct = (price / ins.price - 1) * 100;
        if (Math.abs(pct) > 25 && !b.force) return res.status(409).json({ error: 'This is a ' + r2(pct) + '% move.', needsForce: true });
        shock(ins, price / ins.price);
        if (ins.kind === 'COM' && !gameStarted()) { ins.base = price; ins.cNews = 0; } // this is the starting price, not a move
        computeDerived(); INSTR.forEach(pushHist); MOV.t = 0;
        audit('PRICE', ins.sym + ' set to ' + inr(price));
        return ok({ hit: 1 });
      }
      const r = readImpacts([{ target, pct: b.pct }]);
      if (r.err) return fail(r.err);
      if (!r.impacts.length) return fail('Choose a stock or sector and a % move.');
      const hit = applyImpacts(r.impacts);
      audit('PRICE', target + ' moved ' + r.impacts[0].pct + '% by hand');
      return ok({ hit });
    }
    case 'setFees': {
      const next = {};
      for (const k of Object.keys(DEFAULT_FEES)) {
        const v = Number(b[k]);
        if (b[k] === '' || !Number.isFinite(v) || v < 0 || v > 5) return fail('Every charge must be from 0% to 5%.');
        next[k] = Math.round(v * 10000) / 10000;
      }
      c.fees = next;
      audit('FEES', 'Charges: brokerage ' + next.brokerage + '%, tax ' + next.tax + '%, platform fee ' + next.platform + '%, slippage ' + next.slippage + '%');
      return ok();
    }
    case 'setStageFreeze': {
      if (typeof b.frozen !== 'boolean') return fail('Choose whether to freeze standings.');
      if (b.frozen && !DB.stageFreeze) {
        BOARD_CACHE = null;
        const board = computeBoard();
        DB.stageFreeze = { at: Date.now(), board, teams: stageTeams(board) };
        audit('STAGE', 'Leaderboard frozen');
      } else if (!b.frozen && DB.stageFreeze) {
        DB.stageFreeze = null;
        audit('STAGE', 'Leaderboard unfrozen');
      }
      return ok();
    }
    case 'news': case 'saveNews': {
      const headline = cleanText(b.headline, 160), r = readImpacts(b.impacts || []);
      if (!headline) return fail('Write a headline.');
      if (r.err) return fail(r.err);
      if (a === 'saveNews') {
        if (DB.newsBank.length >= 100) return fail('The news list is full. Remove some first.');
        DB.newsBank.unshift({ id: 'own-' + rid(4), when: '', headline, impacts: r.impacts, own: true, shownAt: null });
        return ok();
      }
      return ok({ hit: publishNews(headline, r.impacts, b.breaking === true) });
    }
    case 'showNews': {
      const n = DB.newsBank.find((x) => x.id === b.id);
      if (!n) return fail('News not found.');
      if (n.shownAt && !b.again) return fail('This news was already shown.');
      const r = readImpacts(b.impacts || n.impacts);
      if (r.err) return fail(r.err);
      n.impacts = r.impacts; n.shownAt = Date.now();
      return ok({ hit: publishNews(n.headline, r.impacts, b.breaking === true) });
    }
    case 'removeNews': {
      DB.newsBank = DB.newsBank.filter((x) => x.id !== b.id);
      return ok();
    }
    case 'setPriceMode': {
      if (!['past', 'sim', 'frozen'].includes(b.mode)) return fail('Unknown price mode.');
      c.priceMode = b.mode;
      INSTR.forEach((ins) => { if (tradable(ins)) ins.anchor = ins.price; });
      audit('MARKET', 'Price mode set to ' + b.mode);
      return ok();
    }
    case 'setEngine': {
      const secs = Number(b.daySeconds), share = Number(b.demandShare);
      if (![30, 60, 120, 180].includes(secs)) return fail('Choose how long one game day lasts.');
      if (b.demandShare === '' || !Number.isFinite(share) || share < 0 || share > 50) return fail('Demand must be from 0% to 50%.');
      c.daySeconds = secs; c.demandShare = r2(share);
      audit('MARKET', 'Data ' + r2(100 - share) + '%, demand ' + r2(share) + '%, one day in ' + secs + ' seconds');
      return ok();
    }
    case 'announce': {
      c.announcement = cleanText(b.text, 200);
      return ok();
    }
    case 'squareOff': {
      const n = squareOffAll('ADMIN SQUARE-OFF');
      audit('SQUAREOFF', 'Manual square-off (' + n + ' positions)');
      return ok({ closed: n });
    }
    case 'setRound': {
      const rd = String(b.round || 'all');
      if (['all', 'R1', 'R2'].indexOf(rd) < 0) return fail('Invalid round.');
      c.round = rd;
      c.sector = b.sector ? cleanText(b.sector, 30) : null;
      const mins = Number(b.minutes);
      c.roundEndsAt = mins > 0 ? Date.now() + Math.min(mins, 600) * 60000 : null;
      c.roundEnded = false;
      resetCircuits();
      takeModeSnapshot();
      audit('ROUND', 'Mode set: round=' + rd + ', sector=' + (c.sector || 'none') + (mins > 0 ? ', ' + mins + ' min timer' : ''));
      return ok();
    }
    case 'setConfig': {
      if (b.allocationLimit !== undefined && ![0.3, 0.4].includes(b.allocationLimit)) return fail('Allocation limit must be 30% or 40%.');
      if (b.squareOffTime !== undefined) {
        if (!/^\d{2}:\d{2}$/.test(String(b.squareOffTime))) return fail('Time must be HH:MM (IST, 24h).');
        c.squareOffTime = String(b.squareOffTime);
        c.lastSquareOffDate = '';
      }
      if (b.allocationLimit !== undefined) c.allocationLimit = b.allocationLimit;
      if (b.autoSquareOff !== undefined) c.autoSquareOff = !!b.autoSquareOff;
      if (b.volMult !== undefined) c.volMult = Math.max(0.2, Math.min(5, Number(b.volMult) || 1));
      return ok();
    }
    case 'addBonusCode': {
      const code = String(b.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
      const amt = Math.round(Number(b.amount));
      if (code.length < 3 || !(amt > 0)) return fail('Enter a code (3+ characters) and a positive amount.');
      DB.bonusCodes[code] = { amount: amt, maxUses: Math.max(0, Math.floor(Number(b.maxUses) || 0)), used: [] };
      return ok();
    }
    case 'removeBonusCode': {
      delete DB.bonusCodes[String(b.code || '').toUpperCase()];
      return ok();
    }
    case 'createPoll': {
      const q = cleanText(b.question, 200);
      const bonus = Math.round(Number(b.bonus));
      let opts = Array.isArray(b.options) ? b.options.map((x) => cleanText(x, 40)).filter(Boolean) : ['UP', 'DOWN'];
      opts = Array.from(new Set(opts)).slice(0, 6);
      if (!q || opts.length < 2 || !(bonus >= 0)) return fail('Enter a question, 2+ options and a bonus amount.');
      DB.prediction = { id: 'P' + rid(3), question: q, options: opts, bonus: bonus, status: 'OPEN', votes: {}, answer: null, winners: 0 };
      audit('POLL', 'Poll created: ' + q);
      return ok();
    }
    case 'closePoll': {
      if (!DB.prediction) return fail('No poll.');
      DB.prediction.status = 'CLOSED';
      return ok();
    }
    case 'resolvePoll': {
      const p = DB.prediction;
      if (!p) return fail('No poll.');
      if (p.status === 'RESOLVED') return fail('Poll already resolved.');
      if (p.options.indexOf(String(b.answer)) < 0) return fail('Pick a valid answer option.');
      p.answer = String(b.answer);
      p.status = 'RESOLVED';
      let w = 0;
      Object.keys(p.votes).forEach((uid) => {
        if (p.votes[uid] === p.answer && DB.users[uid]) {
          DB.users[uid].cash += p.bonus;
          DB.users[uid].bonus = r2(DB.users[uid].bonus + p.bonus);
          walletEntry(DB.users[uid], p.bonus, 'Correct answer: ' + p.question, 'Poll');
          notify(DB.users[uid], 'Prediction correct! Bonus +' + inr(p.bonus), 'success');
          w++;
        }
      });
      p.winners = w;
      audit('POLL', 'Poll resolved: ' + p.answer + ', ' + w + ' winner(s)');
      return ok({ winners: w });
    }
    case 'clearPoll': {
      DB.prediction = null;
      return ok();
    }
    case 'createIpo': case 'editIpo': case 'openIpo': case 'closeIpo': case 'allotIpo': case 'listIpo': case 'gmpIpo': case 'listPriceIpo': case 'cancelIpo': {
      const id = String(b.id || '');
      const r = a === 'createIpo' ? ipoDesk.create(b) : a === 'editIpo' ? ipoDesk.edit(id, b) : a === 'openIpo' ? ipoDesk.open(id, b.minutes)
        : a === 'closeIpo' ? ipoDesk.close(id) : a === 'allotIpo' ? ipoDesk.allot(id) : a === 'listIpo' ? ipoDesk.list(id)
          : a === 'gmpIpo' ? ipoDesk.setGmp(id, b.gmp) : a === 'listPriceIpo' ? ipoDesk.setListPrice(id, b.price) : ipoDesk.cancel(id);
      return r.err ? fail(r.err) : ok();
    }
    case 'resetTrading': {
      resetTradingState(false);
      audit('RESET', 'Trading reset (participants kept)');
      return ok();
    }
    case 'wipeAll': {
      resetTradingState(true);
      DB.audit = [];
      audit('RESET', 'Full wipe (participants deleted)');
      return ok();
    }
    default:
      return fail('Unknown action.');
  }
});

/* ------------------------------ export / backup ------------------------------ */
app.get('/api/admin/export', adminAuth, (req, res) => {
  const type = String(req.query.type || 'leaderboard');
  let rows;
  if (type === 'teams') {
    rows = [['Team ID', 'Team', 'Gmail', 'Cash', 'Net worth']];
    Object.values(DB.users).forEach((u) => rows.push([u.id, u.name, u.email, r2(u.cash), r2(equityOf(u))]));
  } else if (type === 'wallet') {
    rows = [['Time (ISO)', 'Team', 'Amount', 'Reason', 'By', 'Cash after']];
    DB.walletLog.forEach((w) => rows.push([new Date(w.t).toISOString(), w.team, w.amount, w.reason, w.by, w.after]));
  } else if (type === 'trades') {
    rows = [['Trade ID', 'Time (ISO)', 'Team ID', 'Team', 'Symbol', 'Exchange', 'Side', 'Product', 'Type', 'Qty', 'Price', 'Value', 'Brokerage', 'Tax', 'Udyamita Platform Fee', 'Slippage', 'Total charges', 'Realised P&L', 'Note']];
    Object.keys(DB.users).forEach((k) => {
      const u = DB.users[k];
      u.trades.forEach((t) => rows.push([t.id, new Date(t.t).toISOString(), u.id, u.name, t.sym, t.ex, t.side, t.product, t.type, t.qty, t.price, t.value, t.bill.brokerage, t.bill.tax, t.bill.platform, t.bill.slippage, t.fees, t.pnl, t.note]));
    });
  } else {
    const bd = computeBoard();
    rows = [['Rank', 'Team ID', 'Team', 'Net worth', 'Trading P&L', 'Bonus / penalty', 'Total P&L', 'Return %', 'Trades']];
    bd.rows.forEach((r) => rows.push([r.rank, r.id, r.name, r.equity, r.tradePnl, r.bonus, r.pnl, r.pct, r.trades]));
  }
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="panic-or-profit-' + type + '.csv"');
  // Keep spreadsheet apps from running a team name as a formula.
  res.send('\ufeff' + toCsv(rows.map((r) => r.map((v) => (typeof v === 'string' && /^[=+@\-\t\r]/.test(v) ? "'" + v : v)))));
});

function makeBackup(withCandles = true) {
  return {
    app: 'panic-or-profit', version: 3, savedAt: Date.now(), config: DB.config, users: DB.users, ipos: DB.ipos, newsBank: DB.newsBank, walletLog: DB.walletLog,
    news: DB.news, stageFreeze: DB.stageFreeze, stageWhales: DB.stageWhales, prediction: DB.prediction,
    bonusCodes: DB.bonusCodes, modeSnap: DB.modeSnap, seq: DB.seq,
    orderSeq: DB.orderSeq, tradeSeq: DB.tradeSeq, newsSeq: DB.newsSeq, audit: DB.audit,
    market: INSTR.map((i) => ({
      sym: i.sym, name: i.name, price: i.price, open: i.open, prev: i.prev,
      high: i.high, low: i.low, hi52: i.hi52, lo52: i.lo52, base: i.base, anchor: i.anchor, gap: i.gap, dem: i.dem, cData: i.cData, cNews: i.cNews, ipo: !!i.ipo, ...(withCandles ? { candles: CANDLES[i.sym] || [] } : {}),
      circuitUntil: i.circuitUntil, circuitDirection: i.circuitDirection
    }))
  };
}

function restoreBackup(b) {
  if (!b || typeof b !== 'object' || !b.users || !b.config || b.app !== 'panic-or-profit') throw new Error('This is not a Panic or Profit backup file.');
  DB.config = Object.assign(defaultConfig(), b.config);
  DB.config.fees = Object.assign({ ...DEFAULT_FEES }, b.config.fees);
  delete DB.config.liveNseSync;
  DB.users = Object.assign(Object.create(null), b.users);
  removeIpoInstruments();
  Object.keys(DB.users).forEach((k) => normUser(DB.users[k]));
  DB.ipos = Array.isArray(b.ipos) ? b.ipos : [];
  if (Array.isArray(b.newsBank)) DB.newsBank = b.newsBank;
  DB.walletLog = Array.isArray(b.walletLog) ? b.walletLog : [];
  DB.news = b.news || [];
  DB.stageFreeze = b.stageFreeze?.board && Array.isArray(b.stageFreeze.teams) ? b.stageFreeze : null;
  DB.stageWhales = Array.isArray(b.stageWhales) ? b.stageWhales.slice(0, 12) : [];
  DB.prediction = b.prediction || null;
  DB.bonusCodes = b.bonusCodes || {};
  DB.modeSnap = b.modeSnap || null;
  DB.seq = b.seq || 0;
  DB.orderSeq = b.orderSeq || 0;
  DB.tradeSeq = b.tradeSeq || 0;
  DB.newsSeq = b.newsSeq || 0;
  DB.audit = b.audit || [];
  SESSIONS = b.sessions && typeof b.sessions === 'object' ? { ...b.sessions } : {};
  (b.market || []).forEach((m) => {
    let ins = BY[m.sym];
    if (!ins && m.ipo) ins = addIpoInstrument(m.sym, m.name, m.open, m.price);
    if (!ins) return;
    if (Array.isArray(m.candles)) CANDLES[m.sym] = m.candles;
    ins.price = m.price; ins.open = m.open; ins.high = m.high;
    if (Number.isFinite(m.prev)) ins.prev = m.prev;
    ins.low = m.low; ins.hi52 = m.hi52; ins.lo52 = m.lo52;
    if (m.base > 0) ins.base = m.base;
    if (tradable(ins)) {
      ins.anchor = m.anchor > 0 ? m.anchor : ins.price;
      ins.raw = ins.price; ins.flow = [];
      ins.dem = Number(m.dem) || 0; ins.cData = Number(m.cData) || 0; ins.cNews = Number(m.cNews) || 0;
      ins.recent = [[Date.now(), ins.price]];
      if (Number.isFinite(m.gap)) ins.gap = m.gap;
      ins.circuitUntil = Number.isFinite(m.circuitUntil) ? m.circuitUntil : 0;
      ins.circuitDirection = ['upper', 'lower'].includes(m.circuitDirection) ? m.circuitDirection : null;
    }
  });
  computeDerived();
  BOARD_CACHE = null;
}

app.get('/api/admin/backup', adminAuth, (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', 'attachment; filename="panic-or-profit-backup-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.json"');
  res.send(JSON.stringify(makeBackup()));
});

app.post('/api/admin/restore', adminAuth, (req, res) => {
  try {
    restoreBackup((req.body || {}).data);
    audit('RESTORE', 'Backup restored. All teams must log in again.');
    res.json({ ok: true, users: Object.keys(DB.users).length });
  } catch (e) {
    res.status(400).json({ error: e.message || 'Restore failed.' });
  }
});

/* ------------------------------ auto-save ------------------------------ */
let lastSaved = '';
let saving = null, queued = null;
async function writeState() {
  const snapshot = makeBackup(false);
  delete snapshot.savedAt;
  snapshot.sessions = SESSIONS;
  const data = JSON.stringify(snapshot);
  if (data === lastSaved) return;
  if (pgstore.enabled) await pgstore.save(data);
  else {
    await fs.promises.writeFile(DATA_FILE + '.tmp', data, { mode: 0o600 });
    await fs.promises.rename(DATA_FILE + '.tmp', DATA_FILE);
  }
  lastSaved = data;
}
/* One write runs at a time. Requests that arrive meanwhile share the next write, so a rush of teams stays fast. */
function persistState() {
  if (queued) return queued;
  const mine = (saving || Promise.resolve()).catch(() => {}).then(() => { saving = mine; queued = null; return writeState(); });
  mine.catch(() => console.error('Could not persist competition state.'));
  queued = mine;
  return mine;
}
/* Bigger, slower-changing parts are stored on their own, so saving a trade stays quick. */
async function savePart(name, value) {
  const text = JSON.stringify(value);
  if (pgstore.enabled) return pgstore.save(text, 'panic-or-profit-beta-' + name);
  const file = DATA_FILE.replace(/\.json$/, '') + '-' + name + '.json';
  await fs.promises.writeFile(file + '.tmp', text, { mode: 0o600 });
  await fs.promises.rename(file + '.tmp', file);
}
async function loadPart(name) {
  if (pgstore.enabled) { const t = await pgstore.load('panic-or-profit-beta-' + name); return t && JSON.parse(t); }
  const file = DATA_FILE.replace(/\.json$/, '') + '-' + name + '.json';
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}
const savePast = () => savePart('past', PAST);
let candleSave = Promise.resolve();
const saveCandles = () => (candleSave = candleSave.catch(() => {}).then(() => savePart('candles', CANDLES)));
function saveToDisk() { void persistState().catch(() => {}); }

async function loadState() {
  pgstore = require('./pgstore').createStore(process.env.DATABASE_URL);
  const stored = pgstore.enabled ? await pgstore.load() : null;
  const bundled = path.join(__dirname, 'past-year.json');
  const past = await loadPart('past') || (fs.existsSync(bundled) ? JSON.parse(fs.readFileSync(bundled, 'utf8')) : null);
  if (past && past.candles) { PAST = { loadedAt: null, source: '', info: {}, practice: [], ...past }; player.load(PAST.candles); buildMarket(); }
  const state = stored ?? (fs.existsSync(DATA_FILE) ? fs.readFileSync(DATA_FILE, 'utf8') : null);
  if (state !== null) {
    restoreBackup(JSON.parse(state));
    Object.assign(CANDLES, await loadPart('candles') || {});
    DB.config.open = false;
    if (pgstore.enabled && stored === null) await persistState();
  }
}

/* ------------------------------ pages ------------------------------ */
const PUB = path.join(__dirname, 'public');
app.get('/admin', (req, res) => res.sendFile(path.join(PUB, 'admin.html')));
app.get(['/screen', '/live-screen'], (req, res) => res.sendFile(path.join(PUB, 'screen.html')));
app.use(express.static(PUB));
app.get('/', (req, res) => res.sendFile(path.join(PUB, 'index.html')));
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

loadState().then(() => {
  setInterval(saveToDisk, 20000);
  setInterval(() => { if (DB.config.open) void saveCandles().catch(() => {}); }, 30000);
  setInterval(() => {
    try { tick(); } catch { console.error('Competition tick failed.'); }
  }, TICK_MS);
  app.listen(PORT, () => console.log('Panic or Profit server running on port ' + PORT));
}).catch(() => {
  console.error('Could not load competition state. Check the database or saved file before starting.');
  process.exit(1);
});
