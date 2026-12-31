'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { startGame } = require('./helper');
const { allot } = require('../ipo');
const { createExtraQuotes, rupeeCandles } = require('../extra-quotes');
const r2 = (x) => Math.round(x * 100) / 100;

test('only 20 stocks and 3 commodities can be traded', { timeout: 30000 }, async (t) => {
  const g = await startGame(t), a = await g.team('Alpha');
  const items = (await g.call('/api/market?limit=300')).body.items;
  assert.equal(items.length, 20);
  assert.equal(new Set(items.map((i) => i.sector)).size, 10);
  const all = (await g.state()).instruments;
  assert.equal(all.length, 23);
  assert.deepEqual(all.slice(20).map((i) => i.sym), ['GOLD', 'SILVER', 'CRUDE']);
  assert.equal((await g.call('/api/market?q=zomato')).body.items[0].sym, 'ETERNAL');
  assert.equal((await g.call('/api/market?q=gold')).body.items[0].sym, 'GOLD');
  await g.admin('market', { open: true });
  for (const sym of ['NIFTY', 'NIFTY-FUT', 'MOCK-GSEC', 'SBIN']) assert.equal((await a.trade({ sym, side: 'BUY', qty: 1 })).status, 400);
  for (const sym of ['GOLD', 'SILVER', 'CRUDE']) assert.equal((await a.trade({ sym, side: 'BUY', qty: 1 })).status, 200);
});

test('every buy and sell is charged 0.03 + 0.1 + 0.01 + 0.01 percent, shown item by item', { timeout: 30000 }, async (t) => {
  const g = await startGame(t), a = await g.team('Alpha');
  await g.admin('movePrice', { target: 'TATASTEEL', price: 200 });
  await g.admin('market', { open: true });
  const buy = (await a.trade({ sym: 'TATASTEEL', side: 'BUY', qty: 500, ex: 'NSE' })).body.trade;
  assert.equal(buy.value, 100000);
  assert.deepEqual(buy.bill, { brokerage: 30, tax: 100, platform: 10, slippage: 10, total: 150 });
  assert.equal((await a.me()).cash, 899850);
  await g.admin('movePrice', { target: 'TATASTEEL', price: 180 });
  const sell = (await a.trade({ sym: 'TATASTEEL', side: 'SELL', qty: 500, ex: 'NSE' })).body.trade;
  assert.equal(sell.pnl, -10000);
  assert.equal(sell.bill.tax, 90, 'tax is taken on a loss too');
  const me = await a.me();
  assert.equal(me.cash, 899850 + 90000 - 135);
  assert.equal(me.feesPaid, 285);
  assert.deepEqual(me.fees, { brokerage: 57, tax: 190, platform: 19, slippage: 19 });
  assert.equal(me.pnl, -10285);
  assert.equal((await g.state()).feeTotals.platform, 19);
  assert.equal((await g.admin('setFees', { brokerage: 0.05, tax: 0.1, platform: 0.01, slippage: '' })).status, 400);
  assert.equal((await g.admin('setFees', { brokerage: 0.05, tax: 0, platform: 0, slippage: 0 })).status, 200);
  assert.equal((await a.trade({ sym: 'TATASTEEL', side: 'BUY', qty: 100, product: 'MIS' })).body.trade.fees, 9);
});

test('NSE and BSE share one holding and switching between them never beats the charges', { timeout: 30000 }, async (t) => {
  const g = await startGame(t), a = await g.team('Alpha');
  await g.admin('market', { open: true });
  for (const i of (await g.call('/api/market?limit=30')).body.items) {
    assert.ok(Math.abs(i.bse / i.ltp - 1) <= 0.001, i.sym + ' gap');
    assert.ok(Math.abs(i.bse - i.ltp) / i.ltp < 0.003, 'round trip charge is larger than the gap');
  }
  const q = await g.quote('RELIANCE');
  const b = await a.trade({ sym: 'RELIANCE', side: 'BUY', qty: 10, ex: 'BSE' });
  assert.equal(b.body.trade.price, q.bse);
  assert.equal((await a.trade({ sym: 'RELIANCE', side: 'BUY', qty: 5, ex: 'NSE' })).body.trade.price, q.ltp);
  assert.equal((await a.me()).positions.length, 1);
  assert.equal((await a.trade({ sym: 'RELIANCE', side: 'SELL', qty: 15, ex: 'NSE' })).status, 200);
  assert.equal((await a.me()).positions.length, 0);
  assert.equal((await a.trade({ sym: 'RELIANCE', side: 'BUY', qty: 1, ex: 'LSE' })).status, 400);
  await g.admin('movePrice', { target: 'RELIANCE', pct: 5 });
  const m = await g.quote('RELIANCE');
  assert.ok(m.ltp > q.ltp * 1.049 && m.bse > q.bse * 1.048, 'both exchanges move together');
});

