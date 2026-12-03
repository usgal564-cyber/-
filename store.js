'use strict';
/*
 * Өгөгдөл хадгалах давхарга.
 *  - DATABASE_URL байвал  → PostgreSQL (Neon гэх мэт)  ← Render дээр ЗААВАЛ үүнийг ашиглана
 *  - DATABASE_URL байхгүй → data/teewer.json файл     ← зөвхөн компьютер дээрээ турших үед
 */
const fs = require('fs');
const path = require('path');

// Долоо хоногийн хуваарь — индекс нь JS getDay(): 0=Ням, 1=Даваа ... 6=Бямба
//   'go'      = дайвар ачаа хөдөө рүү явна (багтаамжтай)
//   'receive' = амралтын өдөр, гэхдээ бараа хүлээн авна
//   'off'     = бүтэн амарна
const MODES = ['go', 'receive', 'off'];
const DEFAULT_SCHEDULE = ['off', 'go', 'go', 'receive', 'go', 'go', 'off'];
const DEFAULT_SETTINGS = { phone: '90108338', address: 'Гэгээ-39', capacity: 20, schedule: DEFAULT_SCHEDULE };

function parseSchedule(v) {
  try {
    const a = typeof v === 'string' ? JSON.parse(v) : v;
    if (Array.isArray(a) && a.length === 7 && a.every((m) => MODES.includes(m))) return a;
  } catch (_) { /* default */ }
  return [...DEFAULT_SCHEDULE];
}

class FullError extends Error {
  constructor(left, closed) {
    super(closed ? 'CLOSED' : 'FULL');
    this.left = left;
    this.closed = closed;
  }
}

function sumEntries(entries) {
  return entries.reduce((a, e) => a + e.n, 0);
}

