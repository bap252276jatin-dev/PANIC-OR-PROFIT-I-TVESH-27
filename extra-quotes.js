'use strict';
/* BSE share prices and world commodity prices from Yahoo Finance (free, unofficial, can be delayed).
   fetchQuotes(symbols) must resolve to Yahoo-style rows. */
const { sessionAt } = require('./live-market');
const FX = 'INR=X';
const MAX_AGE = 35 * 60_000;

function createExtraQuotes({ stocks, commodities, fetchQuotes, onBse, onCommodity, clock = Date.now }) {
  let busy = false, retryAt = 0, bseAt = null, comAt = null, failed = false;
  const fresh = (row, now) => {
    const price = Number(row?.regularMarketPrice), at = +row?.regularMarketTime;
    return Number.isFinite(price) && price > 0 && Number.isFinite(at) && at <= now + 5000 && now - at <= MAX_AGE ? { price, at } : null;
  };
  async function poll() {
    const now = clock();
    if (busy || now < retryAt) return;
    busy = true;
    try {
      const open = sessionAt(now).open;
      const want = commodities.map((c) => c.y).concat(FX, open ? stocks.map((s) => s + '.BO') : []);
      const rows = new Map((await fetchQuotes(want)).map((r) => [r.symbol, r]));
      const t = clock();
      failed = false;
      if (open) for (const s of stocks) { const q = fresh(rows.get(s + '.BO'), t); if (q) { onBse(s, q.price, q.at); bseAt = t; } }
      const fx = Number(rows.get(FX)?.regularMarketPrice);
      if (fx > 0) for (const c of commodities) { const q = fresh(rows.get(c.y), t); if (q) { onCommodity(c.s, q.price * fx, q.at); comAt = t; } }
    } catch { failed = true; retryAt = clock() + 60_000; }
    finally { busy = false; }
  }
  return { poll, snapshot: () => ({ bseAt, commodityAt: comAt, failed }) };
}

/* Daily rupee candles: world price x that day's USD/INR, scaled so the last close matches the game's own price unit. */
function rupeeCandles(usd, fx, unitFactor) {
  const day = (t) => new Date(t).toISOString().slice(0, 10);
  const rates = new Map(fx.map((c) => [day(c[0]), c[4]]));
  let rate = fx[0]?.[4];
  const r2 = (x) => Math.round(x * 100) / 100;
  return usd.map((c) => { rate = rates.get(day(c[0])) || rate; const k = rate * unitFactor; return [c[0], r2(c[1] * k), r2(c[2] * k), r2(c[3] * k), r2(c[4] * k), c[5]]; });
}
module.exports = { createExtraQuotes, rupeeCandles, FX };
