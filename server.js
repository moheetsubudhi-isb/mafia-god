/* ------------------------------------------------------------------ *
 *  MAFIA — GOD SERVER
 *  The server is the single source of truth. It holds every secret
 *  (who is mafia, who the doctor saved, detective results) and only
 *  ever sends each connected socket the slice it is allowed to see.
 *  Browsers are never trusted with hidden information.
 * ------------------------------------------------------------------ */

const path = require('path');
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
// bound to loopback by default (assumes a reverse proxy on the same host).
// In a container there is no such proxy inside the netns, so HOST=0.0.0.0
// lets the tunnel container reach it over the docker network.
const HOST = process.env.HOST || '127.0.0.1';
// how long day voting stays open once the host starts it
const VOTE_MS = Number(process.env.VOTE_MS) || 5 * 60 * 1000;

/* ----------------------------- state ------------------------------ */
// rooms are kept in memory for speed, but mirrored to disk so a server
// restart (crash, deploy, reboot) doesn't wipe an in-progress game.
// Players reconnect via a persistent token (see rejoinRoom) rather than
// their socket id, which changes every time they reconnect.
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'rooms.json');

// A room written by an older build can be missing fields this build expects
// (e.g. night.investigations was renamed to night.detectiveVotes). Restoring
// one unmigrated would crash buildView and take the live game down, so
// normalize every restored room up to the current shape.
function normalizeNight(night) {
  if (!night) return null;
  const doctorVotes = night.doctorVotes || night.doctorChoiceBy || {};
  // an older build recorded only the last doctor's pick in saveTarget —
  // carry it forward as a vote so a mid-game deploy doesn't lose the save
  if (!Object.keys(doctorVotes).length && night.saveTarget) doctorVotes.__legacy = night.saveTarget;
  return {
    mafiaVotes: night.mafiaVotes || {},
    doctorVotes,
    detectiveVotes: night.detectiveVotes || night.investigations || {},
    mafiaTie: night.mafiaTie || null,
    chat: night.chat || {},
  };
}

function loadRooms() {
  try {
    const saved = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    for (const room of Object.values(saved)) {
      // sockets from the previous process are all gone — everyone is
      // "disconnected" until their browser rejoins with its saved token.
      for (const p of Object.values(room.players || {})) p.connected = false;
      room.night = normalizeNight(room.night);
      if (room.phase === 'night' && !room.night) room.night = normalizeNight({});
    }
    return saved;
  } catch {
    return {};
  }
}

function saveRooms() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(rooms));
}

const rooms = loadRooms(); // code -> room

const ROLE = { MAFIA: 'mafia', DOCTOR: 'doctor', DETECTIVE: 'detective', VILLAGER: 'villager' };

// Every night role acts as a team: one shared decision per night, and
// teammates recognize each other. Only villagers have no night team.
function isTeamRole(role) {
  return role === ROLE.MAFIA || role === ROLE.DETECTIVE || role === ROLE.DOCTOR;
}
function teammatesOf(room, player) {
  if (!isTeamRole(player.role)) return [];
  return playersArr(room)
    .filter((p) => p.role === player.role && p.id !== player.id)
    .map((p) => p.name);
}

/* --------------------- night teams (online mode) ------------------- */
// Rooms are 'offline' (everyone in one place) unless created as 'online'.
// Online, each night role with 2+ living members gets a private room to chat
// in, and acts only when more than half of its living members pick the same
// target. Two targets can never both have that, so there are no ties.
const VOTE_KEY = { mafia: 'mafiaVotes', doctor: 'doctorVotes', detective: 'detectiveVotes' };
const CHAT_MAX_CHARS = 300;
const CHAT_MAX_LINES = 100;
const CHAT_GAP_MS = 300;

const isOnline = (room) => room.mode === 'online';