test('teams log in with Gmail and a game password that only organisers create', { timeout: 30000 }, async (t) => {
  const g = await startGame(t), a = await g.team('Alpha');
  assert.equal((await g.call('/api/signup', { name: 'x' })).status, 404);
  assert.equal((await g.admin('createTeam', { name: 'alpha', email: 'other@gmail.com' })).status, 400, 'same name');
  assert.equal((await g.admin('createTeam', { name: 'Beta', email: 'al.pha+1@gmail.com' })).status, 400, 'same inbox');
  assert.equal((await g.admin('createTeam', { name: 'Beta', email: 'nope' })).status, 400);
  assert.equal((await g.admin('createTeam', { name: 'Beta', email: 'beta@gmail.com', password: '123' })).status, 400);
  const bulk = await g.admin('bulkTeams', { text: 'Bull Squad, bull@gmail.com, bull@123\nBear Gang, bear@gmail.com' });
  assert.equal(bulk.body.created[0].password, 'bull@123');
  assert.equal(bulk.body.created[1].password.length, 8);
  assert.equal((await g.admin('bulkTeams', { text: 'Good, good@gmail.com\nBad, bull@gmail.com' })).status, 400);
  assert.equal((await g.state()).users.length, 3, 'a wrong line creates nothing');
  assert.equal((await g.call('/api/login', { email: 'BULL@gmail.com', password: 'bull@123' })).status, 200);
  assert.equal((await g.call('/api/login', { email: 'bull@gmail.com', password: 'wrong' })).status, 400);
  const state = JSON.stringify(await g.state());
  assert.doesNotMatch(state, /passHash|bull@123/);
  const saved = JSON.stringify((await g.call('/api/admin/backup', undefined, g.key)).body);
  assert.doesNotMatch(saved, /bull@123|"sessions"/);
  const reset = await g.admin('resetPassword', { id: a.id });
  assert.equal((await g.call('/api/me', undefined, { 'x-token': a.token })).status, 401, 'reset signs the team out');
  assert.equal((await g.call('/api/login', { email: a.email, password: reset.body.password })).status, 200);
  await g.admin('editTeam', { id: a.id, name: 'Alpha Bulls', email: 'new@gmail.com' });
  assert.equal((await g.call('/api/login', { email: 'new@gmail.com', password: reset.body.password })).body.user.name, 'Alpha Bulls');
  for (let i = 0; i < 5; i++) await g.call('/api/login', { email: 'bear@gmail.com', password: 'bad' });
  assert.equal((await g.call('/api/login', { email: 'bear@gmail.com', password: 'bad' })).status, 429);
  assert.equal((await g.call('/api/admin/action', { action: 'market', open: true })).status, 401);
});

