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
      banned BOOLEAN NOT NULL DEFAULT FALSE, ban_reason TEXT,
      last_notified TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_seen TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS calls (
      id SERIAL PRIMARY KEY, a BIGINT NOT NULL, b BIGINT NOT NULL,
      started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      ended_at TIMESTAMPTZ, duration INT
    );
    CREATE TABLE IF NOT EXISTS blocks (
      user_id BIGINT NOT NULL, blocked_id BIGINT NOT NULL,
      PRIMARY KEY (user_id, blocked_id)
    );
    CREATE TABLE IF NOT EXISTS reports (
      id SERIAL PRIMARY KEY, reporter BIGINT NOT NULL, reported BIGINT NOT NULL,
      call_id INT, reason TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS calls_a ON calls(a);
    CREATE INDEX IF NOT EXISTS calls_b ON calls(b);
    CREATE INDEX IF NOT EXISTS reports_reported ON reports(reported, created_at);
  `);
}

export async function upsertUser(u) {
  const { rows } = await q(
    `INSERT INTO users(id, first_name, username) VALUES($1,$2,$3)
     ON CONFLICT(id) DO UPDATE SET first_name=EXCLUDED.first_name, username=EXCLUDED.username, last_seen=now()
     RETURNING notify, banned, ban_reason`,
    [u.id, u.first_name || '', u.username || null]
  );
  return rows[0];
}

export async function userStats(id) {
  const { rows } = await q(
    `SELECT COUNT(*)::int AS calls, COALESCE(SUM(duration),0)::int AS seconds
     FROM calls WHERE (a=$1 OR b=$1) AND duration IS NOT NULL AND duration > 0`, [id]);
  return rows[0];
}
