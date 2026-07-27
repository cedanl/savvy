// CEDA Tools Platform — Main entry point
// Routes requests to sub-apps under their URL prefixes.

import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8000;
const HOST = process.env.HOST || '0.0.0.0';

const app = express();

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.get('/healthz', (req, res) => {
  res.json({ ok: true, app: 'ceda-tools' });
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const server = http.createServer(app);

// ---- Mount sub-apps ----
// Regiobijeenkomsten tool has its own Express app + WebSocket server.
// We mount it dynamically to keep this file clean.
const { mountRegiobijeenkomsten } = await import('./apps/regiobijeenkomsten/mount.js');
mountRegiobijeenkomsten(app, server);

server.listen(PORT, HOST, () => {
  console.log(`CEDA Tools running at http://localhost:${PORT}`);
});

function shutdown() {
  console.log('Shutting down...');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
