import pg from 'pg';

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
  max: 10
});
export const q = (text, params) => pool.query(text, params);

export async function initDb() {
  await q(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGINT PRIMARY KEY, first_name TEXT, username TEXT,
      notify BOOLEAN NOT NULL DEFAULT TRUE,
      started BOOLEAN NOT NULL DEFAULT FALSE,
      banned BOOLEAN NOT NULL DEFAULT FALSE, ban_reason TEXT,
      last_notified TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_seen TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS started BOOLEAN NOT NULL DEFAULT FALSE;

    CREATE TABLE IF NOT EXISTS reports (
      id SERIAL PRIMARY KEY, reporter BIGINT NOT NULL, reported BIGINT NOT NULL,
      reason TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE reports DROP COLUMN IF EXISTS call_id;
    CREATE INDEX IF NOT EXISTS reports_reported ON reports(reported, created_at);

    -- Riwayat panggilan & fitur blokir sudah dihapus: bersihkan tabel lama agar database tidak membengkak
    DROP TABLE IF EXISTS calls;
    DROP TABLE IF EXISTS blocks;
  `);
}

// started=true hanya diberikan saat pengguna benar-benar mengirim pesan ke bot (mis. /start)
export async function upsertUser(u, started = false) {
  const { rows } = await q(
    `INSERT INTO users(id, first_name, username, started) VALUES($1,$2,$3,$4)
     ON CONFLICT(id) DO UPDATE SET first_name=EXCLUDED.first_name, username=EXCLUDED.username,
       started = users.started OR EXCLUDED.started, last_seen=now()
     RETURNING notify, started, banned, ban_reason`,
    [u.id, u.first_name || '', u.username || null, started]
  );
  return rows[0];
}
