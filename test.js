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
async function game(n, config, mode) {
  const host = await connect();
  const { code, hostToken } = await ask(host, 'createRoom', { config, mode });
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
const chat = (s, text) => ask(s, 'teamChat', { text });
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
  async 'offline is the default and has no team rooms'() {
    const g = await game(7, { mafia: 2, doctor: 2, detective: 0 });
    const [m] = g.by('mafia');
    assert.equal(g.host.view.mode, 'offline');
    assert.equal(m.view.team, null); assert.equal(g.host.view.teams, null);
    assert.equal((await chat(m, 'hello')).ok, false);
    const odd = await connect();
    await ask(odd, 'createRoom', { config: {}, mode: 'nonsense' }); await sleep(60);
    assert.equal(odd.view.mode, 'offline');
  },
  async 'online: chat reaches only living teammates and God'() {
    const g = await game(9, { mafia: 2, doctor: 2, detective: 1 }, 'online');
    let [m1, m2] = g.by('mafia'); const [d1, d2] = g.by('doctor'); const [det] = g.by('detective');
    const villagers = g.by('villager');
    const outsiders = [d1, d2, det, ...villagers];
    let leaks = 0;
    for (const p of outsiders) p.on('state', () => leaks++);
    assert((await chat(m1, '  <b>secret plan</b>  ')).ok); await sleep(60);
    await send(m1, 'nightAction', { type: 'mafia', targetId: d1.id });
    assert.equal(leaks, 0, 'nobody else is even notified');
    assert.deepEqual(m2.view.team.chat, [{ from: m1.id, name: m2.view.roster.find((p) => p.id === m1.id).name, text: '<b>secret plan</b>' }]);
    assert.equal(m2.view.team.votes[m1.id], d1.id);
    assert.equal(g.host.view.teams.find((t) => t.role === 'mafia').chat.length, 1);
    // a full refresh to everyone still leaks nothing
    m1 = await rejoin(g, m1);
    assert.equal(m1.view.team.chat[0].from, m1.id, 'your own lines stay yours after a reconnect');
    assert.equal(m1.view.team.votes[m1.id], d1.id);
    for (const p of outsiders) {
      assert(!JSON.stringify(p.view).includes('secret plan'));
      assert.equal(p.view.teams, null); assert.equal(p.view.mafiaVotes, null);
    }
    assert.equal(d1.view.team.role, 'doctor'); assert.deepEqual(d1.view.team.chat, []);
    // a role with one member picks alone; villagers and God cannot post
    assert.equal(det.view.team, null); assert.equal(det.view.myAction.type, 'detective');
    for (const s of [det, villagers[0], g.host]) assert.equal((await chat(s, 'hi')).ok, false);
    assert.equal(villagers[0].view.team, null); assert.equal(villagers[0].view.myAction, null);
    // limits, and junk input does not crash the server
    assert.equal((await chat(m2, '   ')).ok, false);
    m2.emit('teamChat'); m2.emit('teamChat', null); m2.emit('teamChat', { text: { a: 1 } });
    await sleep(400);
    assert((await chat(m2, 'x'.repeat(999))).ok);
    assert.equal((await chat(m2, 'again')).ok, false, 'too fast'); await sleep(60);
    assert.equal(m1.view.team.chat.at(-1).text.length, 300);
  },
  async 'online: more than half decides, undecided teams do nothing'() {
    const g = await game(12, { mafia: 3, doctor: 2, detective: 2 }, 'online');
    const [m1, m2, m3] = g.by('mafia'); const [d1, d2] = g.by('doctor'); const [t1, t2] = g.by('detective');
    const [a, b, c] = g.by('villager');
    const team = (role) => g.host.view.teams.find((t) => t.role === role);
    const found = []; for (const t of [t1, t2]) t.on('detectiveResult', (r) => found.push(r));
    const kill = (s, t) => send(s, 'nightAction', { type: 'mafia', targetId: t.id });
    await kill(m1, a); await kill(m2, b); await kill(m3, c);
    assert.equal(team('mafia').decided, null, '1-1-1');
    await kill(m2, a);
    assert.equal(team('mafia').decided, a.id, '2 of 3');
    await send(d1, 'nightAction', { type: 'doctor', targetId: a.id });
    await send(d2, 'nightAction', { type: 'doctor', targetId: b.id });
    assert.equal(team('doctor').decided, null, '1-1 is not a decision');
    await send(t1, 'nightAction', { type: 'detective', targetId: m1.id });
    await send(g.host, 'resolveNight');
    assert.equal(g.host.view.phase, 'night', 'waits for undecided teams');
    await send(m1, 'resolveNight', { force: true });
    assert.equal(g.host.view.phase, 'night', 'only God can force it');
    await send(t2, 'nightAction', { type: 'detective', targetId: m1.id });
    await chat(m1, 'done');
    await send(g.host, 'resolveNight', { force: true });
    assert.equal(g.host.view.phase, 'day');
    assert(!isAlive(g, a), 'split doctors saved nobody');
    assert.deepEqual(found.map((f) => f.isMafia), [true, true]);
    // next night: old chat is gone, doctors agree and save, nobody forced
    await send(g.host, 'startVoting'); await send(g.host, 'endVoting');
    assert.deepEqual(m1.view.team.chat, []);
    for (const m of [m1, m2]) await kill(m, b);
    for (const d of [d1, d2]) await send(d, 'nightAction', { type: 'doctor', targetId: b.id });
    for (const t of [t1, t2]) await send(t, 'nightAction', { type: 'detective', targetId: c.id });
    await send(g.host, 'resolveNight');
    assert.equal(g.host.view.phase, 'day'); assert(isAlive(g, b)); assert(g.host.view.lastNight.saved);
    // a mafia is voted out: 2 left, so both must agree, and the dead one is cut off
    await send(g.host, 'dayEliminate', { targetId: m3.id });
    assert.equal(m3.view.team, null); assert.equal((await chat(m3, 'psst')).ok, false);
    await kill(m1, b); assert.equal(team('mafia').decided, null);
    await kill(m2, b); assert.equal(team('mafia').decided, b.id);
    // undecided mafia kill nobody
    await kill(m2, c); await send(g.host, 'resolveNight', { force: true });
    assert.equal(g.host.view.lastNight.diedName, null);
    // last member standing: back to a solo pick
    await send(g.host, 'dayEliminate', { targetId: m2.id });
    assert.equal(m1.view.team, null); await kill(m1, b);
    assert.equal(team('mafia').decided, b.id);
  },
  async 'online: killing a detective does not change that night\'s investigation'() {
    const g = await game(8, { mafia: 1, doctor: 0, detective: 2 }, 'online');
    const [m] = g.by('mafia'); const [t1, t2] = g.by('detective');
    let split = null; t2.on('detectiveResult', (r) => (split = r));
    await send(m, 'nightAction', { type: 'mafia', targetId: t1.id });
    await send(t2, 'nightAction', { type: 'detective', targetId: m.id });
    await send(g.host, 'resolveNight', { force: true });
    assert(!isAlive(g, t1)); assert.equal(split, null, '1 of 2 is not a majority');
  },
  async 'malformed messages never stop the server'() {
    const events = ['createRoom', 'joinRoom', 'rejoinRoom', 'startGame', 'nightAction', 'teamChat', 'resolveNight', 'breakTie',
      'startVoting', 'dayVote', 'endVoting', 'cancelVoting', 'dayEliminate', 'removePlayer', 'leaveRoom', 'resetGame', 'newGame', 'error'];
    const bad = { toString: 1 }; // throws when used as text
    // every event, in every phase, from the host and from a player
    const abuse = async (online, stage, asHost, ev) => {
      const host = await connect();
      const { code } = await ask(host, 'createRoom', { config: { mafia: 1, doctor: 0, detective: 0 }, mode: online });
      const ps = [];
      for (let i = 0; i < 4; i++) { const s = await connect(); await ask(s, 'joinRoom', { code, name: `P${i}` }); ps.push(s); }
      if (stage !== 'lobby') host.emit('startGame');
      if (stage === 'day' || stage === 'voting') host.emit('resolveNight', { force: true });
      if (stage === 'voting') host.emit('startVoting');
      const s = asHost ? host : ps[0];
      for (const p of [undefined, null, 5, 'x', [], [null], { code: 5, config: 5, targetId: 5 }, { code: bad, targetId: bad, config: { mafia: bad }, text: bad },
        { code, name: bad, phone: bad }, { code, name: 5, token: bad }]) s.emit(ev, p);
      s.emit(ev); s.emit(ev, null, 'not a function');
      for (const x of [host, ...ps]) { await ask(x, 'rejoinRoom', { code: '----' }); x.disconnect(); open.delete(x); }
    };
    for (const ev of events) {
      await Promise.all([undefined, 'online'].flatMap((m) => ['lobby', 'night', 'day', 'voting'].flatMap((stage) =>
        [true, false].map((asHost) => abuse(m, stage, asHost, ev)))));
    }
    assert.equal(proc.exitCode, null);
    const s = await connect();
    assert.equal((await ask(s, 'joinRoom', { code: { toString: 1 } })).ok, false, 'a bad request still gets an answer');
  },
  async 'after moving to another room, the old room is silent'() {
    const g = await game(6, { mafia: 1, doctor: 0, detective: 1 });
    const other = await connect();
    const { code } = await ask(other, 'createRoom', { config: { mafia: 1, doctor: 0, detective: 0 } });
    const [x] = g.by('detective');
    await send(x, 'nightAction', { type: 'detective', targetId: g.by('mafia')[0].id });
    await ask(x, 'leaveRoom', {});
    const heard = [];
    x.onAny((ev, d) => heard.push([ev, d?.code]));
    await toDay(g);
    assert.deepEqual(heard, [], 'nothing arrives after leaving');
    await ask(x, 'joinRoom', { code, name: 'X' }); await sleep(60);
    assert.equal(x.view.code, code); heard.length = 0;
    await send(g.host, 'newGame'); await send(g.host, 'resetGame');
    await send(g.host, 'removePlayer', { targetId: x.id });
    assert.deepEqual(heard, [], 'old room cannot reach them in the new one');
    // removed by the host, then joined elsewhere: the first room ending must not close the second
    const y = g.players.find((p) => p !== x);
    await send(g.host, 'removePlayer', { targetId: y.id });
    await ask(y, 'joinRoom', { code, name: 'Y' }); await sleep(60); heard.length = 0;
    let ended = false; y.on('gameEnded', () => (ended = true));
    await send(g.host, 'endGame');
    assert.equal(ended, false); assert.deepEqual(heard, []);
    await send(other, 'startGame');
    assert.equal(x.view.code, code); assert.equal(y.view.code, code);
  },
  async 'one phone is one player, however often it joins'() {
    const host = await connect();
    const { code } = await ask(host, 'createRoom', { config: { mafia: 1, doctor: 0, detective: 0 } });
    const ps = [];
    for (let i = 0; i < 4; i++) { const s = await connect(); await ask(s, 'joinRoom', { code, name: `P${i}` }); ps.push(s); }
    const names = () => host.view.roster.map((p) => p.name);
    // double tap: both taps get the same seat, and the last name typed wins
    const [x] = ps;
    const taps = await Promise.all([ask(x, 'joinRoom', { code, name: 'Ann' }), ask(x, 'joinRoom', { code, name: 'Anna', phone: '91' })]);
    assert(taps[0].ok && taps[0].token === taps[1].token); await sleep(60);
    assert.deepEqual(names(), ['Anna', 'P1', 'P2', 'P3']); assert.equal(host.view.roster[0].phone, '91');
    // left mid-game, host goes back to the lobby, joins again
    await send(host, 'startGame'); await ask(x, 'leaveRoom', {}); await send(host, 'resetGame');
    assert.equal(host.view.roster[0].connected, false);
    assert((await ask(x, 'joinRoom', { code, name: 'Anna' })).ok); await sleep(60);
    assert.deepEqual(names(), ['Anna', 'P1', 'P2', 'P3']); assert.equal(host.view.roster[0].connected, true);
    await send(host, 'startGame');
    assert.equal(host.view.roster.filter((p) => p.role === 'mafia').length, 1);
    assert.equal(x.view.you.role, host.view.roster[0].role);
    // leaving the lobby frees the seat; joining again adds one back
    await send(host, 'resetGame'); await ask(x, 'leaveRoom', {}); await ask(x, 'joinRoom', { code, name: 'Anna' }); await sleep(60);
    assert.deepEqual(names(), ['P1', 'P2', 'P3', 'Anna']);
  },
  async 'a detective keeps the finding after reconnecting, and nobody else gets it'() {
    for (const mode of ['offline', 'online']) {
      const g = await game(9, { mafia: 1, doctor: 0, detective: 2 }, mode);
      const [m] = g.by('mafia'); const [d1, d2] = g.by('detective');
      for (const d of [d1, d2]) await send(d, 'nightAction', { type: 'detective', targetId: m.id });
      await send(m, 'nightAction', { type: 'mafia', targetId: d2.id });
      await toDay(g);
      const found = { name: m.view.you.name, isMafia: true };
      const back = await rejoin(g, d1);
      assert.deepEqual(back.view.investigation, found);
      await send(g.host, 'startVoting');
      assert.deepEqual(back.view.investigation, found, 'still there while voting');
      for (const s of [g.host, ...g.players]) if (s !== back) assert.equal(s.view.investigation, null, 'also not the dead detective');
      await send(g.host, 'endVoting');
      assert.equal(back.view.phase, 'night'); assert.equal(back.view.investigation, null, 'gone the next night');
      await send(g.host, 'resolveNight', { force: true });
      assert.equal(back.view.phase, 'day'); assert.equal(back.view.investigation, null, 'nobody investigated last night');
    }
  },
};