test('wallet changes need a reason, stay above zero and appear in the ranking and record', { timeout: 30000 }, async (t) => {
  const g = await startGame(t), a = await g.team('Alpha'), b = await g.team('Beta');
  assert.equal((await g.admin('wallet', { id: a.id, mode: 'add', amount: 10000 })).status, 400);
  await g.admin('wallet', { id: a.id, mode: 'add', amount: 10000, reason: 'Quiz bonus' });
  let me = await a.me();
  assert.equal(me.cash, 1010000);
  assert.match(me.notifs[0].msg, /10,000 added to your wallet: Quiz bonus/);
  await g.admin('wallet', { id: b.id, mode: 'deduct', amount: 5000, reason: 'Late' });
  const rows = (await g.call('/api/leaderboard')).body.rows;
  assert.deepEqual(rows.map((r) => [r.name, r.bonus, r.tradePnl]), [['Alpha', 10000, 0], ['Beta', -5000, 0]]);
  assert.equal((await g.admin('wallet', { id: b.id, mode: 'deduct', amount: 995001, reason: 'x' })).status, 400);
  await g.admin('wallet', { id: b.id, mode: 'set', amount: 100, reason: 'Fix' });
  const all = await g.admin('wallet', { id: 'ALL', mode: 'deduct', amount: 200, reason: 'Fine' });
  assert.deepEqual([all.body.affected, all.body.skipped], [1, ['Beta']]);
  await g.admin('wallet', { id: a.id, mode: 'add', amount: 500, reason: 'Not ranked', countInRank: false });
  me = await a.me();
  assert.equal(me.bonus, 9800); assert.equal(me.pnl, 9800); assert.equal(me.cash, 1010300);
  const log = (await g.state()).walletLog;
  assert.deepEqual(log.map((w) => w.amount), [500, -200, -994900, -5000, 10000]);
  assert.equal((await g.call('/api/admin/action', { action: 'wallet', id: a.id, mode: 'add', amount: 1, reason: 'x' }, { 'x-token': a.token })).status, 401);
});

test('news moves its sectors and stays in force during live sync', { timeout: 30000 }, async (t) => {
  const g = await startGame(t), a = await g.team('Alpha');
  const bank = (await g.state()).newsBank;
  assert.ok(bank.length >= 30);
  const before = await Promise.all(['HDFCBANK', 'TCS'].map(g.quote));
  assert.equal((await g.admin('news', { headline: 'x', impacts: [{ target: 'Shipping', pct: 2 }] })).status, 400);
  assert.equal((await g.admin('news', { headline: 'x', impacts: [{ target: 'IT', pct: 40 }] })).status, 400);
  const item = bank.find((n) => n.id === 'practice-1');
  assert.equal((await g.admin('showNews', { id: item.id, impacts: [{ target: 'Banking', pct: 10 }, { target: 'ICICIBANK', pct: -3 }] })).body.hit, 2);
  assert.equal((await g.quote('HDFCBANK')).ltp, r2(before[0].ltp * 1.1));
  assert.equal((await g.quote('TCS')).ltp, before[1].ltp);
  assert.equal((await g.admin('showNews', { id: item.id })).status, 400, 'not twice by mistake');
  assert.match((await a.me()).notifs[0].msg, /^News: /);
  // Live sync: the news move is kept on top of each new market quote.
  await g.admin('setLiveNseSync', { on: true });
  const now = Date.parse('2026-12-01T06:00:00Z'), gen = (await g.call('/api/admin/live-quotes', undefined, g.key)).body.generation;
  const relay = (price, at) => g.call('/api/admin/live-quotes', { generation: gen, quotes: [{ symbol: 'TCS', price, changePct: 1, source: 'tradingview', timestamp: now - at }] }, g.key);
  await a.post('/api/watchlist', { sym: 'TCS', on: true });
  assert.equal((await relay(2600, 5000)).body.accepted, 1);
  assert.equal((await g.quote('TCS')).ltp, 2600);
  await g.admin('news', { headline: 'IT falls', impacts: [{ target: 'IT', pct: -10 }] });
  assert.equal((await g.quote('TCS')).ltp, 2340);
  await relay(2700, 1000);
  assert.equal((await g.quote('TCS')).ltp, 2430);
  await g.admin('resetMoves');
  assert.equal((await g.quote('TCS')).ltp, 2700);
});

