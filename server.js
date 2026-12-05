const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
// Node 22.5+ includes SQLite, avoiding native addon build failures on newer Node versions.
const { DatabaseSync } = require('node:sqlite');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const databasePath = process.env.DATABASE_PATH || path.join(__dirname, 'duels.sqlite');
const db = new DatabaseSync(databasePath);
db.exec(`CREATE TABLE IF NOT EXISTS duels (
 id INTEGER PRIMARY KEY, created_at TEXT NOT NULL, duration_seconds INTEGER NOT NULL,
 winner TEXT, player_one_stutters INTEGER NOT NULL, player_two_stutters INTEGER NOT NULL
)`);
app.use(express.static(path.join(__dirname, 'src')));
app.use(express.json());
app.get('/api/health', (_req, res) => res.json({ ok: true }));
app.post('/api/results', (req, res) => {
  const { durationSeconds = 0, winner = 'tie', myStutters = 0, opponentStutters = 0 } = req.body || {};
  const stmt = db.prepare('INSERT INTO duels (created_at,duration_seconds,winner,player_one_stutters,player_two_stutters) VALUES (?,?,?,?,?)');
  const info = stmt.run(new Date().toISOString(), Math.max(0, Number(durationSeconds)), String(winner).slice(0,24), Math.max(0, Number(myStutters)), Math.max(0, Number(opponentStutters)));
  res.json({ id: info.lastInsertRowid });
});

const waiting = new Map(); // socket id -> socket; public random queue
const rooms = new Map();
io.on('connection', socket => {
  socket.on('find-partner', () => {
    for (const [id, peer] of waiting) {
      if (peer.connected && id !== socket.id) {
        waiting.delete(id);
        const room = `duel-${id}-${socket.id}`;
        socket.join(room); peer.join(room); rooms.set(room, [id, socket.id]);
        socket.data.room = peer.data.room = room;
        peer.emit('matched', { room, peerId: socket.id, initiator: true });
        socket.emit('matched', { room, peerId: id, initiator: false });
        return;
      }
    }
    waiting.set(socket.id, socket);
    socket.emit('waiting');
  });
  socket.on('signal', ({ to, data }) => { if (to && data) io.to(to).emit('signal', { from: socket.id, data }); });
  socket.on('duel-result', result => {
    const room = socket.data.room;
    if (room && rooms.has(room)) {
      const [a,b] = rooms.get(room);
      if (socket.id === a) io.to(b).emit('opponent-result', result);
      else io.to(a).emit('opponent-result', result);
    }
  });
  socket.on('disconnect', () => {
    waiting.delete(socket.id);
    const room = socket.data.room;
    if (room) { socket.to(room).emit('partner-left'); rooms.delete(room); }
  });
});

const port = process.env.PORT || 3000;
server.listen(port, () => console.log(`Stutter Duel running on http://localhost:${port}`));
