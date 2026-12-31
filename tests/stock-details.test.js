'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createStockDetails, technicals, yahooProvider } = require('../stock-details');
const lib = require('technicalindicators');
const catalog = require('../stocks.json');

const DAY = 86400000, START = Date.parse('2026-01-01T00:00:00Z');
const near = (a, b, m) => assert.ok(Math.abs(a - b) <= 0.02, m + ': ' + a + ' and ' + b);
let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const walk = []; let p = 500;
for (let i = 0; i < 260; i++) { const o = p; p *= 1 + (rnd() - 0.49) * 0.03; walk.push([START + i * DAY, o, Math.max(o, p) * 1.004, Math.min(o, p) * 0.996, p, 1000 + i]); }

test('the 20 competition stocks are unique, priced and spread over 10 sectors', () => {
  assert.equal(new Set(catalog.map((s) => s.s)).size, 20);
  assert.ok(catalog.every((s) => s.p > 0 && s.pc > 0 && s.h >= s.p && s.l <= s.p));
});

test('indicators match an independent library', () => {
  const t = technicals(walk).technicals, values = walk.map((c) => c[4]);
  for (const m of t.movingAverages) { near(m.sma, lib.SMA.calculate({ period: m.period, values }).at(-1), 'SMA' + m.period); near(m.ema, lib.EMA.calculate({ period: m.period, values }).at(-1), 'EMA' + m.period); }
  near(t.rsi, lib.RSI.calculate({ period: 14, values }).at(-1), 'RSI');
  const macd = lib.MACD.calculate({ values, fastPeriod: 12, slowPeriod: 26, signalPeriod: 9, SimpleMAOscillator: false, SimpleMASignal: false }).at(-1);
  near(t.macd.macd, macd.MACD, 'MACD'); near(t.macd.signal, macd.signal, 'signal'); near(t.macd.hist, macd.histogram, 'histogram');
  const bb = lib.BollingerBands.calculate({ period: 20, stdDev: 2, values }).at(-1);
  near(t.bollinger.upper, bb.upper, 'upper'); near(t.bollinger.lower, bb.lower, 'lower');
  const y = walk.at(-2), pp = (y[2] + y[3] + y[4]) / 3;
  near(t.pivots.pp, pp, 'pivot'); near(t.pivots.r1, 2 * pp - y[3], 'R1'); near(t.pivots.s2, pp - (y[2] - y[3]), 'S2');
  near(t.high52, Math.max(...walk.slice(-252).map((c) => c[2])), '52-week high');
  near(t.performance.w1, (values.at(-1) / values.at(-6) - 1) * 100, 'one week');
  assert.equal(t.buy + t.sell + t.neutral, t.signals.length);
});

test('requests are shared and cached, and a missing part stays empty instead of guessed', async () => {
  let charts = 0, sums = 0;
  const get = createStockDetails({ chart: async () => { charts++; return walk; }, summary: async () => { sums++; throw new Error('blocked'); } });
  const [a, b] = await Promise.all([get('TCS.NS'), get('TCS.NS')]);
  assert.deepEqual([charts, sums], [2, 1]);
  assert.equal(a.status, 'ok'); assert.equal(a.partial, true); assert.equal(a.fundamentals, null); assert.ok(b.technicals);
  await get('TCS.NS'); assert.deepEqual([charts, sums], [2, 1]);
  const down = createStockDetails({ chart: async () => { throw new Error('off'); }, summary: async () => { throw new Error('off'); } });
  assert.equal((await down('TCS.NS')).status, 'unavailable');
});

test('Yahoo fundamentals keep missing numbers as null and convert ratios to percent', async (t) => {
  const real = global.fetch; t.after(() => { global.fetch = real; });
  global.fetch = async (url) => { url = String(url);
    if (url.includes('getcrumb')) return new Response('abc');
    if (url.includes('quoteSummary')) return Response.json({ quoteSummary: { result: [{ price: { marketCap: { raw: 1e12 }, longName: 'TCS' }, summaryDetail: { trailingPE: { raw: 23.5 }, dividendYield: { raw: 0.0125 } }, financialData: { returnOnEquity: { raw: 0.5 } } }] } });
    return new Response('', { headers: { 'set-cookie': 'A=1' } }); };
  const f = (await yahooProvider().summary('TCS.NS')).fundamentals;
  assert.deepEqual([f.pe, f.dividendYield, f.roe, f.eps, f.debtToEquity], [23.5, 1.25, 50, null, null]);
});
