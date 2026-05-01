const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

// ─── GAME STATE ───────────────────────────────────────────────
const rooms = {}; // { [roomCode]: Room }

function createRoom(hostId, hostName) {
  return {
    hostId,
    players: [{ id: hostId, name: hostName, money: 50000, power: 0, heat: 0, territory: 1 }],
    phase: 'lobby', // lobby | decision | minigame | resolution | gameover
    round: 1,
    maxRounds: 8,
    actions: {}, // { playerId: actionName }
    minigameResults: {}, // { playerId: { score, outcome } }
    log: [],
    winner: null
  };
}

function genCode() {
  return Math.random().toString(36).substring(2, 6).toUpperCase();
}

function getRoom(code) { return rooms[code]; }

function broadcastRoom(code) {
  const room = rooms[code];
  if (!room) return;
  // Send sanitized state to all
  io.to(code).emit('room_update', sanitizeRoom(room));
}

function sanitizeRoom(room) {
  return {
    phase: room.phase,
    round: room.round,
    maxRounds: room.maxRounds,
    players: room.players,
    log: room.log.slice(-12),
    winner: room.winner,
    hostId: room.hostId,
    actionCount: Object.keys(room.actions).length,
    minigameCount: Object.keys(room.minigameResults).length
  };
}

function addLog(room, msg) {
  room.log.push({ text: msg, ts: Date.now() });
}

// ─── BOT LOGIC ────────────────────────────────────────────────
const BOT_NAMES = ['The Phantom', 'Scarface Jr', 'Ice Queen', 'El Jefe', 'Lady Viper'];
const BOT_ACTIONS = ['business', 'expand', 'heist', 'deal'];
const BOT_DIFFICULTIES = { easy: 0.40, medium: 0.65, hard: 0.85 };

function makeBotDecision(bot, room) {
  // Medium bot strategy
  if (bot.money < 30000) return 'business';
  if (bot.power < 10) return 'expand';
  if (bot.heat > 70) return 'deal';
  // Random weighted
  const rand = Math.random();
  if (rand < 0.25) return 'business';
  if (rand < 0.50) return 'heist';
  if (rand < 0.75) return 'expand';
  return 'deal';
}

function simulateBotMinigame(difficulty) {
  const r = Math.random();
  if (r < difficulty * 0.4) return 'perfect';
  if (r < difficulty) return 'good';
  return 'fail';
}

// ─── RESOLUTION ENGINE ────────────────────────────────────────
const REWARDS = {
  business: { moneyMin: 20000, moneyMax: 40000, powerMin: 2, powerMax: 5, heat: 0 },
  expand:   { moneyMin: 5000,  moneyMax: 15000, powerMin: 5, powerMax: 12, heat: 15 },
  heist:    { moneyMin: 80000, moneyMax: 200000,powerMin: 8, powerMax: 18, heat: 20 },
  deal:     { moneyMin: 10000, moneyMax: 30000, powerMin: 3, powerMax: 8,  heat: -10 }
};

function calcReward(action, outcome) {
  const r = REWARDS[action];
  let moneyMult = outcome === 'perfect' ? 1.5 : outcome === 'good' ? 1.0 : 0.3;
  let powerMult = outcome === 'perfect' ? 1.4 : outcome === 'good' ? 1.0 : 0.2;
  let heatMult  = outcome === 'fail' ? 1.8 : outcome === 'perfect' ? 0.5 : 1.0;

  if (action === 'business') { moneyMult = 1; powerMult = 1; heatMult = 1; }

  return {
    money: Math.round((r.moneyMin + Math.random() * (r.moneyMax - r.moneyMin)) * moneyMult),
    power: Math.round((r.powerMin + Math.random() * (r.powerMax - r.powerMin)) * powerMult),
    heat:  Math.round(r.heat * heatMult)
  };
}

function resolveRound(room) {
  room.phase = 'resolution';

  room.players.forEach(p => {
    const action = room.actions[p.id] || 'business';
    let outcome = 'good';

    if (p.isBot) {
      if (action !== 'business' && action !== 'deal') {
        outcome = simulateBotMinigame(p.botDifficulty || 0.65);
      }
    } else {
      const mg = room.minigameResults[p.id];
      outcome = mg ? mg.outcome : 'good';
    }

    // Raid check
    if (p.heat >= 80 && Math.random() < 0.4) {
      const lost = Math.round(p.money * 0.3);
      const lostPwr = Math.round(p.power * 0.2);
      p.money = Math.max(0, p.money - lost);
      p.power = Math.max(0, p.power - lostPwr);
      p.heat = Math.max(0, p.heat - 30);
      addLog(room, `🚔 RAID! ${p.name} lost $${Math.round(lost/1000)}K and ${lostPwr} power!`);
      return;
    }

    const reward = calcReward(action, outcome);
    p.money = Math.max(0, p.money + reward.money);
    p.power = Math.min(150, p.power + reward.power);
    p.heat = Math.max(0, Math.min(100, p.heat + reward.heat));
    if (action === 'expand') p.territory = (p.territory || 1) + (outcome === 'fail' ? 0 : 1);

    const icon = { business:'💼', expand:'🗺️', heist:'🔓', deal:'🤝' }[action];
    const outLabel = outcome === 'perfect' ? '✨ PERFECT' : outcome === 'good' ? '✅ GOOD' : '❌ FAILED';
    addLog(room, `${icon} ${p.name} — ${action.toUpperCase()} → ${outLabel} | +$${Math.round(reward.money/1000)}K, +${reward.power} PWR`);
  });

  // Check win
  const winner = room.players.find(p => p.power >= 100);
  if (winner || room.round >= room.maxRounds) {
    room.phase = 'gameover';
    const sorted = [...room.players].sort((a,b) => b.power - a.power);
    room.winner = sorted[0];
    addLog(room, `👑 GAME OVER! ${room.winner.name} rules the underworld!`);
  } else {
    room.round++;
    room.actions = {};
    room.minigameResults = {};
    room.phase = 'decision';
    addLog(room, `─── Round ${room.round} begins ───`);
  }

  broadcastRoom(room.code);
}