/* ======================= PostgreSQL ======================= */
function createPgStore(url) {
  const { Pool, types } = require('pg');
  types.setTypeParser(1082, (v) => v); // DATE багануудыг 'YYYY-MM-DD' string хэлбэрээр авна
  const pool = new Pool({ connectionString: url, max: 5, idleTimeoutMillis: 30000 });
  pool.on('error', (e) => console.error('[pg] pool error:', e.message));

  function build(dayRows, entryRows) {
    const out = {};
    for (const d of dayRows) out[d.date] = { closed: d.closed, cap: d.cap, entries: [] };
    for (const e of entryRows) {
      if (!out[e.date]) out[e.date] = { closed: false, cap: null, entries: [] };
      out[e.date].entries.push({ id: String(e.id), n: e.n, at: e.created_at.toISOString() });
    }
    return out;
  }

  return {
    kind: 'postgres',

    async init() {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS settings (
          id        int  PRIMARY KEY DEFAULT 1 CHECK (id = 1),
          phone     text NOT NULL,
          address   text NOT NULL,
          capacity  int  NOT NULL
        );
        CREATE TABLE IF NOT EXISTS days (
          date    date    PRIMARY KEY,
          closed  boolean NOT NULL DEFAULT false,
          cap     int
        );
        CREATE TABLE IF NOT EXISTS entries (
          id          bigserial   PRIMARY KEY,
          date        date        NOT NULL REFERENCES days(date) ON DELETE CASCADE,
          n           int         NOT NULL CHECK (n BETWEEN 1 AND 10),
          created_at  timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS entries_date_idx ON entries(date);
      `);
      // Өмнө нь үүссэн өгөгдлийн санд хуваарийн багана нэмнэ (байвал алгасна)
      await pool.query(
        `ALTER TABLE settings ADD COLUMN IF NOT EXISTS schedule text NOT NULL DEFAULT '${JSON.stringify(DEFAULT_SCHEDULE)}'`
      );
      await pool.query(
        `INSERT INTO settings (id, phone, address, capacity) VALUES (1, $1, $2, $3)
         ON CONFLICT (id) DO NOTHING`,
        [DEFAULT_SETTINGS.phone, DEFAULT_SETTINGS.address, DEFAULT_SETTINGS.capacity]
      );
    },

    async getSettings() {
      const r = await pool.query('SELECT phone, address, capacity, schedule FROM settings WHERE id = 1');
      const row = r.rows[0];
      if (!row) return { ...DEFAULT_SETTINGS, schedule: [...DEFAULT_SCHEDULE] };
      return { phone: row.phone, address: row.address, capacity: row.capacity, schedule: parseSchedule(row.schedule) };
    },

    async saveSettings(s) {
      await pool.query('UPDATE settings SET phone = $1, address = $2, capacity = $3, schedule = $4 WHERE id = 1', [
        s.phone, s.address, s.capacity, JSON.stringify(parseSchedule(s.schedule)),
      ]);
    },

    async getDays(dates) {
      const [d, e] = await Promise.all([
        pool.query('SELECT date, closed, cap FROM days WHERE date = ANY($1::date[])', [dates]),
        pool.query('SELECT id, date, n, created_at FROM entries WHERE date = ANY($1::date[]) ORDER BY id', [dates]),
      ]);
      return build(d.rows, e.rows);
    },

    // Багтаамжийг давуулахгүйгээр нэмнэ. Нэг өдрийн мөрийг lock хийдэг тул
    // хоёр админ зэрэг дарсан ч 20-оос хэтрэхгүй.
    async addEntry(date, n, capacity) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const d = await c.query(
          `INSERT INTO days (date, cap) VALUES ($1, $2)
           ON CONFLICT (date) DO UPDATE SET cap = EXCLUDED.cap
           RETURNING closed`,
          [date, capacity]
        );
        const u = await c.query('SELECT COALESCE(SUM(n), 0)::int AS used FROM entries WHERE date = $1', [date]);
        const closed = d.rows[0].closed;
        const left = capacity - u.rows[0].used;
        if (closed || n > left) {
          await c.query('ROLLBACK');
          throw new FullError(Math.max(left, 0), closed);
        }
        const r = await c.query('INSERT INTO entries (date, n) VALUES ($1, $2) RETURNING id', [date, n]);
        await c.query('COMMIT');
        return { id: String(r.rows[0].id), left: left - n };
      } catch (err) {
        if (!(err instanceof FullError)) await c.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        c.release();
      }
    },

    async removeEntry(id) {
      const r = await pool.query('DELETE FROM entries WHERE id = $1 RETURNING date, n', [id]);
      return r.rows[0] || null;
    },

    // −1: тухайн өдрийн хамгийн сүүлд нэмсэн бүртгэлийг хасна
    async removeLatest(date) {
      const r = await pool.query(
        `DELETE FROM entries WHERE id = (SELECT id FROM entries WHERE date = $1 ORDER BY id DESC LIMIT 1)
         RETURNING date, n`,
        [date]
      );
      return r.rows[0] || null;
    },

    async setClosed(date, closed, capacity) {
      await pool.query(
        `INSERT INTO days (date, closed, cap) VALUES ($1, $2, $3)
         ON CONFLICT (date) DO UPDATE SET closed = EXCLUDED.closed, cap = EXCLUDED.cap`,
        [date, closed, capacity]
      );
    },

    async resetDay(date) {
      await pool.query('DELETE FROM entries WHERE date = $1', [date]);
    },

    async months(today) {
      const r = await pool.query(
        `SELECT DISTINCT to_char(date, 'YYYY-MM') AS m FROM days WHERE date <= $1 ORDER BY m DESC`,
        [today]
      );
      return r.rows.map((x) => x.m);
    },

    async history(month, today) {
      const start = month + '-01';
      const d = await pool.query(
        `SELECT date, closed, cap FROM days
         WHERE date >= $1::date AND date < ($1::date + interval '1 month')::date AND date <= $2
         ORDER BY date DESC`,
        [start, today]
      );
      const dates = d.rows.map((x) => x.date);
      const e = dates.length
        ? await pool.query('SELECT id, date, n, created_at FROM entries WHERE date = ANY($1::date[]) ORDER BY id', [dates])
        : { rows: [] };
      return build(d.rows, e.rows);
    },

    async ping() {
      await pool.query('SELECT 1');
    },
  };
}

/* ======================= JSON файл (зөвхөн локал тест) ======================= */
function createFileStore(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let db = { settings: { ...DEFAULT_SETTINGS }, days: {}, seq: 0 };
  try {
    db = Object.assign(db, JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (_) { /* шинэ файл */ }

  function persist() {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
    fs.renameSync(tmp, file);
  }
  function day(date) {
    return db.days[date] || (db.days[date] = { closed: false, cap: null, entries: [] });
  }
  function pick(dates) {
    const out = {};
    for (const d of dates) if (db.days[d]) out[d] = JSON.parse(JSON.stringify(db.days[d]));
    return out;
  }

  return {
    kind: 'file',
    async init() { persist(); },
    async getSettings() { return { ...DEFAULT_SETTINGS, ...db.settings, schedule: parseSchedule(db.settings.schedule) }; },
    async saveSettings(s) { db.settings = { ...s, schedule: parseSchedule(s.schedule) }; persist(); },
    async removeLatest(date) {
      const d = db.days[date];
      if (!d || !d.entries.length) return null;
      const e = d.entries.pop();
      persist();
      return { date, n: e.n };
    },
    async getDays(dates) { return pick(dates); },
    async addEntry(date, n, capacity) {
      const d = day(date);
      const left = capacity - sumEntries(d.entries);
      if (d.closed || n > left) throw new FullError(Math.max(left, 0), d.closed);
      d.cap = capacity;
      const id = String(++db.seq);
      d.entries.push({ id, n, at: new Date().toISOString() });
      persist();
      return { id, left: left - n };
    },
    async removeEntry(id) {
      for (const [date, d] of Object.entries(db.days)) {
        const i = d.entries.findIndex((e) => e.id === String(id));
        if (i > -1) {
          const [e] = d.entries.splice(i, 1);
          persist();
          return { date, n: e.n };
        }
      }
      return null;
    },
    async setClosed(date, closed, capacity) { const d = day(date); d.closed = closed; d.cap = capacity; persist(); },
    async resetDay(date) { day(date).entries = []; persist(); },
    async months(today) {
      return [...new Set(Object.keys(db.days).filter((d) => d <= today).map((d) => d.slice(0, 7)))].sort().reverse();
    },
    async history(month, today) {
      return pick(Object.keys(db.days).filter((d) => d.startsWith(month) && d <= today).sort().reverse());
    },
    async ping() {},
  };
}

function createStore() {
  const url = process.env.DATABASE_URL;
  if (url) return createPgStore(url);
  const file = process.env.DATA_FILE || path.join(__dirname, 'data', 'teewer.json');
  return createFileStore(file);
}

module.exports = { createStore, FullError, sumEntries, parseSchedule, DEFAULT_SETTINGS, DEFAULT_SCHEDULE, MODES };
