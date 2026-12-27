// Plays real games against a real server with simulated players.
// Run: npm test (needs Node 22+, for its built-in WebSocket)
const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { io } = require('./node_modules/socket.io/client-dist/socket.io.js');

const PORT = 3917;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mafia-test-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let proc;
const open = new Set();

async function boot(voteMs = 60000) {
  proc = spawn(process.execPath, ['server.js'], {
    cwd: __dirname, env: { ...process.env, PORT, DATA_DIR, VOTE_MS: voteMs, HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    proc.stdout.once('data', resolve);
    proc.once('exit', () => reject(new Error('server exited')));
  });
}
async function stop() {
  for (const s of open) s.disconnect();
  open.clear();
  const gone = new Promise((r) => proc.once('exit', r));
  proc.kill('SIGTERM');
  await gone;
}
async function connect() {
  const s = io(`http://127.0.0.1:${PORT}`, { transports: ['websocket'], forceNew: true, reconnection: false });
  s.on('state', (v) => (s.view = v));
  await new Promise((resolve, reject) => { s.on('connect', resolve); s.on('connect_error', reject); });
  open.add(s);
  return s;
}
const ask = (s, ev, data) => new Promise((r) => s.emit(ev, data, r));
async function send(s, ev, data) { s.emit(ev, data); await sleep(60); }
async function until(check, what) {
  for (let i = 0; i < 100; i++) { if (check()) return; await sleep(30); }
  assert.fail(`timed out: ${what}`);
}
async function game(n, config) {
  const host = await connect();
  const { code, hostToken } = await ask(host, 'createRoom', { config });
  const players = [];
  for (let i = 0; i < n; i++) {
    const s = await connect();
    s.token = (await ask(s, 'joinRoom', { code, name: `P${i}` })).token;
    players.push(s);
  }
  await send(host, 'startGame');
  const by = (role) => players.filter((p) => p.view.you.role === role);
  return { host, players, code, hostToken, by };
}
async function rejoin(g, s) {
  s.disconnect(); open.delete(s);
  const next = await connect();
  next.token = s.token;
  assert((await ask(next, 'rejoinRoom', { code: g.code, token: s.token })).ok);
  g.players[g.players.indexOf(s)] = next;
  await sleep(60);
  return next;
}
const aliveCount = (g) => g.host.view.counts.alive;
const isAlive = (g, s) => g.host.view.roster.find((p) => p.id === s.id).alive;
const toDay = (g) => send(g.host, 'resolveNight');
const vote = (s, t) => send(s, 'dayVote', { targetId: t.id });

const tests = {
  async 'top vote dies, votes are public, a new vote moves the old one'() {
    const g = await game(7, { mafia: 1, doctor: 0, detective: 0 });
    await toDay(g);
    const [a, b, c, d] = g.by('villager');
    await vote(a, d);
    assert.equal(g.host.view.voting, null, 'no votes during discussion');
    await send(a, 'startVoting');
    assert.equal(g.host.view.voting, null, 'only the host opens voting');
    await send(g.host, 'startVoting');
    await vote(a, a);
    assert.deepEqual(a.view.voting.votes, {}, 'no self-votes');
    await vote(a, c); await vote(a, a); await vote(a, d); await vote(b, d);
    assert.deepEqual(c.view.voting.votes, { [a.id]: d.id, [b.id]: d.id });
    assert(c.view.roster.filter((p) => p.role).length === 1, 'roles stay hidden');
    await send(g.host, 'dayEliminate', { targetId: c.id });
    assert.equal(g.host.view.phase, 'day', 'manual entry blocked while voting');
    await send(g.host, 'endVoting');
    assert(!isAlive(g, d)); assert.equal(g.host.view.phase, 'night'); assert.equal(g.host.view.round, 2);
    const seen = d.view.roster.filter((p) => p.role).map((p) => p.id);
    assert.deepEqual(seen, [d.id], 'the dead see only their own role');
    await send(g.host, 'endVoting');
    assert.equal(g.host.view.round, 2, 'closing twice does nothing');
    // next day: votes start empty and the dead cannot vote or be voted for
    await toDay(g); await send(g.host, 'startVoting');
    assert.deepEqual(a.view.voting.votes, {});
    await vote(d, a); await vote(a, d);
    assert.deepEqual(a.view.voting.votes, {});
  },
  async 'day tie and empty vote kill nobody, cancel clears, manual entry works'() {
    const g = await game(6, { mafia: 1, doctor: 0, detective: 0 });
    const [a, b, c] = g.by('villager');
    await toDay(g); await send(g.host, 'startVoting');
    await vote(a, b); await vote(b, a); await send(g.host, 'endVoting');
    assert.equal(aliveCount(g), 6); assert.equal(g.host.view.phase, 'night');
    await toDay(g); await send(g.host, 'startVoting'); await send(g.host, 'endVoting');
    assert.equal(aliveCount(g), 6); assert.equal(g.host.view.phase, 'night');
    await toDay(g); await send(g.host, 'startVoting'); await vote(a, b);
    await send(g.host, 'cancelVoting');
    assert.equal(g.host.view.phase, 'day'); assert.equal(g.host.view.voting, null);
    await send(g.host, 'dayEliminate', { targetId: null });
    assert.equal(g.host.view.phase, 'day', 'no "no elimination" option');
    await send(g.host, 'dayEliminate', { targetId: c.id });
    assert(!isAlive(g, c)); assert.equal(g.host.view.phase, 'night');
  },
  async 'voting out the last mafia ends the game'() {
    const g = await game(4, { mafia: 1, doctor: 0, detective: 0 });
    await toDay(g); await send(g.host, 'startVoting');
    await vote(g.by('villager')[0], g.by('mafia')[0]); await send(g.host, 'endVoting');
    assert.equal(g.host.view.phase, 'over'); assert.equal(g.host.view.winner, 'town');
    for (const p of g.players) assert(p.view.roster.every((r) => r.role), 'all roles shown at the end');
  },
  async 'reconnecting keeps one vote and votes against you'() {
    const g = await game(6, { mafia: 1, doctor: 0, detective: 0 });
    await toDay(g); await send(g.host, 'startVoting');
    let [a, b, c] = g.by('villager');
    await vote(a, b); await vote(c, b);
    a = await rejoin(g, a); b = await rejoin(g, b);
    assert.deepEqual(a.view.voting.votes, { [a.id]: b.id, [c.id]: b.id });
    await vote(a, c);
    assert.equal(Object.keys(a.view.voting.votes).length, 2);
    await vote(a, b); await send(g.host, 'endVoting');
    assert(!isAlive(g, b));
    // same at night: the kill follows a target who reconnects
    const m = g.by('mafia')[0];
    await send(m, 'nightAction', { type: 'mafia', targetId: c.id });
    c = await rejoin(g, c); await toDay(g);
    assert(!isAlive(g, c));
  },
  async 'mafia know each other; a tie waits for God; doctor still saves'() {
    const g = await game(8, { mafia: 2, doctor: 1, detective: 0 });
    const [m1, m2] = g.by('mafia'); const [doc] = g.by('doctor'); let [a, b, c] = g.by('villager');
    assert.equal(m1.view.roster.find((p) => p.id === m2.id).role, 'mafia');
    await send(m1, 'nightAction', { type: 'mafia', targetId: a.id });
    await send(m2, 'nightAction', { type: 'mafia', targetId: b.id });
    assert.equal(m2.view.mafiaVotes[m1.id], a.id);
    assert.equal(a.view.mafiaVotes, null); assert.equal(doc.view.mafiaVotes, null);
    await toDay(g);
    assert.equal(g.host.view.phase, 'night');
    assert.deepEqual([...g.host.view.mafiaTie].sort(), [a.id, b.id].sort());
    assert.equal(m1.view.mafiaTie, null);
    b = await rejoin(g, b); // tied player reconnects while God decides
    await send(g.host, 'breakTie', { targetId: c.id });
    await send(m1, 'breakTie', { targetId: a.id });
    assert.equal(g.host.view.phase, 'night', 'only God, only tied names');
    await send(g.host, 'breakTie', { targetId: b.id });
    assert(!isAlive(g, b)); assert(isAlive(g, a)); assert.equal(g.host.view.phase, 'day');
    // next night: tie again, doctor protects God's pick
    await send(g.host, 'startVoting'); await send(g.host, 'endVoting');
    await send(m1, 'nightAction', { type: 'mafia', targetId: a.id });
    await send(m2, 'nightAction', { type: 'mafia', targetId: c.id });
    await send(doc, 'nightAction', { type: 'doctor', targetId: a.id });
    await toDay(g); await send(g.host, 'breakTie', { targetId: a.id });
    assert(isAlive(g, a)); assert(g.host.view.lastNight.saved);
  },
};

async function timerAndRestart() {
  await boot(1500);
  const g = await game(5, { mafia: 1, doctor: 0, detective: 0 });
  const [a, b] = g.by('villager');
  const back = async () => { const h = await connect(); await ask(h, 'rejoinRoom', { code: g.code, token: g.hostToken, isHost: true }); await sleep(60); return h; };
  await toDay(g); await send(g.host, 'startVoting'); await vote(a, b);
  await until(() => g.host.view.phase === 'night', 'timer closes voting');
  assert.equal(aliveCount(g), 4);
  await vote(a, g.by('mafia')[0]); assert.equal(g.host.view.voting, null, 'late vote ignored');
  // restart mid-vote: the timer resumes and still closes the vote
  await toDay(g); await send(g.host, 'startVoting');
  await stop(); await boot(1500);
  g.host = await back();
  assert(g.host.view.voting.msLeft > 0 && g.host.view.voting.msLeft < 1500);
  await until(() => g.host.view.phase === 'night', 'timer resumes after restart');
  // deadline passes while the server is down: result is applied on boot
  await toDay(g); await send(g.host, 'startVoting');
  await stop(); await sleep(1600); await boot(1500);
  g.host = await back();
  assert.equal(g.host.view.phase, 'night'); assert.equal(g.host.view.round, 4);
  await stop();
}

(async () => {
  await boot();
  for (const [name, fn] of Object.entries(tests)) { await fn(); console.log('ok -', name); }
  await stop();
  await timerAndRestart(); console.log('ok - timer closes voting, survives restarts');
})().then(() => 0, (e) => { console.error(e); return 1; }).then((code) => {
  if (proc) proc.kill();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  process.exit(code);
});
