// Mount the regiobijeenkomsten app under /regiobijeenkomsten prefix
import express from 'express';
import { WebSocketServer } from 'ws';
import path from 'node:path';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DEFAULT_REGIOS, validateRegios, aggregate, buildVerslagPrompt, buildFallbackVerslag } from './analyse-lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RECAP_DIR = process.env.RECAP_DIR || '/data/recaps';
const ROOM_CODE_RE = /^[A-Z0-9]{3,16}$/;
const USER_ID_RE = /^[A-Za-z0-9_-]{3,40}$/;
const ADMIN_USER = process.env.ADMIN_USER || 'ceda';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';

function nowInAmsterdam() {
  const d = new Date();
  const local = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Amsterdam',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  }).format(d).replace(' ', 'T');
  const tzPart = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Amsterdam',
    timeZoneName: 'shortOffset',
  }).formatToParts(d).find(p => p.type === 'timeZoneName').value;
  const m = tzPart.match(/GMT([+-])(\d{1,2})(?::?(\d{2}))?/);
  const offset = m ? `${m[1]}${m[2].padStart(2, '0')}:${m[3] || '00'}` : 'Z';
  return `${local}${offset}`;
}

let recapStorageOk = false;
let recapStorageError = null;

async function probeRecapStorage() {
  try {
    await fs.mkdir(RECAP_DIR, { recursive: true });
    const probe = path.join(RECAP_DIR, '.write-probe');
    await fs.writeFile(probe, String(Date.now()));
    await fs.unlink(probe);
    recapStorageOk = true;
    console.log(`[regiobijeenkomsten] storage OK at ${RECAP_DIR}`);
  } catch (err) {
    recapStorageOk = false;
    recapStorageError = `${err.code || 'ERR'}: ${err.message}`;
    console.error(`[regiobijeenkomsten] storage not writable:`, err.message);
  }
}

const roomLocks = new Map();
function withRoomLock(room, fn) {
  const prev = roomLocks.get(room) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  roomLocks.set(room, next);
  next.finally(() => { if (roomLocks.get(room) === next) roomLocks.delete(room); });
  return next;
}

function requireAdmin(req, res, next) {
  if (!ADMIN_PASSWORD) return res.status(503).send('Admin disabled (set ADMIN_PASSWORD).');
  const auth = req.headers.authorization || '';
  const expected = 'Basic ' + Buffer.from(`${ADMIN_USER}:${ADMIN_PASSWORD}`).toString('base64');
  const a = Buffer.from(auth);
  const b = Buffer.from(expected);
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!ok) {
    res.set('WWW-Authenticate', 'Basic realm="recaps"');
    return res.status(401).send('Authentication required');
  }
  next();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const REGIOS_FILE = path.join(RECAP_DIR, 'regios.json');

async function readRegios() {
  try {
    const parsed = JSON.parse(await fs.readFile(REGIOS_FILE, 'utf8'));
    const v = validateRegios(parsed);
    return (v.ok && v.value.length) ? v.value : DEFAULT_REGIOS;
  } catch (err) {
    if (err.code === 'ENOENT') { await writeRegios(DEFAULT_REGIOS).catch(() => {}); return DEFAULT_REGIOS; }
    return DEFAULT_REGIOS;
  }
}

async function writeRegios(list) {
  await fs.mkdir(RECAP_DIR, { recursive: true });
  const tmp = path.join(RECAP_DIR, `regios.${process.pid}.${Date.now()}.json.tmp`);
  try {
    await fs.writeFile(tmp, JSON.stringify(list, null, 2), 'utf8');
    await fs.rename(tmp, REGIOS_FILE);
  } catch (err) { fs.unlink(tmp).catch(() => {}); throw err; }
}

async function readAllRooms() {
  let dirs = [];
  try {
    dirs = (await fs.readdir(RECAP_DIR, { withFileTypes: true }))
      .filter(d => d.isDirectory() && ROOM_CODE_RE.test(d.name)).map(d => d.name);
  } catch (err) { if (err.code !== 'ENOENT') throw err; }
  const out = [];
  for (const code of dirs) {
    try { out.push({ code, state: JSON.parse(await fs.readFile(path.join(RECAP_DIR, code, 'state.json'), 'utf8')) }); }
    catch {} // skip unreadable rooms
  }
  return out;
}

const wsRooms = new Map();

