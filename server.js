'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

/* ---------- .env файл (локал дээр) ---------- */
(function loadEnv() {
  const f = path.join(__dirname, '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
})();

const { createStore, FullError, sumEntries, MODES } = require('./store');

const PORT = Number(process.env.PORT) || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) {
  console.error('❌ ADMIN_PASSWORD тохируулаагүй байна. Render → Environment хэсэгт ADMIN_PASSWORD нэмнэ үү.');
  process.exit(1);
}
let SESSION_SECRET = process.env.SESSION_SECRET;
if (!SESSION_SECRET) {
  SESSION_SECRET = crypto.randomBytes(32).toString('hex');
  console.warn('⚠️  SESSION_SECRET алга — сервер дахин асахад админ дахин нэвтрэх шаардлагатай болно.');
}
// Нууц үгийг түлхүүрт оруулсан тул нууц үг солиход бүх хуучин нэвтрэлт хүчингүй болно.
const SIGN_KEY = crypto.createHash('sha256').update(SESSION_SECRET + '\0' + ADMIN_PASSWORD).digest();

const store = createStore();
const ALLOWED_N = [1]; // админ зөвхөн +1 / −1 хийнэ
const TOKEN_DAYS = 30;

/* ---------- Улаанбаатарын цаг (UTC+8, зуны цаггүй) ---------- */
function ubDate(offsetDays = 0) {
  return new Date(Date.now() + 8 * 3600e3 + offsetDays * 864e5).toISOString().slice(0, 10);
}
function window3() {
  return [0, 1, 2].map(ubDate);
}

/* ---------- админ token ---------- */
function sign(exp) {
  return crypto.createHmac('sha256', SIGN_KEY).update('admin:' + exp).digest('base64url');
}
function makeToken() {
  const exp = Date.now() + TOKEN_DAYS * 864e5;
  return exp + '.' + sign(exp);
}
function verifyToken(t) {
  const [e, s] = String(t || '').split('.');
  const exp = Number(e);
  if (!exp || exp < Date.now() || !s) return false;
  const a = Buffer.from(s);
  const b = Buffer.from(sign(exp));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/* ---------- нууц үг таах оролдлогыг хязгаарлах ---------- */
const attempts = new Map();
function tooMany(ip) {
  const a = attempts.get(ip);
  return a && a.count >= 8 && a.until > Date.now();
}
function failed(ip) {
  const a = attempts.get(ip);
  if (!a || a.until < Date.now()) attempts.set(ip, { count: 1, until: Date.now() + 15 * 60e3 });
  else a.count++;
}

/* ---------- state ---------- */
function weekday(date) {
  return new Date(date + 'T00:00:00Z').getUTCDay();
}
function modeOf(date, settings) {
  return settings.schedule[weekday(date)] || 'go';
}
function summarize(date, d, cap, withEntries, mode) {
  const entries = (d && d.entries) || [];
  const out = { date, used: sumEntries(entries), cap, closed: !!(d && d.closed), mode: mode || 'go' };
  if (withEntries) out.entries = entries;
  return out;
}
async function publicState() {
  const settings = await store.getSettings();
  const dates = window3();
  const days = await store.getDays(dates);
  return {
    today: dates[0],
    now: Date.now(),
    settings: { phone: settings.phone, address: settings.address, capacity: settings.capacity, schedule: settings.schedule },
    days: dates.map((d) => summarize(d, days[d], settings.capacity, false, modeOf(d, settings))),
  };
}
async function adminState() {
  const settings = await store.getSettings();
  const dates = window3();
  const days = await store.getDays(dates);
  return {
    today: dates[0],
    now: Date.now(),
    storage: store.kind,
    settings,
    days: dates.map((d) => summarize(d, days[d], settings.capacity, true, modeOf(d, settings))),
  };
}

/* ---------- real-time (Server-Sent Events) ---------- */
const clients = new Set();
let lastBroadcastDay = ubDate();
async function broadcast() {
  try {
    const msg = `event: update\ndata: ${JSON.stringify(await publicState())}\n\n`;
    for (const res of clients) res.write(msg);
  } catch (e) {
    console.error('broadcast error:', e.message);
  }
}
setInterval(() => {
  for (const res of clients) res.write(': ping\n\n');
}, 25000);
// Шөнө 00:00 (УБ цаг) болоход бүх нээлттэй хуудсанд шинэ өдрүүдийг илгээнэ
setInterval(() => {
  const d = ubDate();
  if (d !== lastBroadcastDay) {
    lastBroadcastDay = d;
    broadcast();
  }
}, 20000);

/* ---------- app ---------- */
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '10kb' }));
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'same-origin');
  next();
});

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

app.get('/healthz', (req, res) => res.json({ ok: true }));

app.get('/api/state', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(await publicState());
}));

app.get('/api/stream', (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  clients.add(res);
  publicState()
    .then((st) => res.write(`event: update\ndata: ${JSON.stringify(st)}\n\n`))
    .catch(() => {});
  req.on('close', () => clients.delete(res));
});

app.post('/api/login', (req, res) => {
  const ip = req.ip;
  if (tooMany(ip)) return res.status(429).json({ error: 'Хэт олон удаа буруу оруулсан. 15 минутын дараа дахин оролдоно уу.' });
  const pw = req.body && req.body.password;
  if (typeof pw === 'string' && safeEqual(pw, ADMIN_PASSWORD)) {
    attempts.delete(ip);
    return res.json({ token: makeToken() });
  }
  failed(ip);
  res.status(401).json({ error: 'Нууц үг буруу байна' });
});

