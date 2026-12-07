import { q, upsertUser } from './db.js';

const TOKEN = process.env.BOT_TOKEN;

// Satu sumber URL untuk menu bot: wajib https, tanpa "/" di akhir
function normalizeUrl(u) {
  u = (u || '').trim();
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  return u.replace(/\/+$/, '');
}
export const APP_URL = normalizeUrl(process.env.PUBLIC_URL || process.env.RAILWAY_PUBLIC_DOMAIN);
// Tombol "Buka Anonymous Call" dan "Terima Panggilan" memakai link Mini App, bukan web_app
export const MINIAPP_LINK = (process.env.MINIAPP_LINK || 'https://t.me/cobateleponbot?startapp').trim();
export const ADMINS = (process.env.ADMIN_IDS || '').split(',').map(s => Number(s.trim())).filter(Boolean);
const COOLDOWN = Number(process.env.NOTIFY_COOLDOWN_SEC || 180);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Admin yang sedang diminta mengisi sesuatu: id -> { act: 'ban' | 'unban' | 'bc' | 'bcgo', text? }
const pending = new Map();

let botUsername = '';
export const getBotUsername = () => botUsername;

export async function api(method, body = {}) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    return await r.json();
  } catch (e) { return { ok: false, description: String(e) }; }
}
const say = (chat_id, text, extra = {}) => api('sendMessage', { chat_id, text, ...extra });
const edit = (cq, text, reply_markup) => api('editMessageText', {
  chat_id: cq.message.chat.id, message_id: cq.message.message_id, text, reply_markup });
const answer = (cq, text) => api('answerCallbackQuery', { callback_query_id: cq.id, text });

export async function initBot() {
  const r = await api('getMe');
  if (r.ok) botUsername = r.result.username;
  else console.error('getMe gagal:', r.description);
  if (!APP_URL) console.error('PUBLIC_URL / RAILWAY_PUBLIC_DOMAIN kosong: tombol menu Mini App tidak akan berfungsi');
  else console.log('APP_URL:', APP_URL);
  console.log('MINIAPP_LINK:', MINIAPP_LINK);
}

// Cek apakah pengguna sudah menekan Start di bot. true / false, atau null jika gagal dicek.
export async function checkStarted(id) {
  const r = await api('sendChatAction', { chat_id: id, action: 'typing' });
  const ok = r.ok ? true : r.error_code === 403 ? false : null;
  if (ok !== null) await q('UPDATE users SET started=$2 WHERE id=$1', [id, ok]);
  return ok;
}

// ---------- Tampilan menu (semua berupa tombol, tanpa perintah garis miring) ----------
const WELCOME = 'Anonymous Call\n\nTerhubung dengan orang asing lewat panggilan suara. Identitas Anda tidak pernah ditampilkan kepada lawan bicara.\n\nGunakan tombol di bawah untuk membuka aplikasi atau mengatur notifikasi.';

const keyboard = (notify, admin) => ({
  inline_keyboard: [
    [{ text: 'Buka Anonymous Call', url: MINIAPP_LINK }],
    [{ text: notify ? 'Notifikasi pencarian: Aktif' : 'Notifikasi pencarian: Nonaktif', callback_data: 'notif:toggle' }],
    ...(admin ? [[{ text: 'Panel Admin', callback_data: 'adm:home' }]] : [])
  ]
});

const adminKb = {
  inline_keyboard: [
    [{ text: 'Segarkan', callback_data: 'adm:home' }],
    [{ text: 'Banned pengguna', callback_data: 'adm:ban' }, { text: 'Pulihkan pengguna', callback_data: 'adm:unban' }],
    [{ text: 'Kirim broadcast', callback_data: 'adm:bc' }],
    [{ text: 'Kembali ke menu', callback_data: 'adm:menu' }]
  ]
};
const cancelKb = { inline_keyboard: [[{ text: 'Batal', callback_data: 'adm:home' }]] };
const backKb = { inline_keyboard: [[{ text: 'Panel Admin', callback_data: 'adm:home' }]] };

