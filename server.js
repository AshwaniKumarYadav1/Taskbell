// Taskbell SaaS server. Data is stored in MongoDB (e.g. MongoDB Atlas).
import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import { MongoClient, ObjectId } from 'mongodb';

const DIR = dirname(fileURLToPath(import.meta.url));
if (existsSync(join(DIR, '.env'))) process.loadEnvFile(join(DIR, '.env'));

/* ---------- Config ---------- */
const PORT = Number(process.env.PORT) || 3000;
const IS_VERCEL = !!process.env.VERCEL;
const VERCEL_HOST = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;
const BASE_URL = (process.env.BASE_URL || (VERCEL_HOST ? `https://${VERCEL_HOST}` : `http://localhost:${PORT}`)).replace(/\/$/, '');
const SECURE = BASE_URL.startsWith('https://');
const TRUST_PROXY = process.env.TRUST_PROXY === '1' || IS_VERCEL; // Vercel always sits behind its own proxy
const MONGODB_URI = process.env.MONGODB_URI || '';
const MONGODB_DB = process.env.MONGODB_DB || 'taskbell';
const STRIPE_KEY = process.env.STRIPE_SECRET_KEY || '';
const STRIPE_PRICE = process.env.STRIPE_PRICE_ID || '';
const STRIPE_WHSEC = process.env.STRIPE_WEBHOOK_SECRET || '';
const BILLING = STRIPE_KEY && STRIPE_PRICE ? 'stripe' : 'demo';
const SESSION_MS = 30 * 24 * 3600 * 1000;

const PLANS = {
  free: { name: 'Free', openTaskLimit: 20, calendarFeed: false },
  pro:  { name: 'Pro',  openTaskLimit: null, calendarFeed: true },
};
const ALARMS = [0, 5, 15, 60, 1440];
const PRIORITIES = ['low', 'medium', 'high'];

/* ---------- Database ---------- */
// The connection opens on first use and is reused afterwards. If it fails, the next request tries again,
// and visitors get a clear message instead of the whole server crashing.
let client = null, Users, Sessions, Tasks, dbPromise = null;
function dbConfigProblem() {
  const where = IS_VERCEL ? 'Vercel: Project > Settings > Environment Variables, then redeploy' : 'the .env file in this folder';
  if (!MONGODB_URI) return `MONGODB_URI is not set. Add it in ${where}.`;
  if (MONGODB_URI.includes('<db_username>')) return `MONGODB_URI still contains <db_username>. Replace it with your Atlas database username in ${where}.`;
  return null;
}
function connectDb() {
  dbPromise ??= (async () => {
    const problem = dbConfigProblem();
    if (problem) throw new Error(problem);
    const c = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
    try {
      await c.connect();
      await c.db('admin').command({ ping: 1 });
    } catch (err) {
      await c.close().catch(() => {});
      throw new Error(`Could not connect to MongoDB (${err.message}). Check the username and password in MONGODB_URI, ` +
        `and allow this server's IP address under Network Access in MongoDB Atlas${IS_VERCEL ? ' (for Vercel, allow 0.0.0.0/0)' : ''}.`);
    }
    client = c;
    const db = c.db(MONGODB_DB);
    Users = db.collection('users');
    Sessions = db.collection('sessions');
    Tasks = db.collection('tasks');
    await Promise.all([
      Users.createIndex({ email: 1 }, { unique: true }),
      Users.createIndex({ feedToken: 1 }, { unique: true }),
      Users.createIndex({ stripeCustomerId: 1 }, { sparse: true }),
      Sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }), // MongoDB removes expired sessions itself
      Sessions.createIndex({ userId: 1 }),
      Tasks.createIndex({ userId: 1, done: 1 }),
    ]);
  })().catch(err => { dbPromise = null; throw err; });
  return dbPromise;
}

if (IS_VERCEL) {
  connectDb().catch(err => console.error(err.message)); // warm up; requests retry if this fails
} else {
  try { await connectDb(); }
  catch (err) { console.error(err.message); process.exit(1); }
}

/* ---------- Helpers ---------- */
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const scrypt = promisify(crypto.scrypt);
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const randomToken = () => crypto.randomBytes(24).toString('base64url');
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const isDuplicateKey = err => err && err.code === 11000;

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}
async function checkPassword(pw, stored) {
  const [, salt, hex] = stored.split('$');
  const key = await scrypt(pw, Buffer.from(salt, 'hex'), 64);
  return crypto.timingSafeEqual(key, Buffer.from(hex, 'hex'));
}
const DUMMY_HASH = await hashPassword(randomToken()); // keeps login timing equal for unknown emails