function auth(req, res, next) {
  const h = req.get('Authorization') || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!verifyToken(t)) return res.status(401).json({ error: 'Нэвтрэх шаардлагатай' });
  next();
}

const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
function inWindow(date) {
  return window3().includes(date);
}

app.get('/api/admin/state', auth, wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(await adminState());
}));

app.post('/api/admin/entries', auth, wrap(async (req, res) => {
  const { date, n } = req.body || {};
  if (!isDate(date) || !inWindow(date)) return res.status(400).json({ error: 'Зөвхөн өнөөдөр, маргааш, нөгөөдөрт нэмнэ' });
  if (!ALLOWED_N.includes(n)) return res.status(400).json({ error: 'Тоо буруу' });
  const settings = await store.getSettings();
  if (modeOf(date, settings) !== 'go') return res.status(409).json({ error: 'Энэ өдөр амралтын өдөр — дайвар ачаа явахгүй' });
  try {
    const r = await store.addEntry(date, n, settings.capacity);
    res.json(r);
    broadcast();
  } catch (e) {
    if (e instanceof FullError) {
      return res.status(409).json({
        error: e.closed ? 'Энэ өдөр тээвэргүй гэж хаагдсан' : `Зай хүрэлцэхгүй — ${e.left} үлдсэн`,
        left: e.left,
      });
    }
    throw e;
  }
}));

app.delete('/api/admin/entries/:id', auth, wrap(async (req, res) => {
  if (!/^\d{1,18}$/.test(req.params.id)) return res.status(400).json({ error: 'id буруу' });
  const r = await store.removeEntry(req.params.id);
  if (!r) return res.status(404).json({ error: 'Олдсонгүй' });
  res.json(r);
  broadcast();
}));

// −1: тухайн өдрийн хамгийн сүүлийн бүртгэлийг хасна
app.post('/api/admin/days/:date/minus', auth, wrap(async (req, res) => {
  const { date } = req.params;
  if (!isDate(date) || !inWindow(date)) return res.status(400).json({ error: 'Өдөр буруу' });
  const r = await store.removeLatest(date);
  if (!r) return res.status(409).json({ error: 'Хасах дайвар ачаа алга' });
  res.json(r);
  broadcast();
}));

app.post('/api/admin/days/:date/closed', auth, wrap(async (req, res) => {
  const { date } = req.params;
  if (!isDate(date) || !inWindow(date)) return res.status(400).json({ error: 'Өдөр буруу' });
  const settings = await store.getSettings();
  await store.setClosed(date, !!(req.body && req.body.closed), settings.capacity);
  res.json({ ok: true });
  broadcast();
}));

app.post('/api/admin/days/:date/reset', auth, wrap(async (req, res) => {
  const { date } = req.params;
  if (!isDate(date) || !inWindow(date)) return res.status(400).json({ error: 'Өдөр буруу' });
  await store.resetDay(date);
  res.json({ ok: true });
  broadcast();
}));

app.put('/api/admin/settings', auth, wrap(async (req, res) => {
  const b = req.body || {};
  const phone = String(b.phone || '').trim().slice(0, 20);
  const address = String(b.address || '').trim().slice(0, 60);
  const capacity = Number(b.capacity);
  if (!phone || !address) return res.status(400).json({ error: 'Утас, хаягаа бөглөнө үү' });
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 999) return res.status(400).json({ error: 'Багтаамж 1–999 байна' });
  const current = await store.getSettings();
  let schedule = current.schedule;
  if (b.schedule !== undefined) {
    if (!Array.isArray(b.schedule) || b.schedule.length !== 7 || !b.schedule.every((m) => MODES.includes(m))) {
      return res.status(400).json({ error: 'Хуваарь буруу' });
    }
    schedule = b.schedule;
  }
  await store.saveSettings({ phone, address, capacity, schedule });
  res.json({ ok: true });
  broadcast();
}));

app.get('/api/admin/history', auth, wrap(async (req, res) => {
  const today = ubDate();
  const settings = await store.getSettings();
  let months = await store.months(today);
  if (!months.includes(today.slice(0, 7))) months.unshift(today.slice(0, 7));
  months = [...new Set(months)].sort().reverse();
  const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : months[0];
  const days = await store.history(month, today);
  const list = Object.keys(days)
    .sort()
    .reverse()
    .map((d) => summarize(d, days[d], days[d].cap || settings.capacity, true, modeOf(d, settings)))
    .filter((d) => d.entries.length || d.closed);
  res.set('Cache-Control', 'no-store');
  res.json({ today, months, month, days: list });
}));

app.use('/api', (req, res) => res.status(404).json({ error: 'Олдсонгүй' }));

app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, p) {
    if (p.endsWith('.html')) res.set('Cache-Control', 'no-cache');
  },
}));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Серверийн алдаа. Дахин оролдоно уу.' });
});

store
  .init()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`✅ Тээвэр ажиллаж байна: http://localhost:${PORT}  (өгөгдөл: ${store.kind})`);
      if (store.kind === 'file' && process.env.RENDER) {
        console.warn('⚠️  DATABASE_URL алга! Render дээр файл устдаг тул өгөгдөл алдагдана. Neon Postgres холбоно уу.');
      }
    });
  })
  .catch((e) => {
    console.error('❌ Өгөгдлийн сантай холбогдож чадсангүй:', e.message);
    process.exit(1);
  });
