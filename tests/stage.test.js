'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { startGame } = require('./helper');
const { parseHeadlines, createHeadlineFeed, tagHeadline, stageSchedule, createRankTracker } = require('../stage');

test('stage calendar uses IST and preserves the configured square-off time', () => {
  const day = Date.parse('2026-12-01T04:00:00Z');
  assert.deepEqual(stageSchedule(day, '15:15'), {
    weekday: true,
    openAt: Date.parse('2026-12-01T03:45:00Z'),
    squareAt: Date.parse('2026-12-01T09:45:00Z'),
    closeAt: Date.parse('2026-12-01T10:00:00Z')
  });
  assert.equal(stageSchedule(day, null).squareAt, null);
  assert.equal(stageSchedule(Date.parse('2026-12-06T00:00:00Z'), '15:15').weekday, false);
});

test('RSS headlines are cached, dated, escaped by the XML parser and tagged from the competition list', async () => {
  let now = Date.parse('2026-12-01T04:00:00Z'), calls = 0;
  const xml = '<rss><channel><item><title><![CDATA[HDFC Bank & markets]]></title>' +
    '<pubDate>Tue, 01 Dec 2026 03:55:00 GMT</pubDate></item><item><title>Undated</title></item></channel></rss>';
  const feed = createHeadlineFeed({ clock: () => now, fetcher: async () => ++calls === 1 ? new Response(xml) : new Response('', { status: 503 }) });
  await feed.refresh();
  assert.equal(feed.headlines()[0].headline, 'HDFC Bank & markets');
  assert.equal(tagHeadline(feed.headlines()[0].headline, [{ sym: 'HDFCBANK', name: 'HDFC Bank Limited' }]), 'HDFCBANK');
  assert.equal(tagHeadline('Not a Reliance quote', [{ sym: 'TCS', name: 'Tata Consultancy Services' }]), '');
  assert.deepEqual(parseHeadlines('<!DOCTYPE rss [<!ENTITY test "bad">]>' + xml), []);
  await feed.refresh();
  assert.equal(calls, 1);
  now += 60_000;
  await feed.refresh();
  assert.equal(calls, 2);
  assert.equal(feed.headlines().length, 1);
  now += 49 * 3_600_000;
  assert.deepEqual(feed.headlines(), []);
});

test('movement includes previous ranks outside the visible top ten', () => {
  const track = createRankTracker();
  const keys = Array.from({ length: 11 }, (_, i) => 'Team ' + i);
  const rank = (order) => order.map((key, i) => ({ key, rank: i + 1 }));
  track(rank(keys));
  const next = track(rank([keys.at(-1), ...keys.slice(0, -1)]));
  assert.equal(next[0].movement, 10);
  assert.equal(next[1].movement, -1);
  assert.equal(next.length, 10);
});

test('the projector gets standings, IPO results and news without any secret', { timeout: 40000 }, async (t) => {
  const g = await startGame(t);
  await g.admin('setPriceMode', { mode: 'frozen' });
  for (const slug of ['/live-screen', '/screen']) assert.match((await g.call(slug)).body, /Live Leaderboard/);
  const a = await g.team('Alpha Bulls (SRCC)'), b = await g.team('Beta');
  const snap = async () => {
    const stop = new AbortController(), r = await fetch(g.base + '/api/stage/stream', { signal: stop.signal }), reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
    let text = ''; while (!/data: .*\n\n/.test(text)) text += (await reader.read()).value;
    stop.abort(); return JSON.parse(/data: (.*)\n\n/.exec(text)[1]);
  };
  let s = await snap();
  assert.equal(s.stocks.length, 23); assert.equal(s.teams[0].college, 'SRCC'); assert.equal(s.teamCount, 2);
  assert.doesNotMatch(JSON.stringify(s), /@gmail|passHash|"cash"|positions/);
  await g.admin('market', { open: true });
  assert.equal((await a.trade({ sym: 'RELIANCE', side: 'SELL', product: 'MIS', qty: 360 })).status, 400, 'over the limit');
  await g.admin('wallet', { id: a.id, mode: 'add', amount: 1000000, reason: 'test' });
  await a.trade({ sym: 'RELIANCE', side: 'SELL', product: 'MIS', qty: 400 });
  await g.admin('createIpo', { name: 'Zomatao', sym: 'ZOMATAO', low: 72, high: 76, lotSize: 100, maxLots: 2, totalLots: 1, gmp: 22, cutoff: 75.5, listPrice: 113.25 });
  assert.equal((await snap()).ipo, null);
  const id = (await g.state()).ipos[0].id;
  await g.admin('openIpo', { id, minutes: 5 }); await a.bid(id, 1, 76); await b.bid(id, 2, 76);
  s = await snap();
  assert.equal(s.whales[0].side, 'SHORTED'); assert.equal(s.ipo.applied, 2); assert.doesNotMatch(JSON.stringify(s.ipo), /75\.5|113\.25/);
  await g.admin('closeIpo', { id }); await g.admin('allotIpo', { id });
  s = await snap();
  assert.equal(s.ipo.winners.length, 1); assert.equal(s.ipo.cutoff, 75.5); assert.doesNotMatch(JSON.stringify(s.ipo), /113\.25/);
  await g.admin('listIpo', { id }); s = await snap();
  assert.equal(s.ipo.listPrice, 113.25); assert.equal(s.stocks.length, 24);
  await g.admin('setStageFreeze', { frozen: true });
  await g.admin('wallet', { id: b.id, mode: 'add', amount: 5000000, reason: 'hidden while frozen' });
  await g.admin('news', { headline: 'RBI policy bulletin', breaking: true, impacts: [] });
  s = await snap();
  assert.equal(s.teams[0].name, 'Alpha Bulls'); assert.equal(s.breaking.headline, 'RBI policy bulletin');
  await g.admin('setStageFreeze', { frozen: false });
  assert.equal((await snap()).teams[0].name, 'Beta');
});