const hits = new Map();
function rateLimit(key, max, windowMs) {
  const now = Date.now();
  const recent = (hits.get(key) || []).filter(t => now - t < windowMs);
  if (recent.length >= max) throw new HttpError(429, 'Too many attempts. Try again in a few minutes.');
  recent.push(now);
  hits.set(key, recent);
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function setSessionCookie(res, token, maxAgeSec) {
  res.setHeader('Set-Cookie', `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${SECURE ? '; Secure' : ''}`);
}
async function createSession(res, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  await Sessions.insertOne({ _id: sha256(token), userId, expiresAt: new Date(Date.now() + SESSION_MS) });
  setSessionCookie(res, token, SESSION_MS / 1000);
}
async function currentUser(req) {
  const token = parseCookies(req).sid;
  if (!token) return null;
  const session = await Sessions.findOne({ _id: sha256(token), expiresAt: { $gt: new Date() } });
  return session ? Users.findOne({ _id: session.userId }) : null;
}

const HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  ...(SECURE ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
};
function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...HEADERS, ...headers });
  res.end(body);
}
function json(res, status, data) {
  send(res, status, JSON.stringify(data), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
}
function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'Request too large.')); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function publicUser(u) {
  const plan = PLANS[u.plan] || PLANS.free;
  return {
    email: u.email,
    plan: u.plan,
    planName: plan.name,
    openTaskLimit: plan.openTaskLimit,
    calendarFeed: plan.calendarFeed,
    feedUrl: plan.calendarFeed ? `${BASE_URL}/feed/${u.feedToken}.ics` : null,
    billing: BILLING,
  };
}
const toTask = d => ({
  id: d._id, title: d.title, date: d.date, time: d.time, priority: d.priority,
  alarm: d.alarm, done: d.done, fired: d.fired, snoozeUntil: d.snoozeUntil, created: d.createdAt,
});
function cleanTask(b) {
  const title = String(b.title ?? '').trim();
  if (!title || title.length > 120) throw new HttpError(400, 'Task title must be 1–120 characters.');
  const date = b.date ? String(b.date) : '';
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, 'Invalid date.');
  const time = b.time ? String(b.time) : '';
  if (time && !/^\d{2}:\d{2}$/.test(time)) throw new HttpError(400, 'Invalid time.');
  const priority = PRIORITIES.includes(b.priority) ? b.priority : 'medium';
  const alarm = b.alarm === '' || b.alarm == null ? null : Number(b.alarm);
  if (alarm !== null && !ALARMS.includes(alarm)) throw new HttpError(400, 'Invalid alarm.');
  return { title, date, time, priority, alarm };
}
const openCount = userId => Tasks.countDocuments({ userId, done: false });
const openDated = userId => Tasks.find({ userId, done: false, date: { $ne: '' } }).sort({ date: 1, time: 1 }).toArray();
async function assertUnderLimit(user) {
  const limit = (PLANS[user.plan] || PLANS.free).openTaskLimit;
  if (limit != null && (await openCount(user._id)) >= limit) {
    throw new HttpError(402, `The Free plan holds up to ${limit} open tasks. Upgrade to Pro for unlimited tasks, or complete some first.`);
  }
}

