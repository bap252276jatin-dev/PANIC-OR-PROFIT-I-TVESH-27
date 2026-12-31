'use strict';
const { spawn } = require('node:child_process');
const { createServer } = require('node:net');
const { once } = require('node:events');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');

/* Starts the real server on a free port with a clock the test controls. */
exports.startGame = async function startGame(t, startAt = '2026-12-01T06:00:00Z', env = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'pop-'));
  const clock = path.join(dir, 'time'), preload = path.join(dir, 'clock.cjs');
  let now = Date.parse(startAt), child;
  await writeFile(clock, String(now));
  await writeFile(preload, `const fs=require('node:fs');let last=${now};Date.now=()=>{const v=Number(fs.readFileSync(${JSON.stringify(clock)},'utf8'));if(v)last=v;return last;};`);
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  const base = 'http://127.0.0.1:' + port;
  const g = { dir, base, wait: (ms) => new Promise((r) => setTimeout(r, ms)) };
  g.stop = async (signal) => { if (!child || child.exitCode !== null || child.signalCode !== null) return; const e = once(child, 'exit'); child.kill(signal); await e; };
  g.start = async () => {
    child = spawn(process.execPath, ['server.js'], { cwd: path.resolve(__dirname, '..'), stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, PORT: String(port), ADMIN_PASSWORD: 'test-admin',
      DATA_FILE: path.join(dir, 'state.json'), DATABASE_URL: '', BREVO_API_KEY: '', STAGE_RSS_DISABLED: '1', NODE_OPTIONS: '--require=' + preload, ...env } });
    for (let i = 0; i < 100; i++) { if (child.exitCode !== null) throw Error('Server exited.'); try { if ((await fetch(base + '/healthz')).ok) return; } catch {} await g.wait(50); }
    throw Error('Server did not start.');
  };
  g.advance = async (ms) => { now += ms; await writeFile(clock, String(now)); };
  g.call = async (route, body, headers = {}) => {
    const r = await fetch(base + route, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const text = await r.text(); let j; try { j = JSON.parse(text); } catch { j = text; }
    return { status: r.status, body: j };
  };
  g.key = { 'x-admin-key': 'test-admin' };
  g.admin = (action, x) => g.call('/api/admin/action', { action, ...x }, g.key);
  g.state = async () => (await g.call('/api/admin/state', undefined, g.key)).body;
  g.team = async (name) => {
    const email = name.toLowerCase().replace(/[^a-z0-9]/g, '') + '@gmail.com';
    const made = await g.admin('createTeam', { name, email, password: 'secret-' + name });
    if (made.status !== 200) throw Error(made.body.error);
    const token = (await g.call('/api/login', { email, password: 'secret-' + name })).body.token, h = { 'x-token': token };
    return { ...made.body.created[0], token, me: async () => (await g.call('/api/me', undefined, h)).body, trade: (x) => g.call('/api/trade', { product: 'CNC', ...x }, h), bid: (id, lots, price) => g.call('/api/ipo/bid', { id, lots, price }, h), post: (r, b) => g.call(r, b, h) };
  };
  g.quote = async (sym) => (await g.call('/api/quotes?syms=' + sym)).body.items[0];
  t.after(async () => { await g.stop(); await rm(dir, { recursive: true, force: true }); });
  await g.start();
  return g;
};