test('allotment follows the agreed rules', () => {
  const bids = (n, lots, price = 76) => Array.from({ length: n }, (_, i) => ({ id: 't' + i, lots, price }));
  const total = (r) => [...r.won.values()].reduce((a, b) => a + b, 0);
  let r = allot(bids(8, 2), 76, 20);
  assert.equal(r.mode, 'full'); assert.equal(total(r), 16);
  r = allot(bids(12, 3), 76, 20);
  assert.equal(r.mode, 'one-plus-draw'); assert.equal(total(r), 20);
  assert.ok([...r.won.values()].every((n) => n >= 1 && n <= 3));
  r = allot([...bids(16, 5), { id: 'low', lots: 5, price: 75.99 }], 76, 10);
  assert.equal(r.mode, 'draw'); assert.equal(total(r), 10); assert.equal(r.won.get('low'), 0);
  assert.ok([...r.won.values()].every((n) => n <= 1));
  // Asking for more lots does not raise the chance.
  let big = 0; const runs = 6000;
  for (let i = 0; i < runs; i++) big += allot([{ id: 'big', lots: 50, price: 76 }, ...bids(3, 1)], 76, 2).won.get('big');
  assert.ok(Math.abs(big / runs - 0.5) < 0.04, String(big / runs));
  assert.equal(total(allot([], 76, 5)), 0);
});

const IPO = { name: 'Zomatao', sym: 'ZOMATAO', low: 72, high: 76, lotSize: 195, maxLots: 5, totalLots: 20, gmp: 22, cutoff: 76, listPrice: 115 };
for (const teams of [8, 12, 17]) {
  test('a full IPO with ' + teams + ' teams keeps every rupee right', { timeout: 60000 }, async (t) => {
    const g = await startGame(t), T = [];
    for (let i = 0; i < teams; i++) T.push(await g.team('Team ' + String.fromCharCode(65 + i)));
    const totalLots = teams === 17 ? 10 : 20;
    assert.equal((await g.admin('createIpo', { ...IPO, cutoff: 80 })).status, 400);
    assert.equal((await g.admin('createIpo', { ...IPO, totalLots })).status, 200);
    assert.deepEqual((await T[0].me()).ipos, [], 'a prepared IPO is hidden');
    const id = (await g.state()).ipos[0].id;
    await g.admin('openIpo', { id, minutes: 5 });
    const secret = async () => { const all = JSON.stringify([await T[0].me(), (await g.call('/api/prices')).body, (await g.call('/api/config')).body, (await g.call('/api/leaderboard')).body]); assert.doesNotMatch(all, /cutoff|listPrice|"115"|:115\b/); };
    await secret();
    assert.deepEqual((await T[0].me()).ipos[0].gmp, { amount: 22, pct: 28.95, estimate: 98 });
    for (const [lots, price] of [[6, 76], [1.5, 76], [1, 71.99], [1, 76.01], [-1, 76]]) assert.equal((await T[0].bid(id, lots, price)).status, 400);
    const asked = T.map((_, i) => (teams === 8 ? 2 : 1 + (i % 5)));
    await Promise.all(T.map((x, i) => x.bid(id, asked[i], i === teams - 1 ? 74 : 76))); // the last team bids under the cut-off
    await T[1].bid(id, 5, 76); await T[1].bid(id, asked[1], 76); // edited while open
    let me = await T[1].me();
    assert.equal(me.ipoBlocked, asked[1] * 195 * 76); assert.equal(me.equity, 1000000);
    assert.equal((await g.admin('allotIpo', { id })).status, 400, 'not while open');
    await g.advance(5 * 60000 + 1000);
    assert.equal((await T[0].bid(id, 1, 76)).status, 400, 'timer closes it');
    await secret();
    assert.ok((await T[0].me()).ipos[0].times > 0);
    const both = await Promise.all([g.admin('allotIpo', { id }), g.admin('allotIpo', { id })]);
    assert.deepEqual(both.map((x) => x.status).sort(), [200, 400], 'the draw runs once');
    let given = 0;
    for (const [i, x] of T.entries()) {
      me = await x.me();
      const r = me.ipos[0].result;
      given += r.lots;
      assert.equal(me.ipoBlocked, 0);
      assert.equal(me.cash, 1000000 - r.lots * 195 * 76); assert.equal(me.equity, 1000000); assert.equal(me.feesPaid, 0);
      if (i === teams - 1) assert.deepEqual([r.lots, r.why], [0, 'below']);
      if (teams === 8 && i < 7) assert.equal(r.lots, 2);
      if (teams === 12 && i < 11) assert.ok(r.lots >= 1 && r.lots <= asked[i]);
      if (teams === 17) assert.ok(r.lots <= 1);
      assert.equal(me.ipos[0].listPrice, undefined, 'listing price is still secret');
    }
    assert.equal(given, teams === 8 ? 14 : totalLots);
    await g.admin('listIpo', { id });
    assert.equal((await g.admin('listIpo', { id })).status, 400);
    const winner = (await Promise.all(T.map(async (x) => ({ x, m: await x.me() })))).find((w) => w.m.ipos[0].result.lots);
    const qty = winner.m.ipos[0].result.qty;
    assert.equal(winner.m.positions[0].qty, qty);
    assert.equal(winner.m.equity, r2(1000000 + qty * 39));
    assert.equal((await winner.x.trade({ sym: 'ZOMATAO', side: 'SELL', qty })).status, 400, 'market is closed');
    await g.admin('market', { open: true });
    const sold = (await winner.x.trade({ sym: 'ZOMATAO', side: 'SELL', qty })).body.trade;
    assert.equal(sold.pnl, r2(qty * 39)); assert.ok(sold.fees > 0);
    // A second IPO can follow, and a cancelled one gives the money back.
    await g.admin('createIpo', { ...IPO, name: 'Second', sym: 'SECOND' });
    const id2 = (await g.state()).ipos[0].id;
    await g.admin('openIpo', { id: id2, minutes: 0 });
    const cash = (await T[2].me()).cash;
    await T[2].bid(id2, 3, 75); await g.admin('cancelIpo', { id: id2 });
    assert.equal((await T[2].me()).cash, cash);
  });
}

