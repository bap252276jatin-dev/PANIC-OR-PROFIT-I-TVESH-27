'use strict';
/* IPO engine: organisers create IPOs, teams apply, a one-time allotment decides who gets shares,
   then the organisers list the share. The cut-off and listing price stay on the server until they are public. */
const crypto = require('crypto');
const r2 = (x) => Math.round(x * 100) / 100;

function shuffle(list) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/* bids: [{ id, lots, price }]. Returns a Map of id -> lots (0 = nothing). */
function allot(bids, cutoff, totalLots) {
  const won = new Map(bids.map((b) => [b.id, 0]));
  const ok = bids.filter((b) => b.price >= cutoff && b.lots > 0);
  const asked = ok.reduce((n, b) => n + b.lots, 0);
  let mode = 'full';
  if (asked <= totalLots) ok.forEach((b) => won.set(b.id, b.lots));
  else if (ok.length <= totalLots) {
    mode = 'one-plus-draw';
    ok.forEach((b) => won.set(b.id, 1));
    for (let left = totalLots - ok.length; left > 0; left--) {
      const wants = ok.filter((b) => won.get(b.id) < b.lots);
      const lucky = wants[crypto.randomInt(wants.length)];
      won.set(lucky.id, won.get(lucky.id) + 1);
    }
  } else {
    mode = 'draw';
    shuffle(ok).slice(0, totalLots).forEach((b) => won.set(b.id, 1));
  }
  return { won, mode, eligible: ok.length, asked };
}