function teamStatus(room, role) {
  const members = aliveOf(room, role).map((p) => p.id);
  const votes = room.night?.[VOTE_KEY[role]] || {};
  const need = Math.floor(members.length / 2) + 1;
  const tally = {};
  for (const id of members) if (votes[id]) tally[votes[id]] = (tally[votes[id]] || 0) + 1;
  const decided = Object.keys(tally).find((id) => tally[id] >= need) || null;
  return { role, members, votes, need, decided, chat: room.night?.chat?.[role] || [] };
}
function nightTeams(room) {
  return Object.keys(VOTE_KEY).map((role) => teamStatus(room, role)).filter((t) => t.members.length);
}

function makeCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no confusing chars
  let code;
  do {
    code = Array.from({ length: 4 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');
  } while (rooms[code]);
  return code;
}

function normalizePhone(raw) {
  if (!raw) return '';
  let d = String(raw).replace(/\D/g, ''); // digits only (drops +, spaces, dashes)
  d = d.replace(/^00/, '');               // strip international 00 prefix
  return d.slice(0, 15);
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function playersArr(room) {
  return room.order.map((id) => room.players[id]).filter(Boolean);
}
function alivePlayers(room) {
  return playersArr(room).filter((p) => p.alive);
}
function aliveOf(room, role) {
  return alivePlayers(room).filter((p) => p.role === role);
}

/* ------------------------- view building -------------------------- */
// The host always sees every role; everyone does once the game is over.
// Until then a player sees only their own role, plus their teammates' while
// alive. Dead players get no extra roles, so they have nothing to leak.
function buildView(room, socketId) {
  const me = room.players[socketId];
  const isHost = socketId === room.hostId;
  const amDead = me ? !me.alive : false;
  const spectator = isHost || amDead;

  const roster = playersArr(room).map((p) => {
    const showRole =
      isHost ||
      room.phase === 'over' ||
      (me && p.id === me.id) ||
      // teammates recognize each other — mafia know their fellow mafia,
      // detectives know their fellow detectives
      (me && me.alive && isTeamRole(me.role) && p.role === me.role);
    return {
      id: p.id,
      name: p.name,
      alive: p.alive,
      connected: p.connected,
      role: showRole ? p.role : null,
      phone: isHost ? p.phone || null : undefined, // numbers never leak to players
    };
  });

  // For the host, show live night progress (who has acted) without leaking
  // more than needed. Players only ever get their own action prompt.
  let nightStatus = null;
  if (isHost && room.phase === 'night') {
    // defensive: never let a malformed night object crash the whole host view
    const n = room.night || {};
    nightStatus = {
      mafiaVoted: Object.keys(n.mafiaVotes || {}).length,
      mafiaTotal: aliveOf(room, ROLE.MAFIA).length,
      doctorActed: Object.keys(n.doctorVotes || {}).length,
      doctorTotal: aliveOf(room, ROLE.DOCTOR).length,
      detectiveActed: Object.keys(n.detectiveVotes || {}).length,
      detectiveTotal: aliveOf(room, ROLE.DETECTIVE).length,
    };
  }

  // My personal night action prompt (living players with a night role).
  let myAction = null;
  if (me && me.alive && room.phase === 'night') {
    const n = room.night || {};
    if (me.role === ROLE.MAFIA) {
      myAction = { type: ROLE.MAFIA, chosen: n.mafiaVotes?.[me.id] || null };
    } else if (me.role === ROLE.DOCTOR) {
      myAction = { type: ROLE.DOCTOR, chosen: n.doctorVotes?.[me.id] || null };
    } else if (me.role === ROLE.DETECTIVE) {
      myAction = { type: ROLE.DETECTIVE, chosen: n.detectiveVotes?.[me.id] || null };
    }
  }

  // Living mafia see each other's current picks so they can agree on a target.
  const mafiaVotes = me && me.alive && me.role === ROLE.MAFIA && room.phase === 'night'
    ? room.night?.mafiaVotes || {}
    : null;

  // Online night rooms: a team's room goes to its living members only, and
  // only while there are 2+ of them. The host can follow every team.
  const onlineNight = isOnline(room) && room.phase === 'night';
  const myTeam = onlineNight && myAction ? teamStatus(room, me.role) : null;

  return {
    code: room.code,
    phase: room.phase,
    round: room.round,
    config: room.config,
    mode: isOnline(room) ? 'online' : 'offline',
    isHost,
    spectator,
    winner: room.winner,
    you: me ? { id: me.id, name: me.name, role: me.role, alive: me.alive } : null,
    roster,
    counts: {
      alive: alivePlayers(room).length,
      mafiaAlive: aliveOf(room, ROLE.MAFIA).length,
      townAlive: alivePlayers(room).length - aliveOf(room, ROLE.MAFIA).length,
    },
    nightStatus,
    myAction,
    mafiaVotes,
    team: myTeam && myTeam.members.length > 1 ? myTeam : null,
    teams: onlineNight && isHost ? nightTeams(room) : null,
    // tied targets waiting for God's decision — host only
    mafiaTie: isHost && room.phase === 'night' ? room.night?.mafiaTie || null : null,
    // day votes are public: everyone sees who is voting for whom.
    // msLeft, not a timestamp, so a phone with a wrong clock still counts down right.
    voting: room.voting
      ? { msLeft: Math.max(0, room.voting.endsAt - Date.now()), votes: room.voting.votes }
      : null,
    narration: room.narration.slice(-30),
    // last night's finding, for living detectives only; kept here so a phone
    // that refreshes or reconnects during the day still shows it
    investigation: me && me.alive && me.role === ROLE.DETECTIVE && room.phase === 'day'
      ? room.investigation || null
      : null,
    lastNight: room.lastNight, // summary of what happened at the most recent resolution
  };
}

// A seat outlives its player: someone who left mid-game can already be in
// another room on the same socket. Only send to sockets still in this room.
function sendTo(room, id, event, data) {
  if (io.sockets.sockets.get(id)?.data.roomCode === room.code) io.to(id).emit(event, data);
}

function pushState(room) {
  // send a tailored view to every connected socket in the room
  const ids = [room.hostId, ...room.order];
  for (const id of ids) {
    if (!id) continue;
    sendTo(room, id, 'state', buildView(room, id));
  }
  saveRooms();
}

// Team activity goes to that team and the host only, so nobody else's phone
// reacts when a night team is busy.
function pushTeam(room, role) {
  for (const id of [room.hostId, ...aliveOf(room, role).map((p) => p.id)]) {
    sendTo(room, id, 'state', buildView(room, id));
  }
  saveRooms();
}

function narrate(room, text) {
  room.narration.push({ t: Date.now(), text });
}

/* ------------------------- game mechanics ------------------------- */
function assignRoles(room) {
  const players = playersArr(room);
  const { mafia, doctor, detective } = room.config;
  const villagers = players.length - mafia - doctor - detective;

  const bag = [];
  for (let i = 0; i < mafia; i++) bag.push(ROLE.MAFIA);
  for (let i = 0; i < doctor; i++) bag.push(ROLE.DOCTOR);
  for (let i = 0; i < detective; i++) bag.push(ROLE.DETECTIVE);
  for (let i = 0; i < villagers; i++) bag.push(ROLE.VILLAGER);
  shuffle(bag);

  players.forEach((p, i) => (p.role = bag[i]));

  // tell each player their role privately; mafia and detectives also learn their team
  for (const p of players) {
    sendTo(room, p.id, 'youAre', { role: p.role, teammates: teammatesOf(room, p) });
  }
}

function startNight(room) {
  stopVoting(room);
  room.phase = 'night';
  room.round += 1;
  room.night = { mafiaVotes: {}, doctorVotes: {}, detectiveVotes: {}, mafiaTie: null, chat: {} };
  room.lastNight = null;
  room.investigation = null;
  narrate(room, `Night ${room.round} falls. The town is asleep.`);
  pushState(room);
}

// Every target sharing the highest vote count: [] = no votes, 2+ = a tie.
function topTargets(votes) {
  const tally = {};
  for (const t of Object.values(votes)) tally[t] = (tally[t] || 0) + 1;
  const top = Object.entries(tally).sort((a, b) => b[1] - a[1]);
  if (!top.length) return [];
  const best = top[0][1];
  return top.filter(([, c]) => c === best).map(([id]) => id);
}

// Doctor and detective teams: most-voted wins, ties broken at random.
function majorityPick(votes) {
  const tied = topTargets(votes);
  return tied.length ? tied[Math.floor(Math.random() * tied.length)] : null;
}

// A tied mafia vote is not resolved here: the night pauses until the host
// picks one of the tied names (see 'breakTie'), which arrives as godPick.
function resolveNight(room, godPick) {
  const n = room.night;
  const online = isOnline(room);
  // online: a team without a majority does nothing tonight
  const decided = (role) => teamStatus(room, role).decided;

  const targets = online ? [decided(ROLE.MAFIA)].filter(Boolean) : topTargets(n.mafiaVotes);
  if (targets.length > 1 && !godPick) {
    n.mafiaTie = targets;
    pushState(room);
    return;
  }
  const killId = godPick || targets[0] || null;
  // the doctors' one shared save — same majority + random tiebreak as the
  // kill, so two doctors disagreeing no longer means "whoever clicked last"
  const saveId = online ? decided(ROLE.DOCTOR) : majorityPick(n.doctorVotes);
  // read before anyone dies: a dead detective's vote still counts tonight
  const investigateId = online ? decided(ROLE.DETECTIVE) : majorityPick(n.detectiveVotes);
  n.chat = {}; // team chats last one night
  const saved = !!(killId && saveId && killId === saveId);
  let diedName = null;
  if (killId && !saved) {
    const victim = room.players[killId];
    if (victim && victim.alive) {
      victim.alive = false;
      diedName = victim.name;
    }
  }

  room.lastNight = {
    round: room.round,
    diedName,
    saved,
    savedName: saved ? room.players[saveId]?.name : null,
  };

  // detective investigation = the team's one shared target for the night,
  // revealed to every living detective at once (mirrors the mafia kill).
  if (investigateId) {
    const target = room.players[investigateId];
    if (target) {
      const result = { name: target.name, isMafia: target.role === ROLE.MAFIA };
      room.investigation = result;
      for (const p of alivePlayers(room)) {
        if (p.role === ROLE.DETECTIVE) sendTo(room, p.id, 'detectiveResult', result);
      }
    }
  }

  if (diedName) narrate(room, `Dawn breaks. ${diedName} did not survive the night.`);
  else if (saved) narrate(room, `Dawn breaks. The mafia struck, but the doctor saved the target — no one died.`);
  else narrate(room, `Dawn breaks. Everyone survived the night.`);

  if (checkWin(room)) return;
  startDay(room);
}

function startDay(room) {
  room.phase = 'day';
  narrate(room, `Day ${room.round}: discuss on WhatsApp. Voting opens when the host starts it.`);
  pushState(room);
}

/* --------------------------- day voting --------------------------- */
// room.voting = { endsAt, votes: { voterId: targetId } } while voting is open.
// Timer handles can't be serialized, so they live outside the room; endsAt is
// saved with it, which lets a restart re-arm the timer.
const voteTimers = {}; // code -> timeout

function armVoteTimer(room) {
  clearTimeout(voteTimers[room.code]);
  voteTimers[room.code] = setTimeout(() => closeVoting(room), Math.max(0, room.voting.endsAt - Date.now()));
}

function stopVoting(room) {
  clearTimeout(voteTimers[room.code]);
  delete voteTimers[room.code];
  room.voting = null;
}

function closeVoting(room) {
  if (!room.voting) return; // already closed by the host or the timer
  const { votes } = room.voting;
  stopVoting(room);
  const cast = Object.entries(votes).map(([v, t]) => `${room.players[v].name} → ${room.players[t].name}`);
  narrate(room, cast.length ? `Votes: ${cast.join(', ')}.` : 'Nobody voted.');
  const top = topTargets(votes);
  dayEliminate(room, top.length === 1 ? top[0] : null); // tie or no votes: nobody dies
}

// Votes are keyed by socket id, which changes on reconnect. Move the player's
// own votes and every vote against them to the new id, or they could vote
// twice and a kill aimed at them would silently miss.
function remapVotes(room, oldId, newId) {
  const swap = (id) => (id === oldId ? newId : id);
  const remap = (votes) => Object.fromEntries(Object.entries(votes).map(([v, t]) => [swap(v), swap(t)]));
  if (room.voting) room.voting.votes = remap(room.voting.votes);
  if (room.night) {
    for (const k of ['mafiaVotes', 'doctorVotes', 'detectiveVotes']) room.night[k] = remap(room.night[k]);
    if (room.night.mafiaTie) room.night.mafiaTie = room.night.mafiaTie.map(swap);
    for (const line of Object.values(room.night.chat || {}).flat()) line.from = swap(line.from);
  }
}

function dayEliminate(room, targetId) {
  if (targetId) {
    const p = room.players[targetId];
    if (p && p.alive) {
      p.alive = false;
      narrate(room, `The town voted. ${p.name} was eliminated — they were ${p.role.toUpperCase()}.`);
    }
  } else {
    narrate(room, `The town could not agree. No one was eliminated.`);
  }
  if (checkWin(room)) return;
  startNight(room);
}

function checkWin(room) {
  const mafiaAlive = aliveOf(room, ROLE.MAFIA).length;
  const townAlive = alivePlayers(room).length - mafiaAlive;
  if (mafiaAlive === 0) {
    room.winner = 'town';
    room.phase = 'over';
    narrate(room, `The last mafia is gone. TOWN WINS.`);
    pushState(room);
    return true;
  }
  if (mafiaAlive >= townAlive) {
    room.winner = 'mafia';
    room.phase = 'over';
    narrate(room, `The mafia now equal or outnumber the town. MAFIA WINS.`);
    pushState(room);
    return true;
  }
  return false;
}

/* --------------------------- socket wiring ------------------------ */
io.on('connection', (socket) => {
  socket.data.roomCode = null;

  // Browsers can send anything, and an uncaught error here would stop the
  // server for every room. Handlers always get an object and a callable ack,
  // and one that still fails is logged and refused.
  const on = (event, handler) => socket.on(event, (...args) => {
    const last = args[args.length - 1];
    const ack = typeof last === 'function' ? last : () => {};
    const payload = args[0] && typeof args[0] === 'object' ? args[0] : {};
    try {
      handler(payload, ack);
    } catch (err) {
      console.error(`Bad "${event}" message ignored:`, err);
      ack({ ok: false, error: 'Something went wrong. Try again.' });
    }
  });

  // A socket is in one room at a time, so an old room's broadcasts stop here.
  const enterRoom = (code) => {
    if (socket.data.roomCode && socket.data.roomCode !== code) socket.leave(socket.data.roomCode);
    socket.data.roomCode = code;
    socket.join(code);
  };

  on('createRoom', ({ config, mode }, cb) => {
    const clean = {
      mafia: Math.max(1, Math.min(10, parseInt(config?.mafia) || 1)),
      doctor: Math.max(0, Math.min(10, parseInt(config?.doctor) || 0)),
      detective: Math.max(0, Math.min(10, parseInt(config?.detective) || 0)),
    };
    const code = makeCode();
    rooms[code] = {
      code,
      hostId: socket.id,
      hostToken: crypto.randomUUID(), // lets the host's browser reclaim this room after a reconnect
      phase: 'lobby',
      round: 0,
      config: clean,
      mode: mode === 'online' ? 'online' : 'offline',
      players: {},
      order: [],
      night: null,
      lastNight: null,
      narration: [{ t: Date.now(), text: 'Room created. Waiting for players to join.' }],
      winner: null,
    };
    enterRoom(code);
    cb && cb({ ok: true, code, hostToken: rooms[code].hostToken });
    pushState(rooms[code]);
  });

  on('joinRoom', ({ code, name, phone }, cb) => {
    code = String(code || '').toUpperCase().trim();
    const room = rooms[code];
    if (!room) return cb && cb({ ok: false, error: 'No room with that code.' });
    if (room.phase !== 'lobby') return cb && cb({ ok: false, error: 'That game has already started.' });
    name = String(name || '').trim().slice(0, 20) || 'Player';
    // one seat per phone: a double tap on Join, or coming back after leaving,
    // takes the seat this phone already has instead of adding a second player
    const seat = room.players[socket.id];
    const returning = seat && !seat.connected;
    if (seat) {
      Object.assign(seat, { name, phone: normalizePhone(phone), connected: true });
    } else {
      room.players[socket.id] = {
        id: socket.id,
        token: crypto.randomUUID(), // lets this player's browser reclaim their seat after a reconnect
        name,
        phone: normalizePhone(phone),
        role: null,
        alive: true,
        connected: true,
        isHost: false,
      };
      room.order.push(socket.id);
    }
    enterRoom(code);
    if (!seat || returning) narrate(room, `${name} joined.`);
    cb && cb({ ok: true, code, token: room.players[socket.id].token });
    pushState(room);
  });

  // Reclaims a seat after a reconnect — a dropped connection, a page
  // refresh, or the server itself having restarted. The old socket id
  // is dead either way; the token is what proves who this browser is.
  on('rejoinRoom', ({ code, token, isHost }, cb) => {
    code = String(code || '').toUpperCase().trim();
    const room = rooms[code];
    if (!room) return cb && cb({ ok: false, error: 'Room no longer exists.' });

    if (isHost) {
      if (!token || token !== room.hostToken) return cb && cb({ ok: false, error: 'Invalid host session.' });
      room.hostId = socket.id;
      enterRoom(code);
      cb && cb({ ok: true, code });
      pushState(room);
      return;
    }

    const oldId = Object.keys(room.players).find((id) => room.players[id].token === token);
    if (!oldId) return cb && cb({ ok: false, error: 'Could not find your seat in this room.' });

    const player = room.players[oldId];
    delete room.players[oldId];
    player.id = socket.id;
    player.connected = true;
    room.players[socket.id] = player;
    remapVotes(room, oldId, socket.id);
    room.order = room.order.map((id) => (id === oldId ? socket.id : id));
    if (room.hostId === oldId) room.hostId = socket.id;

    enterRoom(code);
    cb && cb({ ok: true, code });

    if (player.role) {
      io.to(socket.id).emit('youAre', { role: player.role, teammates: teammatesOf(room, player) });
    }
    pushState(room);
  });

  on('startGame', () => {
    const room = rooms[socket.data.roomCode];
    if (!room || socket.id !== room.hostId || room.phase !== 'lobby') return;
    const total = room.order.length;
    const need = room.config.mafia + room.config.doctor + room.config.detective;
    if (total < 4) return io.to(socket.id).emit('toast', 'Need at least 4 players.');
    if (need > total) return io.to(socket.id).emit('toast', 'More special roles than players.');
    assignRoles(room);
    narrate(room, `Roles dealt to ${total} players.`);
    startNight(room);
  });

  on('nightAction', ({ type, targetId }) => {
    const room = rooms[socket.data.roomCode];
    if (!room || room.phase !== 'night' || room.night.mafiaTie) return;
    const me = room.players[socket.id];
    if (!me || !me.alive || me.role !== type) return;
    const target = room.players[targetId];
    if (!target || !target.alive) return;

    if (type === ROLE.MAFIA) {
      room.night.mafiaVotes[me.id] = targetId;
    } else if (type === ROLE.DOCTOR) {
      room.night.doctorVotes[me.id] = targetId;
    } else if (type === ROLE.DETECTIVE) {
      // vote toward the team's one shared investigation target — same
      // majority + random-tiebreak resolution as the mafia kill, resolved
      // (and revealed to the whole detective team) at dawn.
      room.night.detectiveVotes[me.id] = targetId;
    }
    if (isOnline(room)) pushTeam(room, me.role);
    else pushState(room);
  });

  // Online mode: private chat for a night team with 2+ living members.
  on('teamChat', (msg, reply) => {
    const room = rooms[socket.data.roomCode];
    const me = room?.players[socket.id];
    if (!room || !isOnline(room) || room.phase !== 'night' || !me?.alive || !isTeamRole(me.role)
      || aliveOf(room, me.role).length < 2) return reply({ ok: false, error: 'Team chat is closed.' });
    const text = String(msg?.text ?? '').trim().slice(0, CHAT_MAX_CHARS);
    if (!text) return reply({ ok: false, error: 'Type a message first.' });
    const now = Date.now();
    if (now - (socket.data.lastChat || 0) < CHAT_GAP_MS) return reply({ ok: false, error: 'Too fast. Try again.' });
    socket.data.lastChat = now;
    const lines = room.night.chat[me.role] || [];
    room.night.chat[me.role] = [...lines, { from: me.id, name: me.name, text }].slice(-CHAT_MAX_LINES);
    reply({ ok: true });
    pushTeam(room, me.role);
  });

  on('resolveNight', (opts) => {
    const room = rooms[socket.data.roomCode];
    if (!room || socket.id !== room.hostId || room.phase !== 'night') return;
    // someone may have changed their pick just as the host pressed the button
    if (isOnline(room) && !opts?.force && nightTeams(room).some((t) => !t.decided)) {
      return io.to(socket.id).emit('toast', 'A team has not decided yet.');
    }
    resolveNight(room);
  });

  // Mafia vote was tied: God makes the final call, from the tied names only.
  on('breakTie', ({ targetId } = {}) => {
    const room = rooms[socket.data.roomCode];
    if (!room || socket.id !== room.hostId || room.phase !== 'night') return;
    if (!room.night.mafiaTie?.includes(targetId)) return;
    resolveNight(room, targetId);
  });

  on('startVoting', () => {
    const room = rooms[socket.data.roomCode];
    if (!room || socket.id !== room.hostId || room.phase !== 'day' || room.voting) return;
    room.voting = { endsAt: Date.now() + VOTE_MS, votes: {} };
    armVoteTimer(room);
    narrate(room, 'Voting is open.');
    pushState(room);
  });

  // One active vote per player: voting again moves it.
  on('dayVote', ({ targetId } = {}) => {
    const room = rooms[socket.data.roomCode];
    if (!room || !room.voting || Date.now() >= room.voting.endsAt) return;
    const me = room.players[socket.id];
    const target = room.players[targetId];
    if (!me || !me.alive || !target || !target.alive || target === me) return; // no self-votes
    room.voting.votes[me.id] = targetId;
    pushState(room);
  });

  on('endVoting', () => {
    const room = rooms[socket.data.roomCode];
    if (!room || socket.id !== room.hostId) return;
    closeVoting(room);
  });

  on('cancelVoting', () => {
    const room = rooms[socket.data.roomCode];
    if (!room || socket.id !== room.hostId || !room.voting) return;
    stopVoting(room);
    narrate(room, 'The host cancelled the vote. Back to discussion.');
    pushState(room);
  });

  // Manual fallback for a vote held outside the app.
  on('dayEliminate', ({ targetId } = {}) => {
    const room = rooms[socket.data.roomCode];
    if (!room || socket.id !== room.hostId || room.phase !== 'day' || room.voting) return;
    if (!room.players[targetId]?.alive) return;
    dayEliminate(room, targetId);
  });

  on('resetGame', () => {
    const room = rooms[socket.data.roomCode];
    if (!room || socket.id !== room.hostId) return;
    stopVoting(room);
    for (const p of playersArr(room)) {
      p.role = null;
      p.alive = true;
    }
    room.phase = 'lobby';
    room.round = 0;
    room.night = null;
    room.lastNight = null;
    room.investigation = null;
    room.winner = null;
    room.narration = [{ t: Date.now(), text: 'New game. Waiting in the lobby.' }];
    pushState(room);
  });

  // Same players, freshly shuffled roles — skips the lobby entirely if the
  // room still has enough players for the current role config.
  on('newGame', () => {
    const room = rooms[socket.data.roomCode];
    if (!room || socket.id !== room.hostId) return;
    stopVoting(room);
    for (const p of playersArr(room)) {
      p.role = null;
      p.alive = true;
    }
    room.phase = 'lobby';
    room.round = 0;
    room.night = null;
    room.lastNight = null;
    room.investigation = null;
    room.winner = null;

    const total = room.order.length;
    const need = room.config.mafia + room.config.doctor + room.config.detective;
    if (total < 4 || need > total) {
      room.narration = [{ t: Date.now(), text: 'New game. Waiting in the lobby.' }];
      pushState(room);
      return;
    }
    room.narration = [{ t: Date.now(), text: 'New game — roles reshuffled.' }];
    assignRoles(room);
    narrate(room, `Roles dealt to ${total} players.`);
    startNight(room);
  });

  // A deliberate "Leave game" — distinct from an accidental drop. Only an
  // intentional leave (or a host removal) releases the seat; a network blip
  // always holds it. In-game leavers keep their seat so the role balance and
  // win condition stay intact; they simply stop rejoining.
  on('leaveRoom', (_payload, cb) => {
    const room = rooms[socket.data.roomCode];
    if (!room) return cb && cb({ ok: true });
    const p = room.players[socket.id];
    if (p && room.phase === 'lobby') {
      delete room.players[socket.id];
      room.order = room.order.filter((id) => id !== socket.id);
      narrate(room, `${p.name} left the lobby.`);
    } else if (p) {
      p.connected = false;
      narrate(room, `${p.name} left the game.`);
    }
    socket.leave(room.code);
    socket.data.roomCode = null;
    cb && cb({ ok: true });
    if (rooms[room.code]) pushState(room);
  });

  // Host clears out a no-show before dealing roles. Lobby-only: once roles
  // are dealt, removing someone would corrupt the role balance mid-game.
  on('removePlayer', ({ targetId }) => {
    const room = rooms[socket.data.roomCode];
    if (!room || socket.id !== room.hostId || room.phase !== 'lobby') return;
    const p = room.players[targetId];
    if (!p) return;
    delete room.players[targetId];
    room.order = room.order.filter((id) => id !== targetId);
    sendTo(room, targetId, 'removed');
    narrate(room, `${p.name} was removed from the lobby by the host.`);
    pushState(room);
  });

  // The host explicitly closing the room, instead of waiting on a timeout.
  on('endGame', () => {
    const room = rooms[socket.data.roomCode];
    if (!room || socket.id !== room.hostId) return;
    stopVoting(room);
    io.to(room.code).emit('gameEnded');
    delete rooms[room.code];
    saveRooms();
  });

  on('disconnect', () => {
    const room = rooms[socket.data.roomCode];
    if (!room) return;
    if (socket.id === room.hostId) {
      // Don't close the room just because the host's connection dropped — a
      // wifi blip or a server restart looks identical to this from here, and
      // rejoinRoom lets them reclaim it. The room now only goes away when the
      // host explicitly ends it (see 'endGame' above).
      narrate(room, 'The host disconnected. Waiting for them to reconnect...');
      io.to(room.code).emit('toast', 'Host disconnected — waiting for them to reconnect.');
      pushState(room);
      return;
    }
    const p = room.players[socket.id];
    if (p) {
      // Never drop the seat on disconnect — phones blip constantly while a
      // big group trickles into the lobby, and deleting the seat destroys the
      // token that rejoinRoom needs, ejecting them permanently. The host
      // removes genuine no-shows explicitly via 'removePlayer'.
      p.connected = false;
      narrate(room, `${p.name} lost connection (seat held).`);
      pushState(room);
    }
  });
});

// resume votes that were open when the previous process stopped
for (const room of Object.values(rooms)) if (room.voting) armVoteTimer(room);

server.listen(PORT, HOST, () => {
  console.log(`Mafia God server running on http://${HOST}:${PORT}`);
});

// flush state to disk before pm2/systemd tears the process down
function shutdown() {
  saveRooms();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