test('everything survives a hard restart, and reset keeps teams and prepared IPOs', { timeout: 60000 }, async (t) => {
  const g = await startGame(t), a = await g.team('Alpha');
  await g.admin('market', { open: true });
  await a.trade({ sym: 'ITC', side: 'BUY', qty: 100, ex: 'BSE' });
  await g.admin('createIpo', IPO);
  const id = (await g.state()).ipos[0].id;
  await g.admin('openIpo', { id, minutes: 0 });
  await a.bid(id, 2, 76);
  await g.admin('movePrice', { target: 'GOLD', price: 130000 });
  await g.admin('wallet', { id: a.id, mode: 'add', amount: 1000, reason: 'Quiz' });
  const before = await a.me(), candles = (await g.call('/api/candles/GOLD')).body.candles;
  await g.stop('SIGKILL'); await g.start();
  const after = await a.me();
  assert.equal(after.cash, before.cash, 'the team is still signed in');
  assert.deepEqual([after.equity, after.ipoBlocked, after.positions, after.trades, after.wallet], [before.equity, before.ipoBlocked, before.positions, before.trades, before.wallet]);
  assert.equal(after.open, false, 'trading waits for the organisers after a restart');
  assert.equal((await g.quote('GOLD')).ltp, 130000);
  assert.deepEqual((await g.call('/api/candles/GOLD')).body.candles, candles);
  const file = (await g.call('/api/admin/backup', undefined, g.key)).body;
  await g.admin('resetTrading');
  const fresh = await a.me();
  assert.deepEqual([fresh.cash, fresh.positions.length, fresh.ipos.length, fresh.bonus], [1000000, 0, 0, 0]);
  assert.equal((await g.state()).ipos[0].status, 'DRAFT');
  assert.equal((await g.call('/api/admin/restore', { data: file }, g.key)).status, 200);
  assert.equal((await g.state()).users[0].cash, before.cash);
  assert.equal((await g.call('/api/admin/restore', { data: { users: {}, config: {} } }, g.key)).status, 400);
});