function parseIpo(b) {
  const num = (v) => (v === '' || v === null || v === undefined ? NaN : Number(v));
  const text = (v, n) => String(v || '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);
  const o = {
    name: text(b.name, 40), sym: String(b.sym || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12), about: text(b.about, 300),
    low: r2(num(b.low)), high: r2(num(b.high)), lotSize: num(b.lotSize), maxLots: num(b.maxLots), totalLots: num(b.totalLots),
    gmp: b.gmp === '' || b.gmp === undefined || b.gmp === null ? null : r2(num(b.gmp)), cutoff: r2(num(b.cutoff)), listPrice: r2(num(b.listPrice))
  };
  if (!o.name) return { err: 'Enter the company name.' };
  if (o.sym.length < 2) return { err: 'Enter a symbol of 2 to 12 letters.' };
  if (!(o.low > 0) || !(o.high >= o.low)) return { err: 'Check the price band. The lower price must not be above the higher price.' };
  for (const [k, label] of [['lotSize', 'Shares in one lot'], ['maxLots', 'Maximum lots for one team'], ['totalLots', 'Total lots']]) {
    if (!Number.isInteger(o[k]) || o[k] < 1 || o[k] > 1000000) return { err: label + ' must be a whole number of 1 or more.' };
  }
  if (o.gmp !== null && !(Number.isFinite(o.gmp) && o.high + o.gmp > 0)) return { err: 'Check the GMP.' };
  if (!(o.cutoff >= o.low && o.cutoff <= o.high)) return { err: 'The cut-off price must be inside the price band.' };
  if (!(o.listPrice > 0)) return { err: 'Enter the listing price.' };
  return { ipo: o };
}

function createIpoDesk({ DB, notify, notifyAll, audit, addNews, listInstrument, symbolTaken, inr }) {
  const find = (id) => DB.ipos.find((i) => i.id === id);
  const usable = (u) => u && !u.banned && !u.disabled;
  const cost = (i, lots, price) => r2(lots * i.lotSize * price);
  const demand = (i) => Object.values(i.bids).reduce((n, b) => n + b.lots, 0);
  const times = (i) => r2(demand(i) / i.totalLots);
  const release = (u, amount) => { u.ipoBlocked = Math.max(0, r2(u.ipoBlocked - amount)); u.cash = r2(u.cash + amount); };

  function create(b) {
    const p = parseIpo(b);
    if (p.err) return p;
    if (symbolTaken(p.ipo.sym) || DB.ipos.some((i) => i.sym === p.ipo.sym)) return { err: 'That symbol is already in use.' };
    if (DB.ipos.length >= 30) return { err: 'Remove an old IPO first (maximum 30).' };
    const i = { id: 'IPO' + crypto.randomBytes(4).toString('hex'), ...p.ipo, status: 'DRAFT', bids: {}, results: null, createdAt: Date.now(), endsAt: null };
    DB.ipos.push(i);
    audit('IPO', 'IPO prepared: ' + i.name + ' (' + i.sym + ')');
    return { ipo: i };
  }
  function edit(id, b) {
    const i = find(id);
    if (!i) return { err: 'IPO not found.' };
    if (i.status !== 'DRAFT') return { err: 'Details are locked once applications open. GMP and listing price can still be changed.' };
    const p = parseIpo(b);
    if (p.err) return p;
    if (p.ipo.sym !== i.sym && (symbolTaken(p.ipo.sym) || DB.ipos.some((x) => x.sym === p.ipo.sym))) return { err: 'That symbol is already in use.' };
    Object.assign(i, p.ipo);
    return { ipo: i };
  }
  function open(id, minutes) {
    const i = find(id);
    if (!i || i.status !== 'DRAFT') return { err: 'This IPO cannot be opened.' };
    const m = Number(minutes);
    if (!Number.isFinite(m) || m < 0 || m > 600) return { err: 'Enter the time in minutes (0 means no timer).' };
    i.status = 'OPEN'; i.openedAt = Date.now(); i.endsAt = m > 0 ? Date.now() + m * 60000 : null;
    notifyAll('IPO open: ' + i.name + '. Price ' + inr(i.low) + ' to ' + inr(i.high) + '. Apply in the IPO section.', 'alert');
    addNews(i.name + ' IPO opens for applications', i.sym);
    audit('IPO', i.sym + ' opened' + (m > 0 ? ' for ' + m + ' minutes' : ''));
    return { ipo: i };
  }
  function bid(u, id, lots, price) {
    const i = find(id);
    if (i && i.status === 'OPEN' && i.endsAt && Date.now() >= i.endsAt) close(id);
    if (!i || i.status !== 'OPEN') return { err: 'Applications are closed for this IPO.' };
    if (!usable(u)) return { err: 'Your account is suspended. Contact the organisers.' };
    const old = i.bids[u.id];
    lots = Number(lots);
    if (!Number.isInteger(lots) || lots < 0 || lots > i.maxLots) return { err: 'Lots must be a whole number from 1 to ' + i.maxLots + '.' };
    if (lots === 0) {
      if (old) { release(u, old.amount); delete i.bids[u.id]; }
      return { ok: true };
    }
    price = r2(Number(price));
    if (!(price >= i.low && price <= i.high)) return { err: 'Price must be from ' + inr(i.low) + ' to ' + inr(i.high) + '.' };
    const amount = cost(i, lots, price), have = r2(u.cash + (old ? old.amount : 0));
    if (have < amount - 1e-9) return { err: 'Not enough cash. Needed ' + inr(amount) + ', available ' + inr(have) + '.' };
    if (old) release(u, old.amount);
    u.cash = r2(u.cash - amount); u.ipoBlocked = r2(u.ipoBlocked + amount);
    i.bids[u.id] = { lots, price, amount, t: Date.now() };
    return { ok: true };
  }
  function close(id) {
    const i = find(id);
    if (!i || i.status !== 'OPEN') return { err: 'This IPO is not open.' };
    i.status = 'CLOSED'; i.endsAt = null; i.closedAt = Date.now();
    notifyAll(i.name + ' IPO closed. Subscribed ' + times(i) + ' times. Allotment is next.', 'info');
    audit('IPO', i.sym + ' closed: ' + Object.keys(i.bids).length + ' teams, ' + demand(i) + ' lots');
    return { ipo: i };
  }
  function runAllotment(id) {
    const i = find(id);
    if (!i || i.status !== 'CLOSED') return { err: i && ['ALLOTTED', 'LISTED'].includes(i.status) ? 'Allotment is already done. It runs only once.' : 'Close applications first.' };
    const bids = Object.keys(i.bids).filter((uid) => usable(DB.users[uid])).map((uid) => ({ id: uid, lots: i.bids[uid].lots, price: i.bids[uid].price }));
    const r = allot(bids, i.cutoff, i.totalLots);
    i.results = {}; i.drawMode = r.mode; i.status = 'ALLOTTED'; i.allottedAt = Date.now(); i.finalTimes = times(i);
    for (const uid of Object.keys(i.bids)) {
      const u = DB.users[uid], b = i.bids[uid], lots = r.won.get(uid) || 0, paid = cost(i, lots, i.cutoff);
      if (!u) continue;
      release(u, b.amount);
      if (lots) { u.cash = r2(u.cash - paid); u.ipoHeld = r2(u.ipoHeld + paid); }
      const why = lots ? '' : b.price < i.cutoff ? 'below' : 'draw';
      i.results[uid] = { lots, qty: lots * i.lotSize, paid, refund: r2(b.amount - paid), why };
      notify(u, lots
        ? i.name + ' IPO: Allotted ' + lots + ' lot(s), ' + lots * i.lotSize + ' shares at ' + inr(i.cutoff) + '. ' + inr(b.amount - paid) + ' returned.'
        : i.name + ' IPO: Not allotted. ' + (why === 'below' ? 'Your price was below the cut-off of ' + inr(i.cutoff) + '.' : 'Your team was not picked in the draw.') + ' ' + inr(b.amount) + ' returned.', lots ? 'success' : 'warn');
    }
    audit('IPO', i.sym + ' allotted (' + r.mode + ') to ' + [...r.won.values()].filter(Boolean).length + ' teams');
    return { ipo: i };
  }
  function list(id) {
    const i = find(id);
    if (!i || i.status !== 'ALLOTTED') return { err: 'Run the allotment first.' };
    if (symbolTaken(i.sym)) return { err: 'That symbol already exists in the market.' };
    listInstrument(i);
    for (const uid of Object.keys(i.results)) {
      const u = DB.users[uid], w = i.results[uid];
      if (!u || !w.lots) continue;
      u.ipoHeld = Math.max(0, r2(u.ipoHeld - w.paid));
      u.positions[i.sym + '|CNC'] = { sym: i.sym, product: 'CNC', qty: w.qty, avg: i.cutoff, margin: 0 };
    }
    i.status = 'LISTED'; i.listedAt = Date.now();
    const gain = r2((i.listPrice / i.cutoff - 1) * 100);
    addNews(i.name + ' lists at ' + inr(i.listPrice) + ' (' + (gain >= 0 ? '+' : '') + gain + '% on the issue price of ' + inr(i.cutoff) + ')', i.sym);
    notifyAll(i.name + ' (' + i.sym + ') is listed at ' + inr(i.listPrice) + '. You can trade it now.', 'alert');
    audit('IPO', i.sym + ' listed at ' + inr(i.listPrice));
    return { ipo: i };
  }
  function setGmp(id, gmp) {
    const i = find(id);
    if (!i || i.status === 'LISTED') return { err: 'GMP can be changed only before listing.' };
    const v = gmp === '' || gmp === null || gmp === undefined ? null : r2(Number(gmp));
    if (v !== null && !(Number.isFinite(v) && i.high + v > 0)) return { err: 'Check the GMP.' };
    i.gmp = v;
    audit('IPO', i.sym + ' GMP set to ' + (v === null ? 'none' : inr(v)));
    return { ipo: i };
  }
  function setListPrice(id, price) {
    const i = find(id);
    if (!i || i.status === 'LISTED') return { err: 'The share is already listed.' };
    if (!(Number(price) > 0)) return { err: 'Enter the listing price.' };
    i.listPrice = r2(Number(price));
    audit('IPO', i.sym + ' listing price changed');
    return { ipo: i };
  }
  function cancel(id) {
    const i = find(id);
    if (!i) return { err: 'IPO not found.' };
    if (i.status === 'LISTED') return { err: 'A listed share cannot be cancelled.' };
    for (const uid of Object.keys(i.bids)) {
      const u = DB.users[uid];
      if (!u) continue;
      if (i.results) {
        const w = i.results[uid];
        if (!w || !w.paid) continue;
        u.ipoHeld = Math.max(0, r2(u.ipoHeld - w.paid)); u.cash = r2(u.cash + w.paid);
      } else release(u, i.bids[uid].amount);
      notify(u, i.name + ' IPO was cancelled. Your money is back in your cash.', 'info');
    }
    DB.ipos = DB.ipos.filter((x) => x !== i);
    audit('IPO', i.sym + ' cancelled and refunded');
    return { ok: true };
  }
  function tick() { DB.ipos.forEach((i) => { if (i.status === 'OPEN' && i.endsAt && Date.now() >= i.endsAt) close(i.id); }); }

  /* What teams and the projector may see. Cut-off only after allotment, listing price only after listing. */
  function publicView(i) {
    const done = i.status === 'ALLOTTED' || i.status === 'LISTED';
    const v = {
      id: i.id, name: i.name, sym: i.sym, about: i.about, low: i.low, high: i.high, lotSize: i.lotSize, maxLots: i.maxLots, totalLots: i.totalLots,
      status: i.status, endsAt: i.endsAt, applied: Object.keys(i.bids).length, times: i.status === 'OPEN' ? null : done ? i.finalTimes : times(i),
      gmp: i.gmp === null ? null : { amount: i.gmp, pct: r2(i.gmp / i.high * 100), estimate: r2(i.high + i.gmp) }
    };
    if (done) {
      v.cutoff = i.cutoff; v.drawMode = i.drawMode; v.allottedAt = i.allottedAt;
      v.winners = Object.keys(i.results).filter((k) => i.results[k].lots).map((k) => ({ team: DB.users[k] ? DB.users[k].name : 'Removed team', lots: i.results[k].lots, qty: i.results[k].qty }))
        .sort((a, b) => b.lots - a.lots || a.team.localeCompare(b.team));
      v.missed = Object.keys(i.results).filter((k) => !i.results[k].lots && DB.users[k]).map((k) => DB.users[k].name).sort();
    }
    if (i.status === 'LISTED') { v.listPrice = i.listPrice; v.listedAt = i.listedAt; }
    return v;
  }
  const teamView = (u) => DB.ipos.filter((i) => i.status !== 'DRAFT').map((i) => ({ ...publicView(i), mine: i.bids[u.id] || null, result: i.results ? i.results[u.id] || null : null })).reverse();
  const stageView = () => {
    const live = DB.ipos.filter((i) => ['OPEN', 'CLOSED', 'ALLOTTED'].includes(i.status) || (i.status === 'LISTED' && Date.now() - i.listedAt < 180000));
    return live.length ? publicView(live[live.length - 1]) : null;
  };
  const adminView = () => DB.ipos.map((i) => ({ ...i, demand: demand(i), times: times(i), bids: Object.keys(i.bids).map((k) => ({ id: k, team: DB.users[k] ? DB.users[k].name : 'Removed team', ...i.bids[k], result: i.results ? i.results[k] || null : null })) })).reverse();
  function resetAll() { DB.ipos.forEach((i) => { Object.assign(i, { status: 'DRAFT', bids: {}, results: null, endsAt: null }); ['openedAt', 'closedAt', 'allottedAt', 'listedAt', 'finalTimes', 'drawMode'].forEach((k) => delete i[k]); }); }
  return { create, edit, open, bid, close, allot: runAllotment, list, setGmp, setListPrice, cancel, tick, teamView, stageView, adminView, resetAll };
}

module.exports = { allot, parseIpo, createIpoDesk };