/* ---------- Calendar (.ics) ---------- */
const pad = n => String(n).padStart(2, '0');
// Wall-clock times are handled as UTC numbers so the output never depends on the server's time zone.
const wallMs = t => {
  const [y, m, d] = t.date.split('-').map(Number);
  const [hh, mm] = (t.time || '00:00').split(':').map(Number);
  return Date.UTC(y, m - 1, d, hh, mm);
};
const stamp = ms => {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}00`;
};
const icsText = s => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
const fold = line => {
  const chars = Array.from(line);
  if (chars.length <= 74) return line;
  const out = [];
  for (let i = 0; i < chars.length; i += 73) out.push((i ? ' ' : '') + chars.slice(i, i + 73).join(''));
  return out.join('\r\n');
};
function buildICS(rows, calName) {
  const now = new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Taskbell//EN', 'CALSCALE:GREGORIAN'];
  if (calName) lines.push('X-WR-CALNAME:' + icsText(calName));
  for (const t of rows) {
    if (!t.date) continue;
    const start = wallMs(t);
    lines.push('BEGIN:VEVENT', `UID:${t._id}@taskbell`, 'DTSTAMP:' + now);
    if (t.time) lines.push('DTSTART:' + stamp(start), 'DTEND:' + stamp(start + 30 * 60000));
    else lines.push('DTSTART;VALUE=DATE:' + t.date.replace(/-/g, ''), 'DTEND;VALUE=DATE:' + stamp(start + 86400000).slice(0, 8));
    lines.push('SUMMARY:' + icsText(t.title), 'DESCRIPTION:' + icsText('Priority: ' + t.priority));
    if (t.alarm != null) {
      lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:' + icsText(t.title),
        'TRIGGER:' + (t.alarm === 0 ? 'PT0S' : `-PT${t.alarm}M`), 'END:VALARM');
    }
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n');
}
function sendICS(res, text, filename) {
  send(res, 200, text, {
    'Content-Type': 'text/calendar; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(filename ? { 'Content-Disposition': `attachment; filename="${filename}"` } : {}),
  });
}

/* ---------- Stripe (optional; demo billing when not configured) ---------- */
async function stripe(method, path, params) {
  const r = await fetch('https://api.stripe.com/v1/' + path, {
    method,
    headers: { Authorization: `Bearer ${STRIPE_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params ? new URLSearchParams(params) : undefined,
  });
  const data = await r.json();
  if (!r.ok) throw new HttpError(502, data.error?.message || 'Payment provider error.');
  return data;
}
function verifyStripeSignature(raw, header) {
  if (!STRIPE_WHSEC || !header) return false;
  let t = null; const sigs = [];
  for (const part of header.split(',')) {
    const [k, v] = part.split('=');
    if (k === 't') t = v; else if (k === 'v1') sigs.push(v);
  }
  if (!t || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = crypto.createHmac('sha256', STRIPE_WHSEC).update(t + '.').update(raw).digest('hex');
  return sigs.some(s => s.length === expected.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
}

/* ---------- API handlers ---------- */
const clientIp = req => (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress;
const EMAIL_TAKEN = 'An account with this email already exists. Sign in instead.';

async function signup({ req, res, body }) {
  rateLimit('auth:' + clientIp(req), 10, 15 * 60000);
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (email.length > 254 || !EMAIL_RE.test(email)) throw new HttpError(400, 'Enter a valid email address.');
  if (password.length < 8 || password.length > 200) throw new HttpError(400, 'Password must be at least 8 characters.');
  if (await Users.findOne({ email }, { projection: { _id: 1 } })) throw new HttpError(409, EMAIL_TAKEN);
  const passHash = await hashPassword(password);
  let id;
  try {
    ({ insertedId: id } = await Users.insertOne({
      email, passHash, plan: 'free', feedToken: randomToken(),
      stripeCustomerId: null, stripeSubscriptionId: null, createdAt: new Date(),
    }));
  } catch (err) {
    if (isDuplicateKey(err)) throw new HttpError(409, EMAIL_TAKEN);
    throw err;
  }
  await createSession(res, id);
  json(res, 201, { ok: true });
}
async function login({ req, res, body }) {
  rateLimit('auth:' + clientIp(req), 10, 15 * 60000);
  const user = await Users.findOne({ email: String(body.email || '').trim().toLowerCase() });
  const ok = await checkPassword(String(body.password || ''), user?.passHash ?? DUMMY_HASH);
  if (!user || !ok) throw new HttpError(401, 'Email or password is incorrect.');
  await createSession(res, user._id);
  json(res, 200, { ok: true });
}
async function logout({ req, res }) {
  const token = parseCookies(req).sid;
  if (token) await Sessions.deleteOne({ _id: sha256(token) });
  setSessionCookie(res, '', 0);
  json(res, 200, { ok: true });
}
const me = ({ res, user }) => json(res, 200, publicUser(user));
async function listTasks({ res, user }) {
  json(res, 200, (await Tasks.find({ userId: user._id }).sort({ createdAt: 1 }).toArray()).map(toTask));
}

async function createTask({ res, user, body }) {
  const t = cleanTask(body);
  await assertUnderLimit(user);
  const doc = { _id: crypto.randomUUID(), userId: user._id, ...t, done: false, fired: false, snoozeUntil: null, createdAt: Date.now() };
  await Tasks.insertOne(doc);
  json(res, 201, toTask(doc));
}
async function importTasks({ res, user, body }) {
  const list = Array.isArray(body.tasks) ? body.tasks.slice(0, 500) : [];
  const limit = (PLANS[user.plan] || PLANS.free).openTaskLimit;
  let open = await openCount(user._id), skipped = 0;
  const docs = [];
  for (const raw of list) {
    let t;
    try { t = cleanTask(raw || {}); } catch { skipped++; continue; }
    const done = !!raw.done;
    if (!done && limit != null && open >= limit) { skipped++; continue; }
    const snooze = raw.snoozeUntil != null && Number.isFinite(Number(raw.snoozeUntil)) ? Number(raw.snoozeUntil) : null;
    docs.push({ _id: crypto.randomUUID(), userId: user._id, ...t, done, fired: !!raw.fired, snoozeUntil: snooze, createdAt: Number(raw.created) || Date.now() });
    if (!done) open++;
  }
  if (docs.length) await Tasks.insertMany(docs);
  json(res, 200, { imported: docs.length, skipped });
}
const EDITABLE = ['title', 'date', 'time', 'priority', 'alarm'];
async function patchTask({ res, user, body, params: [id] }) {
  const set = {};
  if (EDITABLE.some(k => k in body)) {
    const current = await Tasks.findOne({ _id: id, userId: user._id });
    if (!current) throw new HttpError(404, 'Task not found.');
    const edited = cleanTask({ ...current, ...Object.fromEntries(EDITABLE.filter(k => k in body).map(k => [k, body[k]])) });
    Object.assign(set, edited);
    // A new due time or alarm means the alarm should be able to ring again.
    if (edited.date !== current.date || edited.time !== current.time || edited.alarm !== current.alarm) {
      set.fired = false;
      set.snoozeUntil = null;
    }
  }
  if ('done' in body) set.done = !!body.done;
  if ('fired' in body) set.fired = !!body.fired;
  if ('snoozeUntil' in body) {
    const v = body.snoozeUntil == null ? null : Number(body.snoozeUntil);
    if (v !== null && !Number.isFinite(v)) throw new HttpError(400, 'Invalid snooze time.');
    set.snoozeUntil = v;
  }
  const filter = { _id: id, userId: user._id };
  const doc = Object.keys(set).length
    ? await Tasks.findOneAndUpdate(filter, { $set: set }, { returnDocument: 'after' })
    : await Tasks.findOne(filter);
  if (!doc) throw new HttpError(404, 'Task not found.');
  json(res, 200, toTask(doc));
}
async function deleteTask({ res, user, params: [id] }) {
  if (!(await Tasks.deleteOne({ _id: id, userId: user._id })).deletedCount) throw new HttpError(404, 'Task not found.');
  json(res, 200, { ok: true });
}
async function taskIcs({ res, user, params: [id] }) {
  const t = await Tasks.findOne({ _id: id, userId: user._id });
  if (!t) throw new HttpError(404, 'Task not found.');
  if (!t.date) throw new HttpError(400, 'This task has no date.');
  sendICS(res, buildICS([t]), 'task.ics');
}
const exportIcs = async ({ res, user }) => sendICS(res, buildICS(await openDated(user._id)), 'taskbell-tasks.ics');

async function feed({ res, params: [token] }) {
  const user = await Users.findOne({ feedToken: token });
  if (!user) throw new HttpError(404, 'Feed not found.');
  if (!(PLANS[user.plan] || PLANS.free).calendarFeed) throw new HttpError(403, 'The calendar feed is a Pro feature.');
  sendICS(res, buildICS(await openDated(user._id), 'Taskbell'));
}
async function rotateFeed({ res, user }) {
  const updated = await Users.findOneAndUpdate({ _id: user._id }, { $set: { feedToken: randomToken() } }, { returnDocument: 'after' });
  json(res, 200, publicUser(updated));
}

const setPlan = (userId, plan) => Users.updateOne({ _id: userId }, { $set: { plan } });
async function checkout({ res, user }) {
  if (user.plan === 'pro') throw new HttpError(400, 'You are already on Pro.');
  if (BILLING === 'demo') {
    await setPlan(user._id, 'pro');
    return json(res, 200, { url: '/app?upgraded=1' });
  }
  const params = {
    mode: 'subscription',
    'line_items[0][price]': STRIPE_PRICE,
    'line_items[0][quantity]': '1',
    success_url: `${BASE_URL}/app?upgraded=1`,
    cancel_url: `${BASE_URL}/app`,
    client_reference_id: user._id.toHexString(),
  };
  if (user.stripeCustomerId) params.customer = user.stripeCustomerId;
  else params.customer_email = user.email;
  const session = await stripe('POST', 'checkout/sessions', params);
  json(res, 200, { url: session.url });
}
async function portal({ res, user }) {
  if (BILLING === 'demo') {
    await setPlan(user._id, 'free');
    return json(res, 200, { url: '/app' });
  }
  if (!user.stripeCustomerId) throw new HttpError(400, 'No billing account yet.');
  const session = await stripe('POST', 'billing_portal/sessions', { customer: user.stripeCustomerId, return_url: `${BASE_URL}/app` });
  json(res, 200, { url: session.url });
}
async function webhook({ req, res, raw }) {
  if (!verifyStripeSignature(raw, req.headers['stripe-signature'])) throw new HttpError(400, 'Bad signature.');
  const event = JSON.parse(raw.toString('utf8'));
  const obj = event.data?.object || {};
  if (event.type === 'checkout.session.completed' && ObjectId.isValid(obj.client_reference_id || '')) {
    await Users.updateOne({ _id: new ObjectId(obj.client_reference_id) },
      { $set: { plan: 'pro', stripeCustomerId: obj.customer, stripeSubscriptionId: obj.subscription } });
  } else if (event.type === 'customer.subscription.created' || event.type === 'customer.subscription.updated') {
    const active = ['active', 'trialing'].includes(obj.status);
    await Users.updateOne({ stripeCustomerId: obj.customer }, { $set: { plan: active ? 'pro' : 'free', stripeSubscriptionId: obj.id } });
  } else if (event.type === 'customer.subscription.deleted') {
    await Users.updateOne({ stripeCustomerId: obj.customer }, { $set: { plan: 'free', stripeSubscriptionId: null } });
  }
  json(res, 200, { received: true });
}
async function deleteAccount({ res, user, body }) {
  if (!(await checkPassword(String(body.password || ''), user.passHash))) throw new HttpError(403, 'Password is incorrect.');
  if (BILLING === 'stripe' && user.stripeSubscriptionId) {
    try { await stripe('DELETE', 'subscriptions/' + user.stripeSubscriptionId); }
    catch (e) { console.error('Could not cancel subscription', user.stripeSubscriptionId, e.message); }
  }
  await Promise.all([
    Tasks.deleteMany({ userId: user._id }),
    Sessions.deleteMany({ userId: user._id }),
    Users.deleteOne({ _id: user._id }),
  ]);
  setSessionCookie(res, '', 0);
  json(res, 200, { ok: true });
}

/* ---------- Routing ---------- */
const ID = '([\\w-]+)';
const routes = [
  ['POST', '/api/signup', signup, false],
  ['POST', '/api/login', login, false],
  ['POST', '/api/logout', logout, false],
  ['GET', '/api/me', me],
  ['GET', '/api/tasks', listTasks],
  ['POST', '/api/tasks', createTask],
  ['POST', '/api/tasks/import', importTasks],
  ['PATCH', `/api/tasks/${ID}`, patchTask],
  ['DELETE', `/api/tasks/${ID}`, deleteTask],
  ['GET', `/api/tasks/${ID}\\.ics`, taskIcs],
  ['GET', '/api/export\\.ics', exportIcs],
  ['POST', '/api/feed/rotate', rotateFeed],
  ['POST', '/api/billing/checkout', checkout],
  ['POST', '/api/billing/portal', portal],
  ['DELETE', '/api/account', deleteAccount],
  ['POST', '/api/stripe/webhook', webhook, false],
  ['GET', `/feed/${ID}\\.ics`, feed, false],
].map(([method, path, handler, auth = true]) => ({ method, re: new RegExp(`^${path}$`), handler, auth }));

// Each file is named in full so hosting bundlers (such as Vercel's) see it and ship it with the server.
const HTML = 'text/html; charset=utf-8';
const ASSETS = {
  '/style.css': [join(DIR, 'style.css'), 'text/css; charset=utf-8'],
  '/script.js': [join(DIR, 'script.js'), 'text/javascript; charset=utf-8'],
  '/auth.js': [join(DIR, 'auth.js'), 'text/javascript; charset=utf-8'],
};
const PAGES = {
  '/': join(DIR, 'index.html'),
  '/app': join(DIR, 'app.html'),
  '/login': join(DIR, 'login.html'),
  '/signup': join(DIR, 'signup.html'),
};
const serveFile = (res, file, type) =>
  send(res, 200, readFileSync(file), { 'Content-Type': type, 'Cache-Control': 'no-cache' });
function sendSetupError(res, err) {
  const msg = String(err.message).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  send(res, 503, `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Taskbell is unavailable</title><link rel="stylesheet" href="/style.css"></head><body><main class="app">
<div class="empty"><h3>Taskbell can't reach its database</h3><p>${msg}</p><p><a href="/">Back to the home page</a></p></div>
</main></body></html>`, { 'Content-Type': HTML, 'Cache-Control': 'no-store' });
}

async function handle(req, res) {
  let path = new URL(req.url, 'http://localhost').pathname;
  // Pages link to each other by file name (login.html) so they also work when opened without the server.
  if (path === '/index.html') path = '/';
  else if (/^\/(app|login|signup)\.html$/.test(path)) path = path.slice(0, -5);
  const isRead = req.method === 'GET' || req.method === 'HEAD';

  if (isRead && PAGES[path]) {
    // The home page never needs the database; the other pages only use it to check who is signed in.
    let user = null;
    if (path !== '/') {
      try { await connectDb(); user = await currentUser(req); }
      catch (err) {
        console.error(err.message);
        if (path === '/app') return sendSetupError(res, err);
      }
    }
    const search = new URL(req.url, 'http://localhost').searchParams;
    if (path === '/app' && !user) return send(res, 302, '', { Location: '/login' });
    if ((path === '/login' || path === '/signup') && user) {
      return send(res, 302, '', { Location: search.get('plan') === 'pro' ? '/app?upgrade=1' : '/app' });
    }
    if (path === '/login' && search.get('mode') === 'signup') { // old combined-page links
      return send(res, 302, '', { Location: '/signup' + (search.get('plan') === 'pro' ? '?plan=pro' : '') });
    }
    return serveFile(res, PAGES[path], HTML);
  }
  if (isRead && ASSETS[path]) return serveFile(res, ...ASSETS[path]);

  const matches = routes.map(r => ({ r, m: path.match(r.re) })).filter(x => x.m);
  if (!matches.length) return json(res, 404, { error: 'Not found.' });
  const hit = matches.find(x => x.r.method === req.method || (req.method === 'HEAD' && x.r.method === 'GET'));
  if (!hit) return json(res, 405, { error: 'Method not allowed.' });
  const { r, m } = hit;

  try { await connectDb(); }
  catch (err) {
    console.error(err.message);
    throw new HttpError(503, "Taskbell can't reach its database right now. " + err.message);
  }

  let raw = Buffer.alloc(0), body = {};
  if (!isRead) {
    if (r.handler !== webhook) {
      // CSRF defence: same-origin requests only, and JSON bodies (which cross-site forms cannot send).
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) throw new HttpError(403, 'Cross-site request blocked.');
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) throw new HttpError(415, 'Send JSON.');
    }
    raw = await readBody(req);
    if (raw.length && r.handler !== webhook) {
      try { body = JSON.parse(raw.toString('utf8')) || {}; } catch { throw new HttpError(400, 'Invalid JSON.'); }
    }
  }
  const user = r.auth ? await currentUser(req) : null;
  if (r.auth && !user) throw new HttpError(401, 'Please sign in.');
  await r.handler({ req, res, user, body, raw, params: m.slice(1) });
}

const server = http.createServer(async (req, res) => {
  try { await handle(req, res); }
  catch (err) {
    if (res.headersSent) return res.end();
    if (err instanceof HttpError) return json(res, err.status, { error: err.message });
    console.error(err);
    json(res, 500, { error: 'Something went wrong on our side.' });
  }
});

setInterval(() => hits.clear(), 3600 * 1000).unref();

const shutdown = () => server.close(() => Promise.resolve(client && client.close()).finally(() => process.exit(0)));
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, () => {
  console.log(`Taskbell running at ${BASE_URL} (database: MongoDB "${MONGODB_DB}", billing: ${BILLING})`);
});
