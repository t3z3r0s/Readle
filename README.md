# Stutter Duel

A small random video read-aloud duel prototype. HTML/CSS/JavaScript live in `src/`; the Node server handles matchmaking/signaling and stores results in a local SQLite database (`duels.sqlite`).

## Run locally

1. Install Node.js 22.5 or later (the server uses Node's built-in SQLite support).
2. In this folder run `npm install`.
3. Run `npm start` and visit `http://localhost:3000`.
4. Allow camera and microphone access. Open a second browser/device on the same server to test a match.

Camera access requires localhost or HTTPS. The first player and second player are connected using WebRTC; a STUN server helps peers connect, but some networks require a TURN relay for reliable connections.

## Stutter counting

The prototype uses the browser's Web Speech Recognition API to estimate repeated words and common fillers. Browser support differs, and it cannot detect every stutter reliably. It does not upload or save audio. Results are only estimates and are stored locally by the server.

## Hosting / cloud SQL

Do not connect browser JavaScript directly to a SQL database or expose database credentials in `src/app.js`. The included Express API writes results server-side to SQLite. For a public deployment, use a managed PostgreSQL database (for example, a hosted Postgres service), replace the SQLite insert in `server.js` with a server-side Postgres client, configure its connection URL as a private environment variable, and deploy the Node server over HTTPS. For worldwide matchmaking, run multiple server instances with a shared Socket.IO adapter/queue; this prototype's waiting queue is in memory and only works within one server process.

## Database table

`duels` stores creation time, round duration, winner, and both players' estimated stutter counts. The SQLite file is created the first time the server starts.
