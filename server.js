const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { Server } = require('socket.io');
const { DatabaseSync } = require('node:sqlite');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const databasePath = process.env.DATABASE_PATH || path.join(__dirname, 'duels.sqlite');
const db = new DatabaseSync(databasePath);
db.exec(`CREATE TABLE IF NOT EXISTS duels (
  id INTEGER PRIMARY KEY,
  created_at TEXT NOT NULL,
  duration_seconds INTEGER NOT NULL,
  winner TEXT,
  player_one_stutters INTEGER NOT NULL,
  player_two_stutters INTEGER NOT NULL
)`);

app.use(express.static(path.join(__dirname, 'src')));
app.use(express.json());
app.get('/api/health', (_req, res) => res.json({ ok: true }));
app.get('/api/turnstile-config', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ siteKey: process.env.TURNSTILE_SITE_KEY || '' });
});
app.post('/api/results', (req, res) => {
  const { durationSeconds = 0, winner = 'tie', myStutters = 0, opponentStutters = 0 } = req.body || {};
  const stmt = db.prepare('INSERT INTO duels (created_at, duration_seconds, winner, player_one_stutters, player_two_stutters) VALUES (?, ?, ?, ?, ?)');
  const info = stmt.run(
    new Date().toISOString(),
    Math.max(0, Number(durationSeconds) || 0),
    String(winner).slice(0, 24),
    Math.max(0, Number(myStutters) || 0),
    Math.max(0, Number(opponentStutters) || 0)
  );
  res.json({ id: info.lastInsertRowid });
});

// The passage is selected by the server and sent only to the player whose turn it is.
const passagesPath = path.join(__dirname, 'src', 'passages.json');
const passages = JSON.parse(fs.readFileSync(passagesPath, 'utf8'));
if (!Array.isArray(passages) || passages.length === 0 || passages.some(passage => typeof passage !== 'string' || !passage.trim())) {
  throw new Error('passages.json must contain a non-empty JSON array of paragraph strings.');
}
const baseSeconds = { easy: 35, medium: 25, hard: 15 };
const roundStep = { easy: 2.5, medium: 2, hard: 1 };
const waiting = new Map();
const rooms = new Map();

async function verifyTurnstileToken(token) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!process.env.TURNSTILE_SITE_KEY || !secret) {
    return { success: false, message: 'Turnstile is not configured on the server.' };
  }
  if (typeof token !== 'string' || !token || token.length > 2048) {
    return { success: false, message: 'Complete the Cloudflare check and try again.' };
  }
  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret, response: token }),
      signal: AbortSignal.timeout(10000)
    });
    const result = await response.json();
    if (result.success && result.action === 'find_duel') return { success: true };
    return { success: false, message: 'Cloudflare verification failed. Please try again.' };
  } catch (error) {
    console.error('Turnstile verification request failed:', error.message);
    return { success: false, message: 'Cloudflare verification is temporarily unavailable.' };
  }
}

function clearRoomTimer(room) {
  if (room.timer) clearTimeout(room.timer);
  room.timer = null;
}

function startTurn(room) {
  if (!rooms.has(room.name)) return;
  const playerId = room.order[room.turnIndex];
  room.currentPlayerId = playerId;
  room.phase = 'countdown';
  io.to(room.name).emit('turn-countdown', {
    round: room.round,
    playerId,
    seconds: 3
  });
  room.timer = setTimeout(() => beginReading(room), 3000);
}

function beginReading(room) {
  if (!rooms.has(room.name)) return;
  const playerId = room.currentPlayerId;
  const opponentId = room.players.find(id => id !== playerId);
  const seconds = room.seconds;
  const passage = passages[Math.floor(Math.random() * passages.length)];
  room.phase = 'reading';
  room.turnStartedAt = Date.now();
  room.currentStutters = 0;
  io.to(playerId).emit('turn-reading', { round: room.round, seconds, passage });
  io.to(opponentId).emit('opponent-reading', { round: room.round, seconds });
  room.timer = setTimeout(() => finishTurn(room, playerId, room.currentStutters), seconds * 1000);
}