async function adminText(ctx) {
  const c = ctx.stats();
  const { rows: [t] } = await q(`SELECT
    (SELECT COUNT(*) FROM users)::int users,
    (SELECT COUNT(*) FROM users WHERE banned)::int banned,
    (SELECT COUNT(*) FROM reports WHERE created_at > now() - interval '24 hours')::int reports24`);
  return `Panel Admin\n\nOnline: ${c.online}\nMencari: ${c.searching}\nTotal pengguna: ${t.users}\nDibanned: ${t.banned}\nLaporan 24 jam: ${t.reports24}`;
}

async function banUser(ctx, target, reason) {
  await q('UPDATE users SET banned=true, ban_reason=$2 WHERE id=$1', [target, reason]);
  ctx.kick(target, reason);
}

async function broadcast(adminId, text) {
  const { rows } = await q('SELECT id FROM users WHERE NOT banned AND started');
  let ok = 0;
  for (const r of rows) { if ((await say(r.id, text)).ok) ok++; await sleep(50); }
  return say(adminId, `Broadcast terkirim ke ${ok} dari ${rows.length} pengguna.`, { reply_markup: backKb });
}

// Kirim notifikasi ke pengguna yang sudah Start dan TIDAK sedang di dalam panggilan / mencari (exclude)
export async function notifySearching(exclude, online) {
  const { rows } = await q(
    `SELECT id FROM users
     WHERE notify AND started AND NOT banned AND id <> ALL($1::bigint[])
       AND (last_notified IS NULL OR last_notified < now() - make_interval(secs => $2))
     LIMIT 2000`, [exclude, COOLDOWN]);
  for (const { id } of rows) {
    const r = await say(id,
      `Ada pengguna yang sedang mencari lawan bicara.\nPengguna online saat ini: ${online}.`,
      { reply_markup: { inline_keyboard: [[{ text: 'Terima Panggilan', url: MINIAPP_LINK }]] } });
    if (r.ok) await q('UPDATE users SET last_notified=now() WHERE id=$1', [id]);
    else {
      console.error('notif gagal', id, r.error_code, r.description);
      // 403 = bot diblokir / belum di-start: tandai agar website menampilkan peringatan lagi
      if (r.error_code === 403) await q('UPDATE users SET started=false WHERE id=$1', [id]);
    }
    await sleep(50);
  }
}

