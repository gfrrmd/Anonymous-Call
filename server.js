import express from 'express';
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';
import { q, initDb, upsertUser } from './db.js';
import { api, initBot, startBot, notifySearching, checkStarted, getBotUsername, ADMINS } from './bot.js';

const BOT_TOKEN = process.env.BOT_TOKEN;
if (!BOT_TOKEN || !process.env.DATABASE_URL) {
  console.error('BOT_TOKEN dan DATABASE_URL wajib diisi');
  process.exit(1);
}
const PORT = process.env.PORT || 3000;
const NOTIFY_DELAY = Number(process.env.NOTIFY_DELAY_SEC || 4) * 1000;
const AUTO_BAN = Number(process.env.AUTO_BAN_REPORTS || 5);
const REASONS = ['harassment', 'sexual', 'spam', 'other'];
const ICE = [{ urls: 'stun:stun.l.google.com:19302' }];
if (process.env.TURN_URL) ICE.push({
  urls: process.env.TURN_URL.split(',').map(s => s.trim()),
  username: process.env.TURN_USERNAME, credential: process.env.TURN_PASSWORD
});

const dir = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.set('trust proxy', 1);
app.get('/healthz', (_, res) => res.send('ok'));
app.use(express.static(path.join(dir, 'public'), { maxAge: '5m' }));
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });

const clients = new Map(); // id -> client
const queue = [];
const send = (c, o) => { if (c.ws.readyState === 1) c.ws.send(JSON.stringify(o)); };
const counts = () => ({ online: clients.size, searching: queue.length });

function verify(raw) {
  const p = new URLSearchParams(raw || '');
  const hash = p.get('hash');
  if (!hash) return null;
  p.delete('hash');
  const str = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const calc = crypto.createHmac('sha256', secret).update(str).digest('hex');
  if (calc.length !== hash.length || !crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(hash))) return null;
  if (Date.now() / 1000 - Number(p.get('auth_date')) > 86400) return null;
  try { return JSON.parse(p.get('user')); } catch { return null; }
}

function dequeue(c) {
  const i = queue.indexOf(c);
  if (i >= 0) queue.splice(i, 1);
  clearTimeout(c.timer);
}

function endCall(c) {
  dequeue(c);
  const p = c.partner;
  if (p) { p.partner = null; p.state = 'idle'; send(p, { type: 'partner_left' }); }
  c.partner = null; c.state = 'idle';
}

// Panggilan tidak disimpan ke database; cukup di memori selama sesi berlangsung
function pair(a, b) {
  a.state = b.state = 'in_call';
  a.partner = b; b.partner = a;
  a.last = { partnerId: b.id, reported: false };
  b.last = { partnerId: a.id, reported: false };
  clearTimeout(a.timer); clearTimeout(b.timer);
  send(a, { type: 'matched', role: 'caller' });
  send(b, { type: 'matched', role: 'callee' });
}

function search(c) {
  if (c.state !== 'idle' || Date.now() - c.lastSearch < 800) return;
  c.lastSearch = Date.now();
  const i = queue.findIndex(o => o !== c);
  if (i >= 0) { const [o] = queue.splice(i, 1); return pair(o, c); }
  c.state = 'searching';
  queue.push(c);
  send(c, { type: 'searching' });
  // Notifikasi bot hanya dikirim jika masih mencari setelah jeda singkat
  c.timer = setTimeout(() => {
    if (c.state !== 'searching') return;
    const exclude = [c.id];
    for (const o of clients.values()) if (o.state !== 'idle') exclude.push(o.id); // sedang mencari / dalam panggilan
    notifySearching(exclude, clients.size).catch(console.error);
  }, NOTIFY_DELAY);
}

function kick(id, reason) {
  const t = clients.get(Number(id));
  if (!t) return;
  endCall(t);
  send(t, { type: 'banned', reason });
  t.ws.close();
}
async function banUser(id, reason) {
  await q('UPDATE users SET banned=true, ban_reason=$2 WHERE id=$1', [id, reason]);
  kick(id, reason);
}