function finishTurn(room, playerId, reportedStutters) {
  if (!rooms.has(room.name) || room.phase !== 'reading' || room.currentPlayerId !== playerId) return;
  clearRoomTimer(room);
  const stutters = Math.max(0, Number(reportedStutters) || 0);
  room.results.push({ playerId, stutters });
  room.phase = 'between-turns';
  io.to(room.name).emit('turn-ended', {
    round: room.round,
    playerId,
    stutters,
    timedOut: Date.now() - room.turnStartedAt >= room.seconds * 1000
  });

  if (room.results.length === 2) {
    const [first, second] = room.results;
    const totalSeconds = Math.max(0, Math.round((Date.now() - room.startedAt) / 1000));
    if (first.stutters > 0 || second.stutters > 0) {
      const loserId = first.stutters > 0 ? first.playerId : second.playerId;
      io.to(room.name).emit('duel-over', {
        round: room.round,
        scores: room.results,
        loserId,
        totalSeconds
      });
      clearRoomTimer(room);
      room.phase = 'finished';
      for (const playerId of room.players) {
        const playerSocket = io.sockets.sockets.get(playerId);
        if (playerSocket) playerSocket.data.room = null;
      }
      rooms.delete(room.name);
      return;
    }

    const nextSeconds = Math.max(5, room.seconds - roundStep[room.difficulty]);
    room.round += 1;
    room.seconds = nextSeconds;
    room.results = [];
    room.order.reverse();
    room.turnIndex = 0;
    room.phase = 'round-break';
    io.to(room.name).emit('clean-round', { round: room.round, seconds: nextSeconds });
    room.timer = setTimeout(() => startTurn(room), 2200);
    return;
  }

  room.turnIndex += 1;
  room.timer = setTimeout(() => startTurn(room), 1400);
}

io.on('connection', socket => {
  socket.on('find-partner', async (request = {}, acknowledge) => {
    const payload = request && typeof request === 'object' ? request : {};
    if (socket.data.room) {
      acknowledge?.({ success: false, message: 'You are already in a duel.' });
      return;
    }
    const verification = await verifyTurnstileToken(payload.token);
    if (!verification.success) {
      acknowledge?.(verification);
      return;
    }
    acknowledge?.({ success: true });
    const requestedDifficulty = payload.difficulty;
    const difficulty = Object.hasOwn(baseSeconds, requestedDifficulty) ? requestedDifficulty : 'medium';
    for (const [id, entry] of waiting) {
      if (entry.socket.connected && id !== socket.id) {
        waiting.delete(id);
        const firstPlayer = entry.socket;
        const players = [id, socket.id];
        const roomName = `duel-${id}-${socket.id}`;
        const starterId = players[Math.floor(Math.random() * 2)];
        const room = {
          name: roomName,
          players,
          ready: new Set(),
          difficulty: entry.difficulty,
          seconds: baseSeconds[entry.difficulty],
          round: 1,
          results: [],
          order: [starterId, players.find(playerId => playerId !== starterId)],
          turnIndex: 0,
          currentPlayerId: null,
          phase: 'connecting',
          startedAt: Date.now(),
          timer: null
        };
        rooms.set(roomName, room);
        firstPlayer.join(roomName);
        socket.join(roomName);
        firstPlayer.data.room = socket.data.room = roomName;
        firstPlayer.emit('matched', {
          room: roomName,
          peerId: socket.id,
          initiator: true,
          difficulty: room.difficulty,
          starterId
        });
        socket.emit('matched', {
          room: roomName,
          peerId: id,
          initiator: false,
          difficulty: room.difficulty,
          starterId
        });
        return;
      }
    }
    waiting.set(socket.id, { socket, difficulty });
    socket.emit('waiting');
  });

  socket.on('duel-ready', () => {
    const room = rooms.get(socket.data.room);
    if (!room || room.phase !== 'connecting') return;
    room.ready.add(socket.id);
    if (room.ready.size === 2) {
      room.phase = 'starting';
      room.startedAt = Date.now();
      startTurn(room);
    }
  });

  socket.on('signal', ({ to, data } = {}) => {
    if (to && data && socket.data.room) {
      const room = rooms.get(socket.data.room);
      if (room?.players.includes(to)) io.to(to).emit('signal', { from: socket.id, data });
    }
  });

  socket.on('turn-progress', ({ stutters } = {}) => {
    const room = rooms.get(socket.data.room);
    if (room?.phase === 'reading' && room.currentPlayerId === socket.id) {
      room.currentStutters = Math.max(0, Number(stutters) || 0);
    }
  });

  socket.on('turn-finished', ({ stutters } = {}) => {
    const room = rooms.get(socket.data.room);
    if (!room) return;
    finishTurn(room, socket.id, stutters);
  });

  socket.on('disconnect', () => {
    waiting.delete(socket.id);
    const roomName = socket.data.room;
    const room = rooms.get(roomName);
    if (!room) return;
    clearRoomTimer(room);
    socket.to(roomName).emit('partner-left');
    for (const playerId of room.players) {
      const playerSocket = io.sockets.sockets.get(playerId);
      if (playerSocket) playerSocket.data.room = null;
    }
    rooms.delete(roomName);
  });
});

const port = process.env.PORT || 3000;
server.listen(port, () => console.log(`Stutter Duel running on http://localhost:${port}`));