test('limits, stop-loss, circuit halts, margin and the 40% rule still work', { timeout: 40000 }, async (t) => {
  const g = await startGame(t), a = await g.team('Alpha');
  assert.match((await a.trade({ sym: 'TCS', side: 'BUY', qty: 1 })).body.error, /closed/);
  await g.admin('market', { open: true });
  await g.admin('movePrice', { target: 'TCS', price: 2500 });
  assert.match((await a.trade({ sym: 'TCS', side: 'BUY', qty: 170 })).body.error, /40%/);
  assert.match((await a.trade({ sym: 'TCS', side: 'SELL', qty: 1 })).body.error, /Insufficient holdings/);
  await a.trade({ sym: 'TCS', side: 'BUY', qty: 100, product: 'MIS' });
  assert.equal((await a.me()).marginUsed, 125000);
  const lim = (await a.trade({ sym: 'ITC', side: 'BUY', qty: 10, type: 'LIMIT', price: 290, ex: 'BSE' })).body.order;
  const sl = (await a.trade({ sym: 'TCS', side: 'SELL', qty: 100, product: 'MIS', type: 'SL', trigger: 2400 })).body.order;
  await g.admin('movePrice', { target: 'ITC', price: 288 }); await g.admin('movePrice', { target: 'TCS', price: 2390 });
  await g.wait(3500);
  const me = await a.me(), find = (o) => me.orders.find((x) => x.id === o.id);
  assert.equal(find(lim).status, 'EXECUTED'); assert.ok(find(lim).fillPrice <= 290);
  assert.equal(find(sl).status, 'EXECUTED'); assert.equal(me.marginUsed, 0);
  await g.admin('movePrice', { target: 'IDEA', pct: 25 });
  assert.match((await a.trade({ sym: 'IDEA', side: 'BUY', qty: 1 })).body.error, /circuit/);
  await g.advance(301000);
  assert.equal((await a.trade({ sym: 'IDEA', side: 'BUY', qty: 1 })).status, 200);
  await g.admin('setRound', { round: 'R1', minutes: 1 });
  assert.match((await a.trade({ sym: 'ITC', side: 'BUY', qty: 1, product: 'MIS' })).body.error, /Delivery/);
  await g.advance(61000); await g.wait(3500);
  assert.equal((await a.me()).open, false, 'the round timer closes the market');
});

test('candles are made from game prices', { timeout: 30000 }, async (t) => {
  const g = await startGame(t); await g.team('Alpha');
  await g.admin('market', { open: true });
  await g.admin('movePrice', { target: 'GOLD', price: 125000 }); await g.admin('movePrice', { target: 'GOLD', price: 127000 }); await g.admin('movePrice', { target: 'GOLD', price: 124000 });
  await g.advance(60000);
  await g.admin('movePrice', { target: 'GOLD', price: 126000 });
  const c = (await g.call('/api/candles/GOLD')).body.candles;
  assert.deepEqual(c.at(-2).slice(2, 5), [127000, 124000, 124000]);
  assert.deepEqual(c.at(-1).slice(1, 5), [124000, 126000, 124000, 126000]);
});

test('BSE and world commodity quotes: stale or missing rows are ignored', async () => {
  let now = Date.parse('2026-12-01T06:00:00Z'), rows = [], calls = [];
  const bse = [], com = [];
  const x = createExtraQuotes({ stocks: ['TCS'], commodities: [{ s: 'GOLD', y: 'GC=F' }], clock: () => now, fetchQuotes: async (s) => { calls.push(s); if (rows === null) throw Error('down'); return rows; }, onBse: (...a) => bse.push(a), onCommodity: (...a) => com.push(a) });
  const at = new Date(now - 60000);
  rows = [{ symbol: 'TCS.BO', regularMarketPrice: 2501, regularMarketTime: at }, { symbol: 'GC=F', regularMarketPrice: 3700, regularMarketTime: at }, { symbol: 'INR=X', regularMarketPrice: 92, regularMarketTime: at }];
  await x.poll();
  assert.equal(bse[0][1], 2501); assert.equal(com[0][1], 340400);
  rows[0].regularMarketTime = new Date(now - 3600000); rows[1].regularMarketTime = new Date(now - 3600000);
  await x.poll(); assert.equal(bse.length + com.length, 2);
  rows = null; await x.poll(); assert.equal(x.snapshot().failed, true);
  const n = calls.length; await x.poll(); assert.equal(calls.length, n, 'waits after a failure');
  now = Date.parse('2026-12-01T16:00:00Z'); rows = []; await x.poll();
  assert.ok(!calls.at(-1).includes('TCS.BO'), 'BSE is not asked after hours');
  const d = Date.parse('2026-11-30T00:00:00Z');
  assert.deepEqual(rupeeCandles([[d, 1, 2, 0.5, 1.5, 9]], [[d, 0, 0, 0, 90, 0]], 10), [[d, 900, 1800, 450, 1350, 9]]);
});