async function onMessage(c, m) {
  switch (m.type) {
    case 'search': return search(c);
    case 'cancel': return endCall(c);
    case 'end': return endCall(c);
    case 'signal':
      if (c.partner && m.data && JSON.stringify(m.data).length < 12000) send(c.partner, { type: 'signal', data: m.data });
      return;
    case 'settings':
      await q('UPDATE users SET notify=$2 WHERE id=$1', [c.id, !!m.notify]);
      return send(c, { type: 'toast', text: m.notify ? 'Notifikasi diaktifkan' : 'Notifikasi dinonaktifkan' });
    case 'check_started': {
      if (Date.now() - c.lastCheck < 3000) return;
      c.lastCheck = Date.now();
      const ok = await checkStarted(c.id);
      if (ok === null) return send(c, { type: 'toast', text: 'Gagal memeriksa, coba lagi' });
      return send(c, { type: 'started', started: ok });
    }
    case 'report': {
      if (!c.last || c.last.reported || !REASONS.includes(m.reason)) return;
      c.last.reported = true;
      const pid = c.last.partnerId;
      await q('INSERT INTO reports(reporter,reported,reason) VALUES($1,$2,$3)', [c.id, pid, m.reason]);
      const { rows } = await q(
        `SELECT COUNT(DISTINCT reporter)::int n FROM reports
         WHERE reported=$1 AND created_at > now() - interval '24 hours'`, [pid]);
      if (rows[0].n >= AUTO_BAN) await banUser(pid, 'Banyak laporan dari pengguna lain');
      for (const a of ADMINS) api('sendMessage', { chat_id: a,
        text: `Laporan baru\nDilaporkan: ${pid}\nPelapor: ${c.id}\nAlasan: ${m.reason}\nPelapor berbeda (24 jam): ${rows[0].n}`,
        reply_markup: { inline_keyboard: [[{ text: 'Banned pengguna ini', callback_data: `adm:banid:${pid}` }]] } });
      return send(c, { type: 'toast', text: 'Laporan terkirim' });
    }
  }
}

wss.on('connection', ws => {
  let c = null, authing = false;
  ws.isAlive = true; ws.count = 0;
  ws.on('pong', () => { ws.isAlive = true; });
  const authTimer = setTimeout(() => { if (!c) ws.close(); }, 10000);

  ws.on('message', async raw => {
    if (++ws.count > 400) return ws.terminate();
    let m; try { m = JSON.parse(raw); } catch { return; }
    try {
      if (!c) {
        if (m.type !== 'auth' || authing) return;
        authing = true;
        const user = verify(m.initData);
        if (!user) { ws.send(JSON.stringify({ type: 'error', text: 'Autentikasi Telegram tidak valid. Buka ulang dari bot.' })); return ws.close(); }
        const row = await upsertUser(user);
        if (row.banned) { ws.send(JSON.stringify({ type: 'banned', reason: row.ban_reason })); return ws.close(); }
        // Pengguna lama / yang baru saja menekan Start: verifikasi langsung ke Telegram
        if (!row.started) row.started = (await checkStarted(user.id)) === true;
        const old = clients.get(user.id);
        if (old) { endCall(old); send(old, { type: 'replaced' }); old.ws.close(); }
        c = { ws, id: user.id, state: 'idle', partner: null, last: null, timer: null, lastSearch: 0, lastCheck: 0 };
        clients.set(c.id, c);
        clearTimeout(authTimer);
        return send(c, { type: 'ready', ice: ICE, bot: getBotUsername(), me: { notify: row.notify, started: row.started } });
      }
      await onMessage(c, m);
    } catch (e) { console.error('ws error', e); }
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    if (c && clients.get(c.id) === c) { endCall(c); clients.delete(c.id); }
  });
});

setInterval(() => {
  const s = JSON.stringify({ type: 'stats', ...counts() });
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false; ws.count = 0; ws.ping();
    if (ws.readyState === 1) ws.send(s);
  }
}, 15000);
setInterval(() => {
  const s = JSON.stringify({ type: 'stats', ...counts() });
  for (const c of clients.values()) if (c.ws.readyState === 1) c.ws.send(s);
}, 5000);

process.on('unhandledRejection', e => console.error('unhandled', e));

await initDb();
await initBot();
server.listen(PORT, () => console.log(`Server berjalan di port ${PORT}`));
startBot({ stats: counts, kick }).catch(e => console.error('bot berhenti', e));