export function mountRegiobijeenkomsten(parentApp, httpServer) {
  const router = express.Router();

  router.get('/healthz', (req, res) => {
    res.json({ ok: recapStorageOk, recapStorage: recapStorageOk ? 'ok' : recapStorageError || 'unknown', rooms: wsRooms.size });
  });

  router.use(express.static(__dirname, {
    index: 'ceda-workshop.html',
    extensions: ['html'],
    maxAge: '5m',
    setHeaders(res, filePath) { if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache'); }
  }));

  router.get('/', (req, res) => { res.sendFile(path.join(__dirname, 'ceda-workshop.html')); });

  router.get('/api/stats', (req, res) => {
    const stats = [...wsRooms.entries()].map(([code, peers]) => ({ room: code, peers: peers.size }));
    res.json({ rooms: stats, total: wsRooms.size });
  });

  router.post('/api/recap', express.json({ limit: '512kb' }), async (req, res) => {
    if (!recapStorageOk) return res.status(503).json({ ok: false, error: 'storage unavailable' });
    const body = req.body;
    if (!body || typeof body !== 'object') return res.status(400).json({ ok: false, error: 'invalid body' });
    const room = String(body.roomCode || '').trim().toUpperCase();
    const userId = String(body.userId || '').trim();
    if (!ROOM_CODE_RE.test(room)) return res.status(400).json({ ok: false, error: 'invalid roomCode' });
    if (!USER_ID_RE.test(userId)) return res.status(400).json({ ok: false, error: 'invalid userId' });
    try {
      const savedAt = await withRoomLock(room, async () => {
        const dir = path.join(RECAP_DIR, room);
        const file = path.join(dir, 'state.json');
        const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
        await fs.mkdir(dir, { recursive: true });
        let merged;
        try {
          const raw = await fs.readFile(file, 'utf8');
          merged = JSON.parse(raw);
          if (!merged?.participants) throw new Error('malformed');
        } catch { merged = { roomCode: room, createdAt: nowInAmsterdam(), participants: {} }; }
        const now = nowInAmsterdam();
        merged.updatedAt = now;
        merged.participants[userId] = { savedAt: now, state: body };
        try { await fs.writeFile(tmp, JSON.stringify(merged, null, 2), 'utf8'); await fs.rename(tmp, file); }
        catch (err) { fs.unlink(tmp).catch(() => {}); throw err; }
        return now;
      });
      res.json({ ok: true, savedAt });
    } catch (err) { res.status(500).json({ ok: false, error: 'storage failure' }); }
  });

  router.get('/admin/recaps', requireAdmin, async (req, res) => {
    let roomDirs = [];
    try {
      roomDirs = (await fs.readdir(RECAP_DIR, { withFileTypes: true }))
        .filter(d => d.isDirectory() && ROOM_CODE_RE.test(d.name)).map(d => d.name).sort();
    } catch {}
    const sections = [];
    for (const room of roomDirs) {
      let files; try { files = await fs.readdir(path.join(RECAP_DIR, room)); } catch { continue; }
      let primary = null;
      if (files.includes('state.json')) {
        const stat = await fs.stat(path.join(RECAP_DIR, room, 'state.json')).catch(() => null);
        if (stat) {
          let updatedAt = null, participantCount = 0;
          try { const p = JSON.parse(await fs.readFile(path.join(RECAP_DIR, room, 'state.json'), 'utf8')); updatedAt = p.updatedAt; participantCount = Object.keys(p.participants || {}).length; } catch {}
          primary = { size: stat.size, mtime: stat.mtime, updatedAt, participantCount };
        }
      }
      const legacyFiles = files.filter(f => f.endsWith('.json') && f !== 'state.json');
      const legacy = [];
      for (const f of legacyFiles) {
        const stat = await fs.stat(path.join(RECAP_DIR, room, f)).catch(() => null);
        if (!stat) continue;
        let saved = null, userName = null;
        try { const p = JSON.parse(await fs.readFile(path.join(RECAP_DIR, room, f), 'utf8')); saved = p.savedAt; userName = p.state?.userName; } catch {}
        legacy.push({ file: f, size: stat.size, mtime: stat.mtime, saved, userName });
      }
      if (primary || legacy.length) sections.push({ room, primary, legacy });
    }
    const PREFIX = '/regiobijeenkomsten';
    const html = `<!doctype html><html lang="nl"><head><meta charset="utf-8"><title>Recaps</title></head><body>
<h1>Recaps</h1>
${sections.length === 0 ? '<p>Nog geen recaps.</p>' : sections.map(s => `<h2>${escapeHtml(s.room)} (${s.primary?.participantCount || 0})</h2>
${s.primary ? `<a href="${PREFIX}/admin/recaps/${encodeURIComponent(s.room)}/state.json">state.json</a> ${(s.primary.size/1024).toFixed(1)}KB` : ''}
${s.legacy.map(i => `<br><a href="${PREFIX}/admin/recaps/${encodeURIComponent(s.room)}/${encodeURIComponent(i.file)}">${escapeHtml(i.file)}</a>`).join('')}`).join('<hr>')}
</body></html>`;
    res.set('Content-Type', 'text/html; charset=utf-8').send(html);
  });

  router.get('/admin/recaps/:room/:file', requireAdmin, async (req, res) => {
    const room = String(req.params.room).toUpperCase();
    const file = String(req.params.file);
    if (!ROOM_CODE_RE.test(room)) return res.status(400).send('invalid room');
    if (!/^[A-Za-z0-9_-]{3,40}\.json$/.test(file)) return res.status(400).send('invalid file');
    const full = path.resolve(path.join(RECAP_DIR, room, file));
    if (!full.startsWith(path.resolve(RECAP_DIR) + path.sep)) return res.status(400).send('invalid path');
    try { res.set('Content-Type', 'application/json').send(await fs.readFile(full)); }
    catch (err) { res.status(err.code === 'ENOENT' ? 404 : 500).send(err.code === 'ENOENT' ? 'not found' : 'error'); }
  });

  router.get('/admin/analyse', requireAdmin, async (req, res) => {
    const regios = await readRegios();
    const rooms = await readAllRooms();
    const data = aggregate(rooms, regios);
    const mapped = new Set(regios.map(r => r.code));
    const unmappedRooms = rooms.map(r => r.code).filter(c => !mapped.has(c)).sort();
    const payload = { regios, unmappedRooms, ...data };
    const json = JSON.stringify(payload).replace(/</g, '\\u003c');
    let html = await fs.readFile(path.join(__dirname, 'analyse.html'), 'utf8');
    html = html.replace('__ANALYSE_JSON__', () => json);
    res.set('Content-Type', 'text/html; charset=utf-8').send(html);
  });

  router.post('/admin/regios', requireAdmin, express.json({ limit: '64kb' }), async (req, res) => {
    if (!recapStorageOk) return res.status(503).json({ ok: false, error: 'storage unavailable' });
    const v = validateRegios(req.body);
    if (!v.ok) return res.status(400).json({ ok: false, error: v.error });
    try {
      await writeRegios(v.value);
      const rooms = await readAllRooms();
      const data = aggregate(rooms, v.value);
      const mapped = new Set(v.value.map(r => r.code));
      const unmappedRooms = rooms.map(r => r.code).filter(c => !mapped.has(c)).sort();
      res.json({ ok: true, regios: v.value, unmappedRooms, ...data });
    } catch { res.status(500).json({ ok: false, error: 'storage failure' }); }
  });

  router.post('/admin/verslag', requireAdmin, express.json({ limit: '64kb' }), async (req, res) => {
    let data;
    try { data = aggregate(await readAllRooms(), await readRegios()); }
    catch { return res.status(500).json({ ok: false, error: 'aggregation failed' }); }
    if (!ANTHROPIC_API_KEY) return res.json({ ok: true, fallback: true, verslag: buildFallbackVerslag(data) });
    try {
      const { default: Anthropic } = await import('@anthropic-ai/sdk');
      const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
      const msg = await client.messages.create({
        model: 'claude-opus-4-8', max_tokens: 8000,
        thinking: { type: 'adaptive' },
        messages: [{ role: 'user', content: buildVerslagPrompt(data) }],
      });
      const text = msg.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
      res.json({ ok: true, fallback: false, verslag: text || buildFallbackVerslag(data) });
    } catch { res.json({ ok: true, fallback: true, error: 'ai_failed', verslag: buildFallbackVerslag(data) }); }
  });

  parentApp.use('/regiobijeenkomsten', router);

  // WebSocket server for real-time collaboration
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/regiobijeenkomsten/ws') {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    }
  });

  wss.on('connection', (ws, req) => {
    let room = null;
    try { room = new URL(req.url, 'http://localhost').searchParams.get('room')?.trim().toUpperCase(); } catch {}
    if (!ROOM_CODE_RE.test(room)) { ws.close(1008, 'Invalid room'); return; }
    if (!wsRooms.has(room)) wsRooms.set(room, new Set());
    const peers = wsRooms.get(room);
    peers.add(ws);
    ws.on('message', (data, isBinary) => {
      if (isBinary || data.length > 64 * 1024) return;
      for (const peer of peers) {
        if (peer !== ws && peer.readyState === peer.OPEN) try { peer.send(data, { binary: false }); } catch {}
      }
    });
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('close', () => { peers.delete(ws); if (peers.size === 0) wsRooms.delete(room); });
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch {}
    }
  }, 30000);
  wss.on('close', () => clearInterval(heartbeat));

  probeRecapStorage();
}