// ─── SOCKET HANDLERS ─────────────────────────────────────────
io.on('connection', (socket) => {

  socket.on('create_room', ({ name, botCount = 2 }) => {
    const code = genCode();
    rooms[code] = createRoom(socket.id, name);
    rooms[code].code = code;

    // Add bots
    const count = Math.min(Math.max(0, botCount), 4);
    for (let i = 0; i < count; i++) {
      const difficulties = ['easy', 'medium', 'hard'];
      const diff = difficulties[Math.min(i, 2)];
      rooms[code].players.push({
        id: `bot_${i}`,
        name: BOT_NAMES[i % BOT_NAMES.length],
        money: 50000, power: 0, heat: 0, territory: 1,
        isBot: true,
        botDifficulty: BOT_DIFFICULTIES[diff],
        botDiffLabel: diff
      });
    }

    addLog(rooms[code], `🕶️ ${name} founded their empire. ${count} rivals lurk in the shadows.`);
    socket.join(code);
    socket.emit('room_created', { code });
    broadcastRoom(code);
  });

  socket.on('join_room', ({ code, name }) => {
    const room = rooms[code];
    if (!room) { socket.emit('error', { msg: 'Room not found' }); return; }
    if (room.phase !== 'lobby') { socket.emit('error', { msg: 'Game already started' }); return; }
    if (room.players.filter(p => !p.isBot).length >= 6) { socket.emit('error', { msg: 'Room is full' }); return; }

    room.players.push({ id: socket.id, name, money: 50000, power: 0, heat: 0, territory: 1 });
    addLog(room, `🚪 ${name} joined the underworld.`);
    socket.join(code);
    socket.emit('room_joined', { code });
    broadcastRoom(code);
  });

  socket.on('start_game', ({ code }) => {
    const room = rooms[code];
    if (!room || room.hostId !== socket.id) return;
    if (room.players.filter(p => !p.isBot).length < 1) return;
    room.phase = 'decision';
    addLog(room, '🎮 Game started! Round 1 — Choose your move.');
    broadcastRoom(code);
  });

  socket.on('choose_action', ({ code, action }) => {
    const room = rooms[code];
    if (!room || room.phase !== 'decision') return;
    room.actions[socket.id] = action;

    // Auto-fill bots
    room.players.filter(p => p.isBot).forEach(bot => {
      if (!room.actions[bot.id]) {
        room.actions[bot.id] = makeBotDecision(bot, room);
      }
    });

    const humanPlayers = room.players.filter(p => !p.isBot);
    const allHumansActed = humanPlayers.every(p => room.actions[p.id]);

    if (allHumansActed) {
      // Check which humans need minigames
      const risky = humanPlayers.filter(p => ['heist','expand','deal'].includes(room.actions[p.id]));
      if (risky.length > 0) {
        room.phase = 'minigame';
        broadcastRoom(code);
      } else {
        resolveRound(room);
      }
    } else {
      broadcastRoom(code);
    }
  });

  socket.on('submit_minigame', ({ code, outcome, score }) => {
    const room = rooms[code];
    if (!room || room.phase !== 'minigame') return;
    room.minigameResults[socket.id] = { outcome, score };

    const humanPlayers = room.players.filter(p => !p.isBot);
    const riskyHumans = humanPlayers.filter(p => ['heist','expand','deal'].includes(room.actions[p.id]));
    const allDone = riskyHumans.every(p => room.minigameResults[p.id]);

    if (allDone) resolveRound(room);
    else broadcastRoom(code);
  });

  socket.on('play_again', ({ code }) => {
    const room = rooms[code];
    if (!room || room.hostId !== socket.id) return;
    room.players.forEach(p => { p.money = 50000; p.power = 0; p.heat = 0; p.territory = 1; });
    room.phase = 'decision';
    room.round = 1;
    room.actions = {};
    room.minigameResults = {};
    room.log = [];
    room.winner = null;
    addLog(room, '🔄 New game! Round 1 — May the sharpest empire win.');
    broadcastRoom(code);
  });

  socket.on('disconnect', () => {
    Object.keys(rooms).forEach(code => {
      const room = rooms[code];
      if (!room) return;
      const idx = room.players.findIndex(p => p.id === socket.id);
      if (idx !== -1) {
        const name = room.players[idx].name;
        room.players.splice(idx, 1);
        addLog(room, `💨 ${name} vanished.`);
        if (room.players.filter(p => !p.isBot).length === 0) {
          delete rooms[code];
        } else {
          if (room.hostId === socket.id) room.hostId = room.players.find(p => !p.isBot)?.id;
          broadcastRoom(code);
        }
      }
    });
  });
});

app.get('/health', (_, res) => res.json({ ok: true }));

const PORT = process.env.PORT || 4000;
server.listen(PORT, () => console.log(`🕶️ Underworld Tycoon server on :${PORT}`));
