import { q, upsertUser, userStats } from './db.js';

const TOKEN = process.env.BOT_TOKEN;
export const APP_URL = process.env.PUBLIC_URL ||
  (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '');
export const ADMINS = (process.env.ADMIN_IDS || '').split(',').map(s => Number(s.trim())).filter(Boolean);
const COOLDOWN = Number(process.env.NOTIFY_COOLDOWN_SEC || 180);
const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function api(method, body = {}) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    return await r.json();
  } catch (e) { return { ok: false, description: String(e) }; }
}
const say = (chat_id, text, extra = {}) => api('sendMessage', { chat_id, text, ...extra });

const keyboard = notify => ({
  inline_keyboard: [
    [{ text: 'Buka Anonymous Call', web_app: { url: APP_URL } }],
    [{ text: notify ? 'Notifikasi pencarian: Aktif' : 'Notifikasi pencarian: Nonaktif', callback_data: 'notif:toggle' }]
  ]
});

// Kirim notifikasi ke pengguna yang TIDAK sedang di dalam panggilan / mencari (exclude)
export async function notifySearching(exclude, online) {
  const { rows } = await q(
    `SELECT id FROM users
     WHERE notify AND NOT banned AND id <> ALL($1::bigint[])
       AND (last_notified IS NULL OR last_notified < now() - make_interval(secs => $2))
     LIMIT 2000`, [exclude, COOLDOWN]);
  for (const { id } of rows) {
    const r = await say(id,
      `Ada pengguna yang sedang mencari lawan bicara.\nPengguna online saat ini: ${online}.`,
      { reply_markup: { inline_keyboard: [[{ text: 'Terima Panggilan', web_app: { url: APP_URL } }]] } });
    if (r.ok) await q('UPDATE users SET last_notified=now() WHERE id=$1', [id]);
    else if (r.error_code === 403) await q('UPDATE users SET notify=false WHERE id=$1', [id]);
    await sleep(50);
  }
}

async function handle(u, ctx) {
  if (u.callback_query) {
    const cq = u.callback_query;
    if (cq.data === 'notif:toggle') {
      const { rows } = await q('UPDATE users SET notify = NOT notify WHERE id=$1 RETURNING notify', [cq.from.id]);
      const n = rows[0]?.notify ?? true;
      await api('answerCallbackQuery', { callback_query_id: cq.id, text: n ? 'Notifikasi diaktifkan' : 'Notifikasi dinonaktifkan' });
      if (cq.message) await api('editMessageReplyMarkup', {
        chat_id: cq.message.chat.id, message_id: cq.message.message_id, reply_markup: keyboard(n) });
    }
    return;
  }
  const m = u.message;
  if (!m?.text || m.chat.type !== 'private') return;
  const [raw, ...rest] = m.text.trim().split(/\s+/);
  const cmd = raw.split('@')[0].toLowerCase();
  const arg = rest.join(' ');
  const id = m.from.id;
  const isAdmin = ADMINS.includes(id);

  if (cmd === '/start' || cmd === '/help') {
    const row = await upsertUser(m.from);
    if (row.banned) return say(id, 'Akun Anda dibatasi dan tidak dapat menggunakan layanan ini.');
    return say(id,
      'Anonymous Call\n\nTerhubung dengan orang asing lewat panggilan suara. Identitas Anda tidak pernah ditampilkan kepada lawan bicara.\n\n' +
      'Perintah:\n/start - Buka aplikasi\n/stats - Statistik panggilan Anda\n/notif on|off - Atur notifikasi pencarian\n/help - Bantuan',
      { reply_markup: keyboard(row.notify) });
  }
  if (cmd === '/notif') {
    const on = arg.toLowerCase() === 'on';
    if (!['on', 'off'].includes(arg.toLowerCase())) return say(id, 'Gunakan: /notif on atau /notif off');
    await upsertUser(m.from);
    await q('UPDATE users SET notify=$2 WHERE id=$1', [id, on]);
    return say(id, on ? 'Notifikasi pencarian diaktifkan.' : 'Notifikasi pencarian dinonaktifkan.');
  }
  if (cmd === '/stats') {
    const s = await userStats(id);
    return say(id, `Statistik Anda\nTotal panggilan: ${s.calls}\nTotal durasi: ${Math.floor(s.seconds / 60)} menit`);
  }
  if (!isAdmin) return;

  if (cmd === '/admin') {
    const c = ctx.stats();
    const { rows: [t] } = await q(`SELECT
      (SELECT COUNT(*) FROM users)::int users,
      (SELECT COUNT(*) FROM users WHERE banned)::int banned,
      (SELECT COUNT(*) FROM calls WHERE started_at > now() - interval '24 hours')::int calls24,
      (SELECT COUNT(*) FROM reports WHERE created_at > now() - interval '24 hours')::int reports24`);
    return say(id, `Panel Admin\nOnline: ${c.online}\nMencari: ${c.searching}\nTotal pengguna: ${t.users}\nDibanned: ${t.banned}\nPanggilan 24 jam: ${t.calls24}\nLaporan 24 jam: ${t.reports24}\n\n/ban <id> [alasan]\n/unban <id>\n/broadcast <pesan>`);
  }
  if (cmd === '/ban' || cmd === '/unban') {
    const target = Number(rest[0]);
    if (!target) return say(id, `Gunakan: ${cmd} <id>`);
    if (cmd === '/ban') {
      const reason = rest.slice(1).join(' ') || 'Pelanggaran aturan';
      await q('UPDATE users SET banned=true, ban_reason=$2 WHERE id=$1', [target, reason]);
      ctx.kick(target, reason);
      return say(id, `Pengguna ${target} dibanned.`);
    }
    await q('UPDATE users SET banned=false, ban_reason=NULL WHERE id=$1', [target]);
    return say(id, `Pengguna ${target} dipulihkan.`);
  }
  if (cmd === '/broadcast') {
    if (!arg) return say(id, 'Gunakan: /broadcast <pesan>');
    const { rows } = await q('SELECT id FROM users WHERE NOT banned');
    let ok = 0;
    for (const r of rows) { if ((await say(r.id, arg)).ok) ok++; await sleep(50); }
    return say(id, `Broadcast terkirim ke ${ok} dari ${rows.length} pengguna.`);
  }
}

export async function startBot(ctx) {
  await api('deleteWebhook');
  if (APP_URL) await api('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Anonymous Call', web_app: { url: APP_URL } } });
  await api('setMyCommands', { commands: [
    { command: 'start', description: 'Buka aplikasi' },
    { command: 'stats', description: 'Statistik panggilan Anda' },
    { command: 'notif', description: 'Atur notifikasi pencarian' },
    { command: 'help', description: 'Bantuan' }
  ]});
  let offset = 0;
  console.log('Bot berjalan (long polling)');
  for (;;) {
    const r = await api('getUpdates', { offset, timeout: 30, allowed_updates: ['message', 'callback_query'] });
    if (!r.ok) { await sleep(3000); continue; }
    for (const u of r.result) {
      offset = u.update_id + 1;
      handle(u, ctx).catch(e => console.error('bot error', e));
    }
  }
}