async function onlineRestart() {
  await boot();
  const g = await game(6, { mafia: 2, doctor: 0, detective: 0 }, 'online');
  const [m1] = g.by('mafia');
  await chat(m1, 'before restart'); await sleep(60);
  // rooms saved by the previous version have no mode and no chat
  await stop();
  const file = path.join(DATA_DIR, 'rooms.json');
  const saved = JSON.parse(fs.readFileSync(file));
  const old = structuredClone(saved[g.code]); old.code = 'OLD1'; delete old.mode; delete old.night.chat;
  fs.writeFileSync(file, JSON.stringify({ ...saved, OLD1: old }));
  await boot();
  const back = await connect();
  await ask(back, 'rejoinRoom', { code: g.code, token: m1.token }); await sleep(60);
  assert.equal(back.view.mode, 'online'); assert.equal(back.view.team.chat[0].text, 'before restart');
  const legacy = await connect();
  await ask(legacy, 'rejoinRoom', { code: 'OLD1', token: m1.token }); await sleep(60);
  assert.equal(legacy.view.mode, 'offline'); assert.equal(legacy.view.team, null);
  await stop();
}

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
  await onlineRestart(); console.log('ok - online rooms survive restarts, older rooms stay offline');
})().then(() => 0, (e) => { console.error(e); return 1; }).then((code) => {
  if (proc) proc.kill();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  process.exit(code);
});