async function onCallback(cq, ctx) {
  const id = cq.from.id;
  const data = cq.data || '';
  const isAdmin = ADMINS.includes(id);

  if (data === 'notif:toggle') {
    const { rows } = await q('UPDATE users SET notify = NOT notify WHERE id=$1 RETURNING notify', [id]);
    const n = rows[0]?.notify ?? true;
    await answer(cq, n ? 'Notifikasi diaktifkan' : 'Notifikasi dinonaktifkan');
    if (cq.message) await api('editMessageReplyMarkup', {
      chat_id: cq.message.chat.id, message_id: cq.message.message_id, reply_markup: keyboard(n, isAdmin) });
    return;
  }

  if (!data.startsWith('adm:')) return answer(cq);
  if (!isAdmin) return answer(cq, 'Hanya untuk admin');
  if (!cq.message) return answer(cq);

  // Ban langsung dari tombol di pesan laporan
  if (data.startsWith('adm:banid:')) {
    const target = Number(data.slice(10));
    if (!target) return answer(cq, 'ID tidak valid');
    await banUser(ctx, target, 'Pelanggaran aturan');
    await answer(cq, `Pengguna ${target} dibanned`);
    return api('editMessageReplyMarkup', { chat_id: cq.message.chat.id, message_id: cq.message.message_id,
      reply_markup: { inline_keyboard: [[{ text: `Pengguna ${target} sudah dibanned`, callback_data: 'adm:noop' }]] } });
  }

  switch (data) {
    case 'adm:noop': return answer(cq);
    case 'adm:home':
      pending.delete(id); await answer(cq);
      return edit(cq, await adminText(ctx), adminKb);
    case 'adm:menu': {
      pending.delete(id); await answer(cq);
      const { rows: [u] } = await q('SELECT notify FROM users WHERE id=$1', [id]);
      return edit(cq, WELCOME, keyboard(u?.notify ?? true, true));
    }
    case 'adm:ban':
      pending.set(id, { act: 'ban' }); await answer(cq);
      return edit(cq, 'Kirim ID pengguna yang akan dibanned. Alasan boleh ditulis setelah ID.\n\nContoh: 123456789 spam', cancelKb);
    case 'adm:unban':
      pending.set(id, { act: 'unban' }); await answer(cq);
      return edit(cq, 'Kirim ID pengguna yang akan dipulihkan.', cancelKb);
    case 'adm:bc':
      pending.set(id, { act: 'bc' }); await answer(cq);
      return edit(cq, 'Kirim pesan yang akan disiarkan ke semua pengguna.', cancelKb);
    case 'adm:bcgo': {
      const p = pending.get(id);
      if (p?.act !== 'bcgo') return answer(cq, 'Tidak ada pesan yang menunggu');
      pending.delete(id); await answer(cq, 'Mengirim broadcast');
      await edit(cq, 'Broadcast sedang dikirim...', backKb);
      return broadcast(id, p.text);
    }
  }
}

// Balasan admin untuk permintaan input dari panel
async function onAdminInput(m, p, ctx) {
  const id = m.from.id;
  if (p.act === 'bc') {
    pending.set(id, { act: 'bcgo', text: m.text });
    return say(id, `Pratinjau pesan:\n\n${m.text}\n\nKirim ke semua pengguna?`, {
      reply_markup: { inline_keyboard: [[{ text: 'Kirim sekarang', callback_data: 'adm:bcgo' }, { text: 'Batal', callback_data: 'adm:home' }]] } });
  }
  const [rawId, ...rest] = m.text.trim().split(/\s+/);
  const target = Number(rawId);
  if (!target) return say(id, 'ID tidak valid. Kirim angka ID pengguna, atau tekan Batal.', { reply_markup: cancelKb });
  pending.delete(id);
  if (p.act === 'ban') {
    await banUser(ctx, target, rest.join(' ') || 'Pelanggaran aturan');
    return say(id, `Pengguna ${target} dibanned.`, { reply_markup: backKb });
  }
  await q('UPDATE users SET banned=false, ban_reason=NULL WHERE id=$1', [target]);
  return say(id, `Pengguna ${target} dipulihkan.`, { reply_markup: backKb });
}

async function handle(u, ctx) {
  if (u.callback_query) return onCallback(u.callback_query, ctx);
  const m = u.message;
  if (!m?.text || m.chat.type !== 'private') return;
  const id = m.from.id;
  const isAdmin = ADMINS.includes(id);

  // Pesan apa pun dari chat pribadi (termasuk tombol Start) berarti pengguna sudah memulai bot
  const row = await upsertUser(m.from, true);
  if (row.banned && !isAdmin) return say(id, 'Akun Anda dibatasi dan tidak dapat menggunakan layanan ini.');

  const p = isAdmin && pending.get(id);
  if (p && p.act !== 'bcgo') return onAdminInput(m, p, ctx);

  // Pesan lain apa pun menampilkan menu berupa tombol
  return say(id, WELCOME, { reply_markup: keyboard(row.notify, isAdmin) });
}

export async function startBot(ctx) {
  await api('deleteWebhook');
  if (APP_URL) await api('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Anonymous Call', web_app: { url: APP_URL } } });
  // Hapus daftar perintah garis miring: semua fungsi sekarang lewat tombol
  await api('deleteMyCommands');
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
