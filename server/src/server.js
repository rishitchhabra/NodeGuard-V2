// NodeGuard server: REST API for the dashboard + enrollment/file download for boards + WebSocket push hub.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { openDb } from './db.js';
import { readApk } from './apk.js';
import { Hub, boardIdentity } from './hub.js';
import { normalizeDomain, effectivePolicy, effectiveContent, boardsInScope, PRESETS, groupNameFor, sectionSubjects, folderPaths, contentPath } from './policy.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.resolve(process.env.NODEGUARD_DATA || path.join(ROOT, 'data'));
const FILES = path.join(DATA, 'files');
const PUBLIC = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_UPLOAD = Number(process.env.MAX_UPLOAD_MB || 4096) * 1024 * 1024;
const SESSION_TTL = 12 * 3600 * 1000;
const AGENT_VERSION_MIN = 1;
const AGENT_PACKAGE = process.env.AGENT_PACKAGE || 'com.nodeguard.agent';

fs.mkdirSync(FILES, { recursive: true });
const db = openDb(path.join(DATA, 'nodeguard.db'));

// ---------------------------------------------------------------- first-run setup
const rand = (n = 32) => crypto.randomBytes(n).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function enrollCode() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.randomBytes(10), (b) => abc[b % abc.length]).join('');
}

// Handlers sign in with Google only. NODEGUARD_ADMIN_EMAIL is always kept as a handler (first run, and recovery).
const ADMIN_EMAIL = String(process.env.NODEGUARD_ADMIN_EMAIL || '').trim().toLowerCase();
if (ADMIN_EMAIL) db.prepare("INSERT OR IGNORE INTO users(username, pass_hash, created_at) VALUES(?, 'google', ?)").run(ADMIN_EMAIL, Date.now());
if (db.prepare("SELECT 1 FROM users WHERE pass_hash = 'google'").get()) {
  // Password sign-in is gone: remove the old username/password handlers and their sessions.
  for (const u of db.prepare("SELECT username FROM users WHERE pass_hash != 'google'").all()) {
    db.prepare('DELETE FROM sessions WHERE username = ?').run(u.username);
    db.prepare('DELETE FROM users WHERE username = ?').run(u.username);
    db.audit('system', 'user_removed', u.username, 'password sign-in turned off');
  }
} else {
  console.log('\n  No handler yet. Set NODEGUARD_ADMIN_EMAIL=you@gmail.com, or run: node tools/handler.mjs add you@gmail.com\n');
}
if (!db.getSetting('enroll_code')) db.setSetting('enroll_code', enrollCode());
// One-time (content by subject): the old flat content with no subject is removed from the boards.
if (db.getSetting('content_v2') !== '1') {
  const oldFiles = db.prepare('SELECT DISTINCT file_id FROM assignments WHERE subject_id IS NULL').all().map((r) => r.file_id);
  db.prepare('DELETE FROM assignments WHERE subject_id IS NULL').run();
  db.setSetting('content_v2', '1');
  setTimeout(() => { try { pruneFiles(oldFiles); } catch {} }, 1000);
}
// One-time: put existing classes like 10-A under a "Class 10" group.
if (db.getSetting('groups_migrated_v2') !== '1') {
  for (const c of db.prepare('SELECT * FROM classes WHERE group_id IS NULL').all()) {
    const gid = groupIdFor(c.name);
    if (gid) db.prepare('UPDATE classes SET group_id = ? WHERE id = ?').run(gid, c.id);
  }
  db.setSetting('groups_migrated_v2', '1');
}
if (!db.getSetting('agent_pin')) db.setSetting('agent_pin', String(crypto.randomInt(100000, 999999)));

// ---------------------------------------------------------------- auth helpers
const stmtSession = db.prepare('SELECT username, expires_at FROM sessions WHERE token_hash = ?');
function authAdmin(token) {
  if (!token) return null;
  const row = stmtSession.get(sha256(token));
  if (!row || row.expires_at < Date.now()) return null;
  return row.username;
}

const stmtBoard = db.prepare('SELECT * FROM boards WHERE uid = ?');
function authBoard(req) {
  const h = req.headers.authorization || '';
  const m = /^Board ([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/.exec(h);
  if (!m) return null;
  const b = stmtBoard.get(m[1]);
  if (!b) return null;
  const a = Buffer.from(sha256(m[2]), 'hex');
  const e = Buffer.from(b.key_hash, 'hex');
  return a.length === e.length && crypto.timingSafeEqual(a, e) ? b : null;
}

const hits = new Map();
function rateLimited(key, max, windowMs) {
  const now = Date.now();
  const h = hits.get(key);
  if (!h || h.reset < now) { hits.set(key, { n: 1, reset: now + windowMs }); return false; }
  return ++h.n > max;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (v.reset < now) hits.delete(k); }, 60_000).unref();

// ---------------------------------------------------------------- http helpers
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg) => new HttpError(400, msg);

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

async function readJson(req, limit = 2 * 1024 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, 'Body too large');
    chunks.push(c);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw bad('Invalid JSON'); }
}

function clientIp(req) {
  return (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}

function publicUrl(req) {
  const configured = db.getSetting('public_url') || process.env.PUBLIC_URL;
  if (configured) return configured.replace(/\/$/, '');
  const proto = (req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http')).split(',')[0];
  return `${proto}://${req.headers['x-forwarded-host'] || req.headers.host}`;
}

function csv(rows, header) {
  const esc = (v) => { const t = v == null ? '' : String(v); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  return [header.join(','), ...rows.map((r) => r.map(esc).join(','))].join('\n');
}
const fmt = (ts) => (ts ? new Date(ts).toLocaleString('sv-SE') : '');

function range(q, defDays = 1) {
  const to = Number(q.get('to')) || Date.now();
  const from = Number(q.get('from')) || to - defDays * 86400_000;
  return { from, to };
}

const MIME = {
  '.pdf': 'application/pdf', '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.webm': 'video/webm', '.mov': 'video/quicktime', '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
  '.txt': 'text/plain', '.html': 'text/html', '.htm': 'text/html', '.zip': 'application/zip', '.apk': 'application/vnd.android.package-archive',
  '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};
const mimeOf = (name) => MIME[path.extname(name).toLowerCase()] || 'application/octet-stream';

function cleanFolder(f) {
  return String(f || '').split(/[\\/]+/).map((p) => p.replace(/[<>:"|?*\x00-\x1f]/g, '').trim()).filter((p) => p && p !== '.' && p !== '..').join('/').slice(0, 200);
}
function cleanFileName(n) {
  const t = path.basename(String(n || '')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  return t.slice(0, 180) || 'file';
}

// ---------------------------------------------------------------- hub
const hub = new Hub(db, { authBoard, authAdmin });

/** Group for a class name ("10-A" → "Class 10"), created when missing. null when the name has no section letter. */
function groupIdFor(className) {
  const g = groupNameFor(className);
  if (!g) return null;
  db.prepare('INSERT OR IGNORE INTO class_groups(name, created_at) VALUES(?, ?)').run(g, Date.now());
  return db.prepare('SELECT id FROM class_groups WHERE name = ?').get(g).id;
}
const getBrands = () => { try { return JSON.parse(db.getSetting('brands', '[]')); } catch { return []; } };
const cleanBrand = (v) => String(v || '').trim().replace(/\s+/g, ' ').slice(0, 40);
/** A brand typed on a board ("Other…") joins the list so the next board can pick it. */
function rememberBrand(brand) {
  if (!brand) return;
  const list = getBrands();
  if (!list.some((x) => x.toLowerCase() === brand.toLowerCase())) db.setSetting('brands', JSON.stringify([...list, brand].sort((a, b) => a.localeCompare(b))));
}

function boardRow(b) {
  const cls = b.class_id ? db.prepare('SELECT c.name, c.group_id, g.name gname FROM classes c LEFT JOIN class_groups g ON g.id = c.group_id WHERE c.id = ?').get(b.class_id) : null;
  let status = {};
  try { status = JSON.parse(b.status_json || '{}'); } catch {}
  return {
    uid: b.uid, boardId: b.board_id, location: b.location, classId: b.class_id, className: cls?.name || '',
    groupId: cls?.group_id ?? null, groupName: cls?.gname || '', brand: b.brand || '',
    manufacturer: b.manufacturer, model: b.model, androidVersion: b.android_version, sdk: b.sdk,
    agentVersion: b.agent_version, agentBuild: b.agent_build, deviceOwner: !!b.device_owner, enrolledAt: b.enrolled_at, lastSeen: b.last_seen,
    online: hub.isOnline(b.uid), status, update: boardUpdateOf(b.uid),
  };
}

function getBoard(uid) {
  const b = stmtBoard.get(uid);
  if (!b) throw new HttpError(404, 'Board not found');
  return b;
}

function targetsToScopes(targets) {
  if (!Array.isArray(targets) || !targets.length) throw bad('Choose at least one target');
  return targets.map((t) => {
    if (t.scope === 'all') return { scope: 'all', scopeId: '' };
    if (t.scope === 'group') {
      if (!db.prepare('SELECT 1 FROM class_groups WHERE id = ?').get(Number(t.id))) throw bad('Unknown group');
      return { scope: 'group', scopeId: String(Number(t.id)) };
    }
    if (t.scope === 'class') {
      if (!db.prepare('SELECT 1 FROM classes WHERE id = ?').get(Number(t.id))) throw bad('Unknown class');
      return { scope: 'class', scopeId: String(Number(t.id)) };
    }
    if (t.scope === 'board') { getBoard(String(t.id)); return { scope: 'board', scopeId: String(t.id) }; }
    throw bad('Invalid target');
  });
}

function scopeName(scope, scopeId) {
  if (scope === 'all' || scope === 'global') return 'All boards';
  if (scope === 'group') return db.prepare('SELECT name FROM class_groups WHERE id = ?').get(Number(scopeId))?.name || 'Group ?';
  if (scope === 'class') return 'Class ' + (db.prepare('SELECT name FROM classes WHERE id = ?').get(Number(scopeId))?.name || '?');
  if (scope === 'board') return 'Board ' + (stmtBoard.get(scopeId)?.board_id || '?');
  return scope;
}

const COMMANDS = {
  message: { ttl: 30 * 60_000 },
  open_content: { ttl: 15 * 60_000 },
  launch_app: { ttl: 15 * 60_000 },
  close_app: { ttl: 5 * 60_000 },
  reboot: { ttl: 10 * 60_000 },
  sync_now: { ttl: 10 * 60_000 },
  lock_screen: { ttl: 5 * 60_000 },
};

// ---------------------------------------------------------------- routes
const routes = [];
const route = (method, pattern, handler, opts = {}) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler, auth: opts.auth ?? 'admin', raw: !!opts.raw });
};

// ---- public / auth
route('GET', '/api/health', () => ({ ok: true, time: Date.now() }), { auth: 'none' });

route('POST', '/api/login', () => { throw new HttpError(410, 'Password sign-in is turned off. Use “Sign in with Google”.'); }, { auth: 'none' });

// ---- Sign in with Google (OpenID Connect, authorization code + PKCE). No dependencies: the ID token's
// RS256 signature is checked against Google's published keys. Only emails added as handlers get in.
const GOOGLE_PASS = 'google';   // pass_hash marker: this handler signs in with Google, never with a password
const G = {
  auth: process.env.GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth',
  token: process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token',
  jwks: process.env.GOOGLE_JWKS_URL || 'https://www.googleapis.com/oauth2/v3/certs',
  issuers: process.env.GOOGLE_ISSUER ? [process.env.GOOGLE_ISSUER] : ['https://accounts.google.com', 'accounts.google.com'],
};
// Set once with tools/handler.mjs (or GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_DOMAIN); not editable from the dashboard.
const googleCfg = () => ({
  id: db.getSetting('google_client_id', '') || process.env.GOOGLE_CLIENT_ID || '',
  secret: db.getSetting('google_client_secret', '') || process.env.GOOGLE_CLIENT_SECRET || '',
  domain: db.getSetting('google_domain', '') || process.env.GOOGLE_DOMAIN || 'gmail.com',
});
const googleRedirect = (req) => publicUrl(req) + '/api/auth/google/callback';
const pendingGoogle = new Map(); // state -> { verifier, nonce, exp }
setInterval(() => { const now = Date.now(); for (const [k, v] of pendingGoogle) if (v.exp < now) pendingGoogle.delete(k); }, 60_000).unref();
let jwksCache = { keys: [], exp: 0 };
async function googleKey(kid) {
  if (Date.now() > jwksCache.exp || !jwksCache.keys.some((k) => k.kid === kid)) {
    const r = await fetch(G.jwks);
    if (!r.ok) throw new Error('Could not load Google keys');
    const age = Number(/max-age=(\d+)/.exec(r.headers.get('cache-control') || '')?.[1] || 3600);
    jwksCache = { keys: (await r.json()).keys || [], exp: Date.now() + Math.min(age, 86400) * 1000 };
  }
  const jwk = jwksCache.keys.find((k) => k.kid === kid);
  if (!jwk) throw new Error('Unknown Google key');
  return crypto.createPublicKey({ key: jwk, format: 'jwk' });
}
const b64json = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
async function verifyGoogleIdToken(idToken, clientId, nonce) {
  const [h, p, sig] = String(idToken || '').split('.');
  if (!h || !p || !sig) throw new Error('Malformed ID token');
  const head = b64json(h), claims = b64json(p);
  if (head.alg !== 'RS256') throw new Error('Unexpected token algorithm');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(h + '.' + p), await googleKey(head.kid), Buffer.from(sig, 'base64url'));
  if (!ok) throw new Error('Bad token signature');
  const now = Date.now() / 1000;
  if (!G.issuers.includes(claims.iss)) throw new Error('Wrong token issuer');
  if (claims.aud !== clientId) throw new Error('Token is for another app');
  if (!(claims.exp > now - 60)) throw new Error('Token expired');
  if (claims.nonce !== nonce) throw new Error('Token nonce mismatch');
  return claims;
}
function loginRedirect(res, frag) {
  res.writeHead(302, { location: '/#' + frag, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
  res.end();
}

route('GET', '/api/auth/config', () => ({ google: !!(googleCfg().id && googleCfg().secret) }), { auth: 'none' });

route('GET', '/api/auth/google/start', ({ req, res }) => {
  const cfg = googleCfg();
  if (!cfg.id || !cfg.secret) return loginRedirect(res, 'login-error=' + encodeURIComponent('Google sign-in is not set up yet'));
  if (rateLimited('gstart:' + clientIp(req), 30, 10 * 60_000)) return loginRedirect(res, 'login-error=' + encodeURIComponent('Too many attempts, wait a few minutes'));
  const state = rand(), verifier = rand() + rand(), nonce = rand();
  pendingGoogle.set(state, { verifier, nonce, exp: Date.now() + 10 * 60_000 });
  const q = new URLSearchParams({
    client_id: cfg.id, redirect_uri: googleRedirect(req), response_type: 'code', scope: 'openid email profile',
    state, nonce, prompt: 'select_account',
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  });
  if (cfg.domain && cfg.domain !== 'gmail.com') q.set('hd', cfg.domain); // Workspace domain hint (still checked below)
  res.writeHead(302, { location: G.auth + '?' + q, 'cache-control': 'no-store' });
  res.end();
}, { auth: 'none', raw: true });

route('GET', '/api/auth/google/callback', async ({ req, res, query }) => {
  const fail = (msg, detail) => {
    db.audit('google:' + clientIp(req), 'login_denied', detail || '', msg);
    loginRedirect(res, 'login-error=' + encodeURIComponent(msg));
  };
  const p = pendingGoogle.get(query.get('state') || '');
  pendingGoogle.delete(query.get('state') || '');
  if (query.get('error')) return loginRedirect(res, 'login-error=' + encodeURIComponent('Google sign-in was cancelled'));
  if (!p || p.exp < Date.now()) return loginRedirect(res, 'login-error=' + encodeURIComponent('Sign-in took too long. Try again.'));
  const cfg = googleCfg();
  let claims;
  try {
    const r = await fetch(G.token, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: query.get('code') || '', client_id: cfg.id, client_secret: cfg.secret, redirect_uri: googleRedirect(req), grant_type: 'authorization_code', code_verifier: p.verifier }),
    });
    const t = await r.json().catch(() => ({}));
    if (!r.ok || !t.id_token) throw new Error(t.error_description || t.error || 'token exchange failed');
    claims = await verifyGoogleIdToken(t.id_token, cfg.id, p.nonce);
  } catch (e) {
    console.error('Google sign-in:', e.message);
    return fail('Google sign-in failed. Check the Client ID and secret in Settings.', e.message);
  }
  const email = String(claims.email || '').toLowerCase();
  if (!email || claims.email_verified !== true) return fail('This Google account has no verified email.', email);
  const domain = cfg.domain.trim().toLowerCase();
  if (domain && !email.endsWith('@' + domain)) return fail(`Only @${domain} Google accounts can sign in.`, email);
  const u = db.prepare('SELECT * FROM users WHERE username = ?').get(email);
  if (!u || u.pass_hash !== GOOGLE_PASS) return fail(`${email} is not a handler. Ask an admin to add it in Settings → Handlers.`, email);
  const token = rand();
  db.prepare('INSERT INTO sessions(token_hash, username, expires_at) VALUES(?, ?, ?)').run(sha256(token), u.username, Date.now() + SESSION_TTL);
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
  db.audit(u.username, 'login', 'Google', clientIp(req));
  loginRedirect(res, 'login-token=' + token + '&user=' + encodeURIComponent(u.username));
}, { auth: 'none', raw: true });

route('POST', '/api/logout', ({ token }) => { db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token)); return { ok: true }; });
route('GET', '/api/me', ({ user }) => ({ username: user }));

route('GET', '/api/users', () => db.prepare('SELECT id, username, created_at AS createdAt FROM users ORDER BY id').all());
route('POST', '/api/users', async ({ req, user }) => {
  const { googleEmail } = await readJson(req);
  if (googleEmail !== undefined) {
    const email = String(googleEmail).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(email)) throw bad('Type a valid Google email address');
    const domain = googleCfg().domain.trim().toLowerCase();
    if (domain && !email.endsWith('@' + domain)) throw bad(`Only @${domain} Google accounts are allowed`);
    try { db.prepare('INSERT INTO users(username, pass_hash, created_at) VALUES(?, ?, ?)').run(email, GOOGLE_PASS, Date.now()); }
    catch { throw bad('This handler already exists'); }
    db.audit(user, 'user_added', email, 'Google sign-in');
    return { ok: true };
  }
  throw bad('Type the Google email of the new handler');
});
route('DELETE', '/api/users/:id', ({ params, user }) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(params.id));
  if (!u) throw new HttpError(404, 'Not found');
  if (u.username.toLowerCase() === user.toLowerCase()) throw bad('You cannot delete yourself');
  db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
  db.prepare('DELETE FROM sessions WHERE username = ?').run(u.username);
  db.audit(user, 'user_removed', u.username);
  return { ok: true };
});

// ---- board enrollment (called by the setup wizard on the panel)
// A board joins with the handler PIN typed in the setup wizard (or, for older APKs, the code from the pendrive setup file).
// Only wrong attempts count towards the limit, so setting up many boards from the school's one public IP is fine.
const enrollFails = new Map();
function checkEnrollCode(req, body) {
  const ip = clientIp(req), now = Date.now();
  const f = enrollFails.get(ip);
  if (f && f.reset > now && f.n >= 15) throw new HttpError(429, 'Too many wrong PINs. Wait 15 minutes and try again.');
  const pinOk = body.pin != null && String(body.pin).trim() === db.getSetting('agent_pin');
  const codeOk = body.enrollCode && String(body.enrollCode).trim().toUpperCase() === db.getSetting('enroll_code');
  if (pinOk || codeOk) return;
  if (!f || f.reset < now) enrollFails.set(ip, { n: 1, reset: now + 15 * 60_000 }); else f.n++;
  if ((enrollFails.get(ip).n) === 5) db.audit('setup:' + ip, 'board_pin_wrong', '', '5 wrong handler PINs in the setup wizard');
  throw new HttpError(403, body.pin != null ? 'Handler PIN is wrong' : 'Enrollment code is not valid');
}
setInterval(() => { const now = Date.now(); for (const [k, v] of enrollFails) if (v.reset < now) enrollFails.delete(k); }, 60_000).unref();
const cleanBoardId = (v) => String(v || '').trim().replace(/\s+/g, '-').toUpperCase();
const BOARD_ID_RE = /^[A-Z0-9][A-Z0-9_.-]{1,39}$/;

route('POST', '/api/agent/setup-info', async ({ req }) => {
  checkEnrollCode(req, await readJson(req));
  const classes = db.prepare(`SELECT c.id, c.name, COALESCE(g.name, '') groupName FROM classes c LEFT JOIN class_groups g ON g.id = c.group_id`).all()
    .sort(byGroupThenName);
  return { classes, brands: getBrands(), serverTime: Date.now() };
}, { auth: 'none' });

route('POST', '/api/agent/check-id', async ({ req }) => {
  const body = await readJson(req);
  checkEnrollCode(req, body);
  const boardId = cleanBoardId(body.boardId);
  if (!BOARD_ID_RE.test(boardId)) return { valid: false, message: 'Use 2-40 letters, digits, - _ .' };
  const b = db.prepare('SELECT * FROM boards WHERE board_id = ?').get(boardId);
  if (!b) return { valid: true, available: true, boardId };
  const r = boardRow(b);
  return { valid: true, available: false, boardId, existing: { location: r.location, className: r.className, model: r.model, lastSeen: r.lastSeen, online: r.online } };
}, { auth: 'none' });

route('POST', '/api/agent/enroll', async ({ req }) => {
  const body = await readJson(req);
  checkEnrollCode(req, body);
  const boardId = cleanBoardId(body.boardId);
  if (!BOARD_ID_RE.test(boardId)) throw bad('Board ID: use 2-40 letters, digits, - _ .');
  const classId = body.classId ? Number(body.classId) : null;
  if (classId && !db.prepare('SELECT 1 FROM classes WHERE id = ?').get(classId)) throw bad('Unknown class');
  const location = String(body.location || '').trim().slice(0, 80);
  const brand = cleanBrand(body.brand);
  rememberBrand(brand);
  const i = body.info || {};
  const key = rand();
  const now = Date.now();
  const existing = db.prepare('SELECT * FROM boards WHERE board_id = ?').get(boardId);

  if (existing) {
    if (!body.replace) throw new HttpError(409, 'This Board ID is already registered');
    if (String(body.pin || '') !== db.getSetting('agent_pin')) {
      db.audit('setup:' + clientIp(req), 'board_replace_denied', boardId, 'wrong PIN');
      throw new HttpError(403, 'Handler PIN is wrong');
    }
    hub.disconnect(existing.uid, 'replaced');
    if (brand) db.prepare('UPDATE boards SET brand = ? WHERE uid = ?').run(brand, existing.uid);
    db.prepare(`UPDATE boards SET key_hash = ?, location = COALESCE(NULLIF(?, ''), location), class_id = COALESCE(?, class_id),
                manufacturer = ?, model = ?, android_version = ?, sdk = ?, agent_version = ?, last_seen = ? WHERE uid = ?`)
      .run(sha256(key), location, classId, i.manufacturer || null, i.model || null, i.androidVersion || null, Number(i.sdk) || null,
        i.agentVersion || null, now, existing.uid);
    db.prepare('DELETE FROM delivery WHERE board_uid = ?').run(existing.uid); // fresh device, will re-download
    db.audit('setup:' + clientIp(req), 'board_reenrolled', boardId, `${i.manufacturer || ''} ${i.model || ''}`);
    hub.broadcastAdmin({ t: 'boards_changed' });
    return { uid: existing.uid, key, boardId, pinHash: sha256(db.getSetting('agent_pin')) };
  }

  const uid = 'b_' + rand(12);
  db.prepare(`INSERT INTO boards(uid, board_id, location, class_id, key_hash, manufacturer, model, android_version, sdk, agent_version, enrolled_at, last_seen)
              VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(uid, boardId, location, classId, sha256(key), i.manufacturer || null, i.model || null, i.androidVersion || null,
      Number(i.sdk) || null, i.agentVersion || null, now, now);
  if (brand) db.prepare('UPDATE boards SET brand = ? WHERE uid = ?').run(brand, uid);
  db.audit('setup:' + clientIp(req), 'board_enrolled', boardId, `${brand || i.manufacturer || ''} ${i.model || ''} Android ${i.androidVersion || '?'}`);
  hub.broadcastAdmin({ t: 'boards_changed' });
  return { uid, key, boardId, pinHash: sha256(db.getSetting('agent_pin')) };
}, { auth: 'none' });

// Content download for boards (supports Range so interrupted downloads resume).
route('GET', '/api/agent/files/:id', ({ req, res, params, board }) => {
  const f = db.prepare('SELECT * FROM files WHERE id = ?').get(Number(params.id));
  if (!f) throw new HttpError(404, 'File not found');
  const allowed = effectiveContent(db, board).items.some((i) => i.fileId === f.id) ||
    !!db.prepare('SELECT 1 FROM teacher_files WHERE file_id = ?').get(f.id) || // teacher files open on any board
    !!db.prepare('SELECT 1 FROM releases WHERE file_id = ?').get(f.id) ||      // board app updates
    !!db.prepare(`SELECT 1 FROM commands WHERE board_uid = ? AND type = 'open_content' AND created_at > ? AND json_extract(payload, '$.fileId') = ?`)
      .get(board.uid, Date.now() - 86400_000, f.id);
  if (!allowed) throw new HttpError(403, 'File not assigned to this board');
  serveFile(req, res, path.join(FILES, String(f.id)), f.size, f.mime, f.name);
}, { auth: 'board', raw: true });

function serveFile(req, res, file, size, mime, name) {
  const headers = {
    'content-type': mime, 'accept-ranges': 'bytes', etag: `"${size}-${path.basename(file)}"`,
    'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
  };
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  if (m) {
    const start = Number(m[1]);
    const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (start >= size || start > end) { res.writeHead(416, { 'content-range': `bytes */${size}` }); return res.end(); }
    res.writeHead(206, { ...headers, 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${size}` });
    fs.createReadStream(file, { start, end }).pipe(res);
  } else {
    res.writeHead(200, { ...headers, 'content-length': size });
    fs.createReadStream(file).pipe(res);
  }
}

// ---- overview
route('GET', '/api/overview', () => {
  const now = Date.now();
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  const from = dayStart.getTime();
  const total = db.prepare('SELECT COUNT(*) n FROM boards').get().n;
  const topApps = db.prepare(`SELECT package, MAX(label) label, SUM(MIN(end_ts, ?) - MAX(start_ts, ?)) ms, COUNT(DISTINCT board_uid) boards
      FROM usage_sessions WHERE end_ts > ? AND start_ts < ? GROUP BY package ORDER BY ms DESC LIMIT 8`).all(now, from, from, now);
  const blockedToday = db.prepare(`SELECT COUNT(*) n FROM events WHERE type = 'blocked_site' AND ts >= ?`).get(from).n;
  const alerts = db.prepare(`SELECT e.ts, e.type, e.package, e.detail, b.board_id boardId, b.uid FROM events e JOIN boards b ON b.uid = e.board_uid
      WHERE e.type IN ('blocked_site','filter_off','filter_lockdown','filter_bypass_vpn','agent_tamper','usb_mounted','app_installed') ORDER BY e.ts DESC LIMIT 15`).all();
  const delivery = db.prepare(`SELECT state, COUNT(*) n FROM delivery GROUP BY state`).all();
  const filterOff = db.prepare('SELECT * FROM boards').all().map(boardRow)
    .filter((b) => b.online && b.status && b.status.filterActive === false).map((b) => ({ uid: b.uid, boardId: b.boardId }));
  return { total, online: hub.onlineCount(), topApps, blockedToday, alerts, delivery, filterOff,
    classes: db.prepare('SELECT COUNT(*) n FROM classes').get().n, app: appSummary(),
    brands: db.prepare(`SELECT COALESCE(NULLIF(brand, ''), '') brand, COUNT(*) n FROM boards GROUP BY 1 ORDER BY n DESC`).all() };
});

// ---- boards
route('GET', '/api/boards', () => db.prepare('SELECT * FROM boards ORDER BY board_id').all().map(boardRow));
route('GET', '/api/boards/:uid', ({ params }) => {
  const b = getBoard(params.uid);
  const policy = effectivePolicy(db, b);
  return { ...boardRow(b), policy: { block: policy.block.length, allow: policy.allow.length } };
});

route('PATCH', '/api/boards/:uid', async ({ req, params, user }) => {
  const b = getBoard(params.uid);
  const body = await readJson(req);
  const changes = [];
  if (body.boardId !== undefined) {
    const id = cleanBoardId(body.boardId);
    if (!BOARD_ID_RE.test(id)) throw bad('Board ID: use 2-40 letters, digits, - _ .');
    if (id !== b.board_id) {
      if (db.prepare('SELECT 1 FROM boards WHERE board_id = ? AND uid != ?').get(id, b.uid)) throw bad('Board ID already in use');
      db.prepare('UPDATE boards SET board_id = ? WHERE uid = ?').run(id, b.uid);
      changes.push(`board ID ${b.board_id} -> ${id}`);
    }
  }
  if (body.location !== undefined) {
    db.prepare('UPDATE boards SET location = ? WHERE uid = ?').run(String(body.location).slice(0, 80), b.uid);
    changes.push(`location "${body.location}"`);
  }
  if (body.brand !== undefined) {
    const br = cleanBrand(body.brand);
    if (br !== (b.brand || '')) {
      db.prepare('UPDATE boards SET brand = ? WHERE uid = ?').run(br || null, b.uid);
      rememberBrand(br);
      changes.push(`brand "${br || '—'}"`);
    }
  }
  if (body.classId !== undefined) {
    const cid = body.classId ? Number(body.classId) : null;
    if (cid && !db.prepare('SELECT 1 FROM classes WHERE id = ?').get(cid)) throw bad('Unknown class');
    if (cid !== b.class_id) {
      db.prepare('UPDATE boards SET class_id = ? WHERE uid = ?').run(cid, b.uid);
      changes.push(`class ${scopeName('class', b.class_id)} -> ${scopeName('class', cid)}`);
    }
  }
  if (changes.length) db.audit(user, 'board_updated', b.board_id, changes.join('; '));
  hub.syncBoard(b.uid);
  hub.broadcastAdmin({ t: 'boards_changed' });
  return boardRow(getBoard(b.uid));
});

route('DELETE', '/api/boards/:uid', ({ params, user }) => {
  const b = getBoard(params.uid);
  hub.disconnect(b.uid);
  db.prepare("DELETE FROM rules WHERE scope = 'board' AND scope_id = ?").run(b.uid);
  db.prepare("DELETE FROM assignments WHERE scope = 'board' AND scope_id = ?").run(b.uid);
  db.prepare('DELETE FROM boards WHERE uid = ?').run(b.uid);
  db.audit(user, 'board_removed', b.board_id, 'history deleted');
  hub.broadcastAdmin({ t: 'boards_changed' });
  return { ok: true };
});

route('GET', '/api/boards/:uid/usage', ({ params, query }) => {
  const b = getBoard(params.uid);
  const { from, to } = range(query);
  const apps = db.prepare(`SELECT package, MAX(label) label, SUM(MIN(end_ts, ?) - MAX(start_ts, ?)) ms, COUNT(*) sessions
      FROM usage_sessions WHERE board_uid = ? AND end_ts > ? AND start_ts < ? GROUP BY package ORDER BY ms DESC`).all(to, from, b.uid, from, to);
  const sessions = db.prepare(`SELECT s.package, s.label, s.start_ts start, s.end_ts end, c.name className FROM usage_sessions s
      LEFT JOIN classes c ON c.id = s.class_id WHERE s.board_uid = ? AND s.end_ts > ? AND s.start_ts < ? ORDER BY s.start_ts DESC LIMIT 1000`).all(b.uid, from, to);
  return { from, to, apps, sessions };
});

route('GET', '/api/boards/:uid/events', ({ params, query }) => eventsQuery({ ...Object.fromEntries(query), uid: getBoard(params.uid).uid }));

route('GET', '/api/boards/:uid/commands', ({ params }) =>
  db.prepare('SELECT id, type, payload, status, result, created_at createdAt, done_at doneAt, created_by createdBy FROM commands WHERE board_uid = ? ORDER BY id DESC LIMIT 50').all(getBoard(params.uid).uid));

function eventsQuery(q) {
  const where = ['e.ts >= ?', 'e.ts < ?'];
  const to = Number(q.to) || Date.now();
  const from = Number(q.from) || to - 7 * 86400_000;
  const args = [from, to];
  if (q.uid) { where.push('e.board_uid = ?'); args.push(q.uid); }
  if (q.classId) { where.push('e.class_id = ?'); args.push(Number(q.classId)); }
  if (q.type) {
    const types = String(q.type).split(',').filter(Boolean);
    where.push(`e.type IN (${types.map(() => '?').join(',')})`); args.push(...types);
  }
  if (q.q) { where.push('(e.detail LIKE ? OR e.package LIKE ?)'); args.push(`%${q.q}%`, `%${q.q}%`); }
  const limit = Math.min(Number(q.limit) || 300, 5000);
  return db.prepare(`SELECT e.ts, e.type, e.package, e.detail, b.board_id boardId, b.uid, c.name className FROM events e
      JOIN boards b ON b.uid = e.board_uid LEFT JOIN classes c ON c.id = e.class_id
      WHERE ${where.join(' AND ')} ORDER BY e.ts DESC LIMIT ${limit}`).all(...args);
}
route('GET', '/api/events', ({ query }) => eventsQuery(Object.fromEntries(query)));

route('GET', '/api/usage/summary', ({ query }) => {
  const { from, to } = range(query, 7);
  const classId = query.get('classId');
  const cond = classId ? 'AND s.class_id = ?' : '';
  const args = classId ? [Number(classId)] : [];
  const apps = db.prepare(`SELECT s.package, MAX(s.label) label, SUM(MIN(s.end_ts, ?) - MAX(s.start_ts, ?)) ms, COUNT(DISTINCT s.board_uid) boards
      FROM usage_sessions s WHERE s.end_ts > ? AND s.start_ts < ? ${cond} GROUP BY s.package ORDER BY ms DESC LIMIT 50`).all(to, from, from, to, ...args);
  const boards = db.prepare(`SELECT b.uid, b.board_id boardId, SUM(MIN(s.end_ts, ?) - MAX(s.start_ts, ?)) ms
      FROM usage_sessions s JOIN boards b ON b.uid = s.board_uid WHERE s.end_ts > ? AND s.start_ts < ? ${cond}
      GROUP BY b.uid ORDER BY ms DESC`).all(to, from, from, to, ...args);
  return { from, to, apps, boards };
});

// ---- classes
const byName = (a, b) => a.localeCompare(b, undefined, { numeric: true });
/** Grouped sections first (by group, then section), sections without a group last. */
const byGroupThenName = (a, b) => (!a.groupName - !b.groupName) || byName(a.groupName, b.groupName) || byName(a.name, b.name);
route('GET', '/api/classes', () => db.prepare(`SELECT c.id, c.name, c.description, c.group_id groupId, COALESCE(g.name, '') groupName, COUNT(b.uid) boards
    FROM classes c LEFT JOIN class_groups g ON g.id = c.group_id LEFT JOIN boards b ON b.class_id = c.id GROUP BY c.id`).all()
  .sort(byGroupThenName));
route('POST', '/api/classes', async ({ req, user }) => {
  const { name, description, groupId } = await readJson(req);
  const n = String(name || '').trim().slice(0, 40);
  if (!n) throw bad('Class name is required');
  // groupId: a group id, null for "no group", or left out to group automatically by name ("10-A" → "Class 10").
  let gid = groupId === undefined ? groupIdFor(n) : groupId ? Number(groupId) : null;
  if (gid && !db.prepare('SELECT 1 FROM class_groups WHERE id = ?').get(gid)) throw bad('Unknown group');
  try { db.prepare('INSERT INTO classes(name, description, group_id, created_at) VALUES(?, ?, ?, ?)').run(n, String(description || ''), gid, Date.now()); }
  catch { throw bad(`A class named ${n} already exists`); }
  db.audit(user, 'class_created', n, gid ? 'in ' + scopeName('group', gid) : '');
  return { ok: true };
});
route('PATCH', '/api/classes/:id', async ({ req, params, user }) => {
  const c = db.prepare('SELECT * FROM classes WHERE id = ?').get(Number(params.id));
  if (!c) throw new HttpError(404, 'Not found');
  const { name, description, groupId } = await readJson(req);
  const n = name !== undefined ? String(name).trim().slice(0, 40) : c.name;
  if (!n) throw bad('Class name is required');
  const gid = groupId === undefined ? c.group_id : groupId ? Number(groupId) : null;
  if (gid && !db.prepare('SELECT 1 FROM class_groups WHERE id = ?').get(gid)) throw bad('Unknown group');
  try { db.prepare('UPDATE classes SET name = ?, description = ?, group_id = ? WHERE id = ?').run(n, description ?? c.description, gid, c.id); }
  catch { throw bad('A class with this name already exists'); }
  const what = [n !== c.name ? `renamed to ${n}` : '', gid !== c.group_id ? `moved to ${gid ? scopeName('group', gid) : 'no group'}` : ''].filter(Boolean).join(', ');
  db.audit(user, 'class_updated', c.name, what);
  for (const b of boardsInScope(db, 'class', c.id)) hub.syncBoard(b.uid);
  return { ok: true };
});
route('DELETE', '/api/classes/:id', ({ params, user }) => {
  const c = db.prepare('SELECT * FROM classes WHERE id = ?').get(Number(params.id));
  if (!c) throw new HttpError(404, 'Not found');
  const members = boardsInScope(db, 'class', c.id);
  db.prepare("DELETE FROM rules WHERE scope = 'class' AND scope_id = ?").run(String(c.id));
  db.prepare("DELETE FROM assignments WHERE scope = 'class' AND scope_id = ?").run(String(c.id));
  db.prepare('DELETE FROM classes WHERE id = ?').run(c.id);
  db.audit(user, 'class_deleted', c.name, `${members.length} boards now unassigned`);
  for (const b of members) hub.syncBoard(b.uid);
  return { ok: true };
});

// ---- groups (e.g. "Class 10" holding sections 10-A … 10-D)
route('GET', '/api/groups', () => db.prepare(`SELECT g.id, g.name, COUNT(DISTINCT c.id) sections, COUNT(b.uid) boards FROM class_groups g
    LEFT JOIN classes c ON c.group_id = g.id LEFT JOIN boards b ON b.class_id = c.id GROUP BY g.id`).all().sort((a, b) => byName(a.name, b.name)));
route('POST', '/api/groups', async ({ req, user }) => {
  const n = String((await readJson(req)).name || '').trim().slice(0, 40);
  if (!n) throw bad('Group name is required');
  try { db.prepare('INSERT INTO class_groups(name, created_at) VALUES(?, ?)').run(n, Date.now()); }
  catch { throw bad(`A group named ${n} already exists`); }
  db.audit(user, 'group_created', n);
  return { id: db.prepare('SELECT id FROM class_groups WHERE name = ?').get(n).id };
});
route('PATCH', '/api/groups/:id', async ({ req, params, user }) => {
  const g = db.prepare('SELECT * FROM class_groups WHERE id = ?').get(Number(params.id));
  if (!g) throw new HttpError(404, 'Not found');
  const n = String((await readJson(req)).name || '').trim().slice(0, 40);
  if (!n) throw bad('Group name is required');
  try { db.prepare('UPDATE class_groups SET name = ? WHERE id = ?').run(n, g.id); }
  catch { throw bad(`A group named ${n} already exists`); }
  db.audit(user, 'group_updated', g.name, `renamed to ${n}`);
  return { ok: true };
});
route('DELETE', '/api/groups/:id', ({ params, user }) => {
  const g = db.prepare('SELECT * FROM class_groups WHERE id = ?').get(Number(params.id));
  if (!g) throw new HttpError(404, 'Not found');
  const members = boardsInScope(db, 'group', g.id);
  db.prepare("DELETE FROM rules WHERE scope = 'group' AND scope_id = ?").run(String(g.id));
  db.prepare("DELETE FROM assignments WHERE scope = 'group' AND scope_id = ?").run(String(g.id));
  db.prepare('UPDATE classes SET group_id = NULL WHERE group_id = ?').run(g.id);
  db.prepare('DELETE FROM class_groups WHERE id = ?').run(g.id);
  db.audit(user, 'group_deleted', g.name, 'its sections are kept, now without a group');
  for (const b of members) hub.syncBoard(b.uid);
  return { ok: true };
});

// Year-end: move many boards at once.
route('POST', '/api/classes/reassign', async ({ req, user }) => {
  const { moves } = await readJson(req);
  if (!Array.isArray(moves)) throw bad('moves[] required');
  const done = [];
  db.tx(() => {
    for (const m of moves) {
      const b = stmtBoard.get(String(m.uid));
      if (!b) continue;
      const cid = m.classId ? Number(m.classId) : null;
      if (cid && !db.prepare('SELECT 1 FROM classes WHERE id = ?').get(cid)) throw bad('Unknown class');
      if (cid === b.class_id) continue;
      db.prepare('UPDATE boards SET class_id = ? WHERE uid = ?').run(cid, b.uid);
      done.push(`${b.board_id}: ${scopeName('class', b.class_id)} -> ${scopeName('class', cid)}`);
    }
  });
  if (done.length) db.audit(user, 'boards_reassigned', `${done.length} boards`, done.join('; '));
  hub.syncAll();
  hub.broadcastAdmin({ t: 'boards_changed' });
  return { moved: done.length };
});

// ---- website rules
route('GET', '/api/rules', ({ query }) => {
  const scope = query.get('scope');
  const where = scope ? 'WHERE r.scope = ? AND r.scope_id = ?' : '';
  const args = scope ? [scope, query.get('scopeId') || ''] : [];
  return db.prepare(`SELECT r.id, r.scope, r.scope_id scopeId, r.domain, r.action, r.note, r.created_at createdAt, r.created_by createdBy
      FROM rules r ${where} ORDER BY r.scope, r.domain`).all(...args)
    .map((r) => ({ ...r, scopeName: scopeName(r.scope, r.scopeId) }));
});
route('GET', '/api/rules/presets', () => PRESETS);

route('POST', '/api/rules', async ({ req, user }) => {
  const body = await readJson(req);
  const scope = body.scope;
  if (!['global', 'group', 'class', 'board'].includes(scope)) throw bad('Invalid scope');
  let scopeId = '';
  if (scope === 'group') { scopeId = String(Number(body.scopeId)); if (!db.prepare('SELECT 1 FROM class_groups WHERE id = ?').get(Number(scopeId))) throw bad('Unknown group'); }
  if (scope === 'class') { scopeId = String(Number(body.scopeId)); if (!db.prepare('SELECT 1 FROM classes WHERE id = ?').get(Number(scopeId))) throw bad('Unknown class'); }
  if (scope === 'board') { scopeId = getBoard(String(body.scopeId)).uid; }
  const action = body.action === 'allow' ? 'allow' : 'block';
  const list = Array.isArray(body.domains) ? body.domains : String(body.domains || '').split(/[\s,;]+/);
  const added = [];
  const invalid = [];
  const ins = db.prepare(`INSERT INTO rules(scope, scope_id, domain, action, note, created_at, created_by) VALUES(?, ?, ?, ?, ?, ?, ?)
                          ON CONFLICT(scope, scope_id, domain) DO UPDATE SET action = excluded.action, note = excluded.note`);
  db.tx(() => {
    for (const raw of list) {
      if (!String(raw).trim()) continue;
      const d = normalizeDomain(raw);
      if (!d) { invalid.push(raw); continue; }
      ins.run(scope, scopeId, d, action, String(body.note || '').slice(0, 100), Date.now(), user);
      added.push(d);
    }
  });
  if (added.length) db.audit(user, action === 'allow' ? 'sites_allowed' : 'sites_blocked', scopeName(scope, scopeId), added.join(', '));
  hub.syncAll();
  return { added, invalid };
});

route('DELETE', '/api/rules/:id', ({ params, user }) => {
  const r = db.prepare('SELECT * FROM rules WHERE id = ?').get(Number(params.id));
  if (!r) throw new HttpError(404, 'Not found');
  db.prepare('DELETE FROM rules WHERE id = ?').run(r.id);
  db.audit(user, r.action === 'allow' ? 'allow_rule_removed' : 'block_rule_removed', scopeName(r.scope, r.scope_id), r.domain);
  hub.syncAll();
  return { ok: true };
});

// What a specific board enforces right now (for the board page).
route('GET', '/api/boards/:uid/policy', ({ params }) => {
  const b = getBoard(params.uid);
  const p = effectivePolicy(db, b);
  return { block: p.block, allow: p.allow };
});

// ---- content library
route('GET', '/api/files', () => db.prepare(`SELECT f.id, f.name, f.size, f.mime, f.sha256, f.uploaded_at uploadedAt, f.uploaded_by uploadedBy,
    (SELECT COUNT(*) FROM assignments a WHERE a.file_id = f.id) assignments FROM files f
    WHERE f.id NOT IN (SELECT file_id FROM teacher_files) AND f.id NOT IN (SELECT file_id FROM releases) ORDER BY f.id DESC`).all());

// Upload: raw request body = file bytes, ?name=filename. Streamed to disk (no memory blowup for videos).
/** Stream a request body to disk, checksum it and add it to the files table. */
async function receiveFile(req, name, max, by) {
  const len = Number(req.headers['content-length'] || 0);
  if (len > max) throw new HttpError(413, `File too large (max ${Math.round(max / 1048576)} MB)`);
  const tmp = path.join(FILES, `upload-${rand(8)}.tmp`);
  const hash = crypto.createHash('sha256');
  let size = 0;
  const out = fs.createWriteStream(tmp);
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > max) throw new HttpError(413, `File too large (max ${Math.round(max / 1048576)} MB)`);
      hash.update(chunk);
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
    }
    await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
    if (!size) throw bad('Empty file');
  } catch (e) {
    out.destroy();
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  const digest = hash.digest('hex');
  const r = db.prepare('INSERT INTO files(name, size, sha256, mime, uploaded_at, uploaded_by) VALUES(?, ?, ?, ?, ?, ?)')
    .run(name, size, digest, mimeOf(name), Date.now(), by);
  const id = Number(r.lastInsertRowid);
  fs.renameSync(tmp, path.join(FILES, String(id)));
  return { id, name, size, sha256: digest, mime: mimeOf(name) };
}

route('PUT', '/api/files', async ({ req, query, user }) => {
  const f = await receiveFile(req, cleanFileName(query.get('name')), MAX_UPLOAD, user);
  db.audit(user, 'file_uploaded', f.name, `${(f.size / 1048576).toFixed(1)} MB`);
  return { id: f.id, name: f.name, size: f.size };
}, { raw: true });

route('GET', '/api/files/:id/download', ({ req, res, params }) => {
  const f = db.prepare('SELECT * FROM files WHERE id = ?').get(Number(params.id));
  if (!f) throw new HttpError(404, 'File not found');
  serveFile(req, res, path.join(FILES, String(f.id)), f.size, f.mime, f.name);
}, { raw: true });

route('DELETE', '/api/files/:id', ({ params, user }) => {
  const f = db.prepare('SELECT * FROM files WHERE id = ?').get(Number(params.id));
  if (!f) throw new HttpError(404, 'Not found');
  db.prepare('DELETE FROM files WHERE id = ?').run(f.id); // cascades to assignments -> boards delete their copy
  fs.rmSync(path.join(FILES, String(f.id)), { force: true });
  db.audit(user, 'file_deleted', f.name, 'removed from library and all boards');
  hub.syncAll();
  return { ok: true };
});

// ---- assignments (send files to boards)
route('GET', '/api/assignments', () => {
  const rows = db.prepare(`SELECT a.id, a.scope, a.scope_id scopeId, a.folder, a.open_on_arrival openOnArrival, a.created_at createdAt,
      a.created_by createdBy, f.id fileId, f.name, f.size FROM assignments a JOIN files f ON f.id = a.file_id ORDER BY a.id DESC`).all();
  const dstmt = db.prepare('SELECT state, COUNT(*) n FROM delivery WHERE assignment_id = ? GROUP BY state');
  return rows.map((a) => {
    const targets = boardsInScope(db, a.scope, a.scopeId).length;
    const counts = Object.fromEntries(dstmt.all(a.id).map((r) => [r.state, r.n]));
    return { ...a, openOnArrival: !!a.openOnArrival, scopeName: scopeName(a.scope, a.scopeId), targets, counts };
  });
});

route('GET', '/api/assignments/:id/status', ({ params }) => {
  const a = db.prepare('SELECT * FROM assignments WHERE id = ?').get(Number(params.id));
  if (!a) throw new HttpError(404, 'Not found');
  const st = new Map(db.prepare('SELECT * FROM delivery WHERE assignment_id = ?').all(a.id).map((d) => [d.board_uid, d]));
  return boardsInScope(db, a.scope, a.scope_id).map((b) => {
    const d = st.get(b.uid);
    return { uid: b.uid, boardId: b.board_id, online: hub.isOnline(b.uid), state: d?.state || 'queued', progress: d?.progress || 0, error: d?.error || null, updatedAt: d?.updated_at || null };
  });
});

/** Delete stored files that nothing uses any more (no class has them, not a teacher upload, not an app release). */
function pruneFiles(ids) {
  const unused = db.prepare(`SELECT id FROM files f WHERE id = ? AND NOT EXISTS (SELECT 1 FROM assignments a WHERE a.file_id = f.id)
    AND NOT EXISTS (SELECT 1 FROM teacher_files t WHERE t.file_id = f.id) AND NOT EXISTS (SELECT 1 FROM releases r WHERE r.file_id = f.id)`);
  for (const id of ids) {
    if (!unused.get(id)) continue;
    db.prepare('DELETE FROM files WHERE id = ?').run(id);
    fs.rmSync(path.join(FILES, String(id)), { force: true });
  }
}
/** Files uploaded but never sent anywhere (e.g. the browser closed mid-way) are cleaned up after a day. */
function pruneStaleUploads() {
  const ids = db.prepare(`SELECT id FROM files f WHERE uploaded_at < ? AND NOT EXISTS (SELECT 1 FROM assignments a WHERE a.file_id = f.id)
    AND NOT EXISTS (SELECT 1 FROM teacher_files t WHERE t.file_id = f.id) AND NOT EXISTS (SELECT 1 FROM releases r WHERE r.file_id = f.id)`).all(Date.now() - 86_400_000);
  pruneFiles(ids.map((r) => r.id));
}
setInterval(pruneStaleUploads, 3_600_000).unref();

const subjectById = (id) => {
  const sub = db.prepare('SELECT * FROM subjects WHERE id = ?').get(Number(id));
  if (!sub) throw bad('Unknown subject');
  return sub;
};
/** Targets must be inside the subject's group (the group itself or its sections), or the subject's own section. */
function checkTargetsForSubject(sub, scopes) {
  for (const sc of scopes) {
    const ok = sub.group_id
      ? (sc.scope === 'group' && Number(sc.scopeId) === sub.group_id) ||
        (sc.scope === 'class' && db.prepare('SELECT group_id FROM classes WHERE id = ?').get(Number(sc.scopeId))?.group_id === sub.group_id)
      : sc.scope === 'class' && Number(sc.scopeId) === sub.class_id;
    if (!ok) throw bad(`"${sub.name}" doesn't belong to ${scopeName(sc.scope, sc.scopeId)}. Choose sections of one group, then its subject.`);
  }
}

route('POST', '/api/assignments', async ({ req, user }) => {
  const body = await readJson(req);
  const ids = (Array.isArray(body.fileIds) ? body.fileIds : [body.fileId]).map(Number).filter(Boolean);
  if (!ids.length) throw bad('Choose a file');
  const scopes = targetsToScopes(body.targets);
  const sub = subjectById(body.subjectId);
  checkTargetsForSubject(sub, scopes);
  const folderId = body.folderId ? Number(body.folderId) : null;
  if (folderId && !db.prepare('SELECT 1 FROM subject_folders WHERE id = ? AND subject_id = ?').get(folderId, sub.id)) throw bad('That folder is not in this subject');
  const where = contentPath(db, sub.id, folderId);
  const created = [];
  db.tx(() => {
    for (const fid of ids) {
      const f = db.prepare('SELECT * FROM files WHERE id = ?').get(fid);
      if (!f) throw bad('Unknown file');
      for (const sc of scopes) {
        const dup = db.prepare('SELECT id FROM assignments WHERE file_id = ? AND scope = ? AND scope_id = ? AND subject_id = ? AND folder_id IS ?').get(fid, sc.scope, sc.scopeId, sub.id, folderId);
        if (dup) continue;
        const r = db.prepare('INSERT INTO assignments(file_id, scope, scope_id, folder, subject_id, folder_id, open_on_arrival, created_at, created_by) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(fid, sc.scope, sc.scopeId, where, sub.id, folderId, body.openOnArrival ? 1 : 0, Date.now(), user);
        created.push(Number(r.lastInsertRowid));
        db.audit(user, 'content_sent', f.name, `${scopeName(sc.scope, sc.scopeId)} / ${where}${body.openOnArrival ? ' (open on arrival)' : ''}`);
      }
    }
  });
  hub.syncAll();
  return { created };
});

route('DELETE', '/api/assignments/:id', ({ params, user }) => {
  const a = db.prepare('SELECT a.*, f.name FROM assignments a JOIN files f ON f.id = a.file_id WHERE a.id = ?').get(Number(params.id));
  if (!a) throw new HttpError(404, 'Not found');
  db.prepare('DELETE FROM assignments WHERE id = ?').run(a.id);
  db.audit(user, 'content_removed', a.name, `${scopeName(a.scope, a.scope_id)}${a.folder ? ' / ' + a.folder : ''}`);
  pruneFiles([a.file_id]);
  hub.syncAll();
  return { ok: true };
});

// ---- subjects (group master list + per-section mapping) and their folders
const cleanName = (v) => String(v || '').trim().replace(/[\\/]+/g, '-').replace(/\s+/g, ' ').slice(0, 60);
function subjectOwner(q) {
  if (q.groupId) {
    const g = db.prepare('SELECT * FROM class_groups WHERE id = ?').get(Number(q.groupId));
    if (!g) throw bad('Unknown group');
    return { type: 'group', id: g.id, name: g.name, col: 'group_id' };
  }
  const c = db.prepare('SELECT * FROM classes WHERE id = ?').get(Number(q.classId));
  if (!c) throw bad('Unknown section');
  if (c.group_id) return subjectOwner({ groupId: c.group_id });
  return { type: 'class', id: c.id, name: c.name, col: 'class_id' };
}
function filesBySubject(subjectIds) {
  const st = db.prepare('SELECT COUNT(DISTINCT file_id) n FROM assignments WHERE subject_id = ?');
  return Object.fromEntries(subjectIds.map((id) => [id, st.get(id).n]));
}
route('GET', '/api/subjects', ({ query }) => {
  const o = subjectOwner({ groupId: query.get('groupId'), classId: query.get('classId') });
  const subjects = db.prepare(`SELECT id, name FROM subjects WHERE ${o.col} = ?`).all(o.id).sort((a, b) => byName(a.name, b.name));
  const counts = filesBySubject(subjects.map((x) => x.id));
  const sections = o.type === 'group'
    ? db.prepare('SELECT id, name FROM classes WHERE group_id = ?').all(o.id).sort((a, b) => byName(a.name, b.name))
      .map((c) => ({ ...c, off: db.prepare('SELECT subject_id FROM subject_off WHERE class_id = ?').all(c.id).map((r) => r.subject_id) }))
    : [{ id: o.id, name: o.name, off: [] }];
  const folders = db.prepare(`SELECT f.id, f.subject_id subjectId, f.parent_id parentId, f.name FROM subject_folders f JOIN subjects s ON s.id = f.subject_id WHERE s.${o.col} = ?`).all(o.id)
    .sort((a, b) => byName(a.name, b.name));
  return { owner: { type: o.type, id: o.id, name: o.name }, subjects: subjects.map((x) => ({ ...x, files: counts[x.id] })), sections, folders };
});
route('GET', '/api/subjects/names', () => db.prepare('SELECT DISTINCT name FROM subjects').all().map((r) => r.name).sort(byName));
route('POST', '/api/subjects', async ({ req, user }) => {
  const body = await readJson(req);
  const o = subjectOwner(body);
  const names = (Array.isArray(body.names) ? body.names : String(body.name || '').split(',')).map(cleanName).filter(Boolean);
  if (!names.length) throw bad('Type a subject name');
  const added = [];
  for (const n of names) {
    if (db.prepare(`SELECT 1 FROM subjects WHERE ${o.col} = ? AND name = ? COLLATE NOCASE`).get(o.id, n)) continue;
    db.prepare(`INSERT INTO subjects(${o.col}, name, created_at) VALUES(?, ?, ?)`).run(o.id, n, Date.now());
    added.push(n);
  }
  if (!added.length) throw bad('Already in the list');
  db.audit(user, 'subject_added', o.name, added.join(', '));
  hub.syncAll();
  return { added };
});
route('PATCH', '/api/subjects/:id', async ({ req, params, user }) => {
  const sub = subjectById(params.id);
  const n = cleanName((await readJson(req)).name);
  if (!n) throw bad('Type a subject name');
  const col = sub.group_id ? 'group_id' : 'class_id';
  if (db.prepare(`SELECT 1 FROM subjects WHERE ${col} = ? AND name = ? COLLATE NOCASE AND id != ?`).get(sub[col], n, sub.id)) throw bad('Another subject has this name');
  db.prepare('UPDATE subjects SET name = ? WHERE id = ?').run(n, sub.id);
  db.prepare('UPDATE assignments SET folder = ? WHERE subject_id = ? AND folder_id IS NULL').run(n, sub.id);
  db.audit(user, 'subject_renamed', sub.name, `renamed to ${n}`);
  hub.syncAll();
  return { ok: true };
});
route('DELETE', '/api/subjects/:id', ({ params, user }) => {
  const sub = subjectById(params.id);
  const fileIds = db.prepare('SELECT DISTINCT file_id FROM assignments WHERE subject_id = ?').all(sub.id).map((r) => r.file_id);
  db.prepare('DELETE FROM subjects WHERE id = ?').run(sub.id); // cascades: folders, mapping, its content on the boards
  db.audit(user, 'subject_deleted', sub.name, `${fileIds.length} file(s) removed from the boards`);
  pruneFiles(fileIds);
  hub.syncAll();
  return { ok: true };
});
// Save which subjects a section has (the rest of its group's list is un-mapped there).
route('PUT', '/api/classes/:id/subjects', async ({ req, params, user }) => {
  const c = db.prepare('SELECT * FROM classes WHERE id = ?').get(Number(params.id));
  if (!c) throw new HttpError(404, 'Not found');
  if (!c.group_id) throw bad('This section has no group: all its subjects are its own');
  const mapped = new Set(((await readJson(req)).mapped || []).map(Number));
  const all = db.prepare('SELECT id, name FROM subjects WHERE group_id = ?').all(c.group_id);
  db.tx(() => {
    db.prepare('DELETE FROM subject_off WHERE class_id = ?').run(c.id);
    for (const x of all) if (!mapped.has(x.id)) db.prepare('INSERT INTO subject_off(class_id, subject_id) VALUES(?, ?)').run(c.id, x.id);
  });
  const off = all.filter((x) => !mapped.has(x.id)).map((x) => x.name);
  db.audit(user, 'subjects_mapped', c.name, off.length ? `not taught: ${off.join(', ')}` : 'all subjects');
  for (const b of boardsInScope(db, 'class', c.id)) hub.syncBoard(b.uid);
  return { ok: true };
});
route('POST', '/api/folders', async ({ req, user }) => {
  const body = await readJson(req);
  const sub = subjectById(body.subjectId);
  const parentId = body.parentId ? Number(body.parentId) : null;
  if (parentId && !db.prepare('SELECT 1 FROM subject_folders WHERE id = ? AND subject_id = ?').get(parentId, sub.id)) throw bad('Unknown parent folder');
  const n = cleanName(body.name);
  if (!n) throw bad('Type a folder name');
  if (db.prepare('SELECT 1 FROM subject_folders WHERE subject_id = ? AND parent_id IS ? AND name = ? COLLATE NOCASE').get(sub.id, parentId, n)) throw bad('A folder with this name is already there');
  const r = db.prepare('INSERT INTO subject_folders(subject_id, parent_id, name, created_at) VALUES(?, ?, ?, ?)').run(sub.id, parentId, n, Date.now());
  db.audit(user, 'folder_created', contentPath(db, sub.id, Number(r.lastInsertRowid)));
  hub.syncAll();
  return { id: Number(r.lastInsertRowid) };
});
route('PATCH', '/api/folders/:id', async ({ req, params, user }) => {
  const f = db.prepare('SELECT * FROM subject_folders WHERE id = ?').get(Number(params.id));
  if (!f) throw new HttpError(404, 'Not found');
  const n = cleanName((await readJson(req)).name);
  if (!n) throw bad('Type a folder name');
  if (db.prepare('SELECT 1 FROM subject_folders WHERE subject_id = ? AND parent_id IS ? AND name = ? COLLATE NOCASE AND id != ?').get(f.subject_id, f.parent_id, n, f.id)) throw bad('A folder with this name is already there');
  const before = contentPath(db, f.subject_id, f.id);
  db.prepare('UPDATE subject_folders SET name = ? WHERE id = ?').run(n, f.id);
  for (const a of db.prepare('SELECT id, folder_id FROM assignments WHERE subject_id = ? AND folder_id IS NOT NULL').all(f.subject_id))
    db.prepare('UPDATE assignments SET folder = ? WHERE id = ?').run(contentPath(db, f.subject_id, a.folder_id), a.id);
  db.audit(user, 'folder_renamed', before, `renamed to ${n}`);
  hub.syncAll();
  return { ok: true };
});
route('DELETE', '/api/folders/:id', ({ params, user }) => {
  const f = db.prepare('SELECT * FROM subject_folders WHERE id = ?').get(Number(params.id));
  if (!f) throw new HttpError(404, 'Not found');
  const where = contentPath(db, f.subject_id, f.id);
  const fileIds = db.prepare('SELECT DISTINCT file_id FROM assignments WHERE subject_id = ? AND (folder = ? OR substr(folder, 1, ?) = ?)').all(f.subject_id, where, where.length + 1, where + '/').map((r) => r.file_id);
  db.prepare('DELETE FROM subject_folders WHERE id = ?').run(f.id); // cascades to sub-folders and their content
  db.audit(user, 'folder_deleted', where, `${fileIds.length} file(s) removed from the boards`);
  pruneFiles(fileIds);
  hub.syncAll();
  return { ok: true };
});

// ---- content browser: what a class / section / board has, laid out like the teacher sees it
function deliveryFor(assignmentId, boards) {
  const st = new Map(db.prepare('SELECT board_uid, state FROM delivery WHERE assignment_id = ?').all(assignmentId).map((d) => [d.board_uid, d.state]));
  const ready = boards.filter((b) => st.get(b.uid) === 'ready').length;
  const failed = boards.filter((b) => st.get(b.uid) === 'failed').length;
  return { boards: boards.length, ready, failed };
}
route('GET', '/api/content/tree', ({ query }) => {
  const groupId = query.get('groupId'), classId = query.get('classId');
  const o = subjectOwner({ groupId, classId });
  const section = classId ? db.prepare('SELECT * FROM classes WHERE id = ?').get(Number(classId)) : null;
  const boards = section ? boardsInScope(db, 'class', section.id) : o.type === 'group' ? boardsInScope(db, 'group', o.id) : boardsInScope(db, 'class', o.id);
  const subjects = section ? sectionSubjects(db, section.id) : db.prepare(`SELECT * FROM subjects WHERE ${o.col} = ?`).all(o.id).sort((a, b) => byName(a.name, b.name));
  const rows = db.prepare(`SELECT a.id, a.scope, a.scope_id scopeId, a.subject_id subjectId, a.folder_id folderId, a.created_at createdAt, a.created_by createdBy,
      f.id fileId, f.name, f.size, f.mime FROM assignments a JOIN files f ON f.id = a.file_id WHERE a.subject_id = ? ORDER BY a.id DESC`);
  const reaches = (a) => !section || a.scope === 'group' || (a.scope === 'class' && Number(a.scopeId) === section.id);
  return {
    owner: { type: o.type, id: o.id, name: o.name }, section: section ? { id: section.id, name: section.name } : null, boards: boards.length,
    subjects: subjects.map((sub) => ({
      id: sub.id, name: sub.name,
      folders: db.prepare('SELECT id, parent_id parentId, name FROM subject_folders WHERE subject_id = ?').all(sub.id).sort((a, b) => byName(a.name, b.name)),
      files: rows.all(sub.id).filter(reaches).map((a) => {
        const targets = section ? boards : boardsInScope(db, a.scope, a.scopeId);
        return { ...a, scopeName: scopeName(a.scope, a.scopeId), delivery: deliveryFor(a.id, targets) };
      }),
    })),
  };
});
// Everything on one board: school content by subject (with its state there) plus the teachers' folders.
route('GET', '/api/boards/:uid/content', ({ params }) => {
  const b = getBoard(params.uid);
  const c = effectiveContent(db, b);
  const st = new Map(db.prepare('SELECT assignment_id, state, progress, error FROM delivery WHERE board_uid = ?').all(b.uid).map((d) => [d.assignment_id, d]));
  const teachers = db.prepare('SELECT id, name FROM teachers ORDER BY name COLLATE NOCASE').all()
    .map((t) => ({ ...t, files: teacherFilesStmt().all(t.id) })).filter((t) => t.files.length);
  return {
    online: hub.isOnline(b.uid), dirs: c.dirs,
    items: c.items.map((i) => ({ assignmentId: i.assignmentId, fileId: i.fileId, name: i.name, size: i.size, mime: i.mime, folder: i.folder, assignedAt: i.assignedAt,
      state: st.get(i.assignmentId)?.state || 'queued', progress: st.get(i.assignmentId)?.progress || 0, error: st.get(i.assignmentId)?.error || null })),
    teachers,
  };
});

// ---- commands (open now, message, launch app, reboot...)
route('POST', '/api/commands', async ({ req, user }) => {
  const body = await readJson(req);
  const spec = COMMANDS[body.type];
  if (!spec) throw bad('Unknown command');
  const payload = body.payload || {};
  if (body.type === 'message' && !String(payload.text || '').trim()) throw bad('Message text is required');
  if ((body.type === 'launch_app' || body.type === 'close_app') && !/^[\w.]+$/.test(payload.package || '')) throw bad('Package name is required');
  if (body.type === 'open_content') {
    const f = db.prepare('SELECT * FROM files WHERE id = ?').get(Number(payload.fileId));
    if (!f) throw bad('Choose a file');
    Object.assign(payload, { fileId: f.id, name: f.name, size: f.size, sha256: f.sha256, mime: f.mime });
  }
  const boards = new Map();
  for (const sc of targetsToScopes(body.targets)) for (const b of boardsInScope(db, sc.scope, sc.scopeId)) boards.set(b.uid, b);
  if (!boards.size) throw bad('No boards in the selected target');
  const now = Date.now();
  const ins = db.prepare('INSERT INTO commands(board_uid, type, payload, created_at, expires_at, created_by) VALUES(?, ?, ?, ?, ?, ?)');
  db.tx(() => { for (const uid of boards.keys()) ins.run(uid, body.type, JSON.stringify(payload), now, now + spec.ttl, user); });
  db.audit(user, 'command_' + body.type, [...boards.values()].map((b) => b.board_id).join(', '), payload);
  let delivered = 0;
  for (const uid of boards.keys()) if (hub.isOnline(uid)) { hub.flushCommands(uid); delivered++; }
  return { boards: boards.size, deliveredNow: delivered };
});

// ---- board app updates
// The handler uploads a new APK; the server reads its version and sends it to the chosen boards over the
// WebSocket. Each board downloads it, checks it is the same app signed with the same key and newer, then
// installs it (silently on Device Owner boards; elsewhere Android may ask for one tap). A board counts as
// updated only when it reconnects reporting the new build.
const APK_NAME = 'Gyan-Smart-Class.apk';
const KEEP_RELEASES = 3;
const MAX_APK = 200 * 1024 * 1024;
const UPDATE_STATES = new Set(['downloading', 'ready', 'waiting_tap', 'needs_permission', 'installing', 'failed']);
const verLabel = (name, code) => `${name || '?'} (build ${code})`;
const releaseSel = `SELECT r.id, r.file_id fileId, r.version_code versionCode, r.version_name versionName, r.uploaded_at uploadedAt,
  r.uploaded_by uploadedBy, f.size, f.sha256 FROM releases r JOIN files f ON f.id = r.file_id`;
const latestRelease = () => db.prepare(`${releaseSel} ORDER BY r.version_code DESC LIMIT 1`).get();
function releaseById(id) {
  const r = db.prepare(`${releaseSel} WHERE r.id = ?`).get(Number(id));
  if (!r) throw new HttpError(404, 'Version not found');
  return r;
}
const updateSel = `SELECT bu.*, r.version_code, r.version_name, r.file_id, f.size, f.sha256 FROM board_updates bu
  JOIN releases r ON r.id = bu.release_id JOIN files f ON f.id = r.file_id`;

function boardUpdateOf(uid) {
  const u = db.prepare(`${updateSel} WHERE bu.board_uid = ?`).get(uid);
  return u ? { releaseId: u.release_id, versionName: u.version_name, versionCode: u.version_code, state: u.state, progress: u.progress, error: u.error, updatedAt: u.updated_at } : null;
}

function appSummary() {
  const latest = latestRelease();
  if (!latest) return { latest: null };
  const boards = db.prepare('SELECT agent_build FROM boards').all();
  return {
    latest: { id: latest.id, versionName: latest.versionName, versionCode: latest.versionCode },
    upToDate: boards.filter((b) => b.agent_build >= latest.versionCode).length,
    outdated: boards.filter((b) => b.agent_build && b.agent_build < latest.versionCode).length,
    noUpdater: boards.filter((b) => !b.agent_build).length,
  };
}

/** Tell a connected board what it should install (or that nothing is pending). */
function pushUpdate(uid) {
  const u = db.prepare(`${updateSel} WHERE bu.board_uid = ?`).get(uid);
  if (!u || u.state === 'done' || u.state === 'manual') return hub.sendTo(uid, { t: 'update', none: true });
  hub.sendTo(uid, { t: 'update', releaseId: u.release_id, fileId: u.file_id, versionCode: u.version_code, versionName: u.version_name,
    size: u.size, sha256: u.sha256, mode: u.mode, atMinute: u.at_minute });
}

hub.hooks.onHello = (uid, before) => {
  const b = stmtBoard.get(uid);
  if (!b) return;
  // (Enrollment stores the version name only, so a first build number arriving is not an update.)
  const changed = before && before.agent_version && (before.agent_version !== b.agent_version ||
    (before.agent_build && b.agent_build && before.agent_build !== b.agent_build));
  if (changed) boardEvent(b, 'agent_updated', `${before.agent_version}${before.agent_build ? ` (build ${before.agent_build})` : ''} → ${verLabel(b.agent_version, b.agent_build || '?')}`);
  const u = db.prepare(`${updateSel} WHERE bu.board_uid = ?`).get(uid);
  if (u && u.state !== 'done' && b.agent_build && b.agent_build >= u.version_code) {
    db.prepare(`UPDATE board_updates SET state = 'done', progress = 100, error = NULL, updated_at = ? WHERE board_uid = ?`).run(Date.now(), uid);
    hub.broadcastAdmin({ t: 'updates_changed', uid });
  } else if (changed) hub.broadcastAdmin({ t: 'updates_changed', uid });
  pushUpdate(uid);
};

hub.hooks.onUpdateStatus = (uid, msg) => {
  const u = db.prepare('SELECT * FROM board_updates WHERE board_uid = ?').get(uid);
  const st = String(msg.state || '');
  if (!u || u.release_id !== Number(msg.releaseId) || u.state === 'done' || !UPDATE_STATES.has(st)) return;
  const error = msg.error ? String(msg.error).slice(0, 300) : null;
  db.prepare('UPDATE board_updates SET state = ?, progress = ?, error = ?, updated_at = ? WHERE board_uid = ?')
    .run(st, Math.max(0, Math.min(100, Number(msg.progress) || 0)), error, Date.now(), uid);
  if (st === 'failed' && (u.state !== 'failed' || u.error !== error)) {
    const b = stmtBoard.get(uid);
    if (b) boardEvent(b, 'agent_update_failed', error || 'unknown error');
  }
  hub.broadcastAdmin({ t: 'updates_changed', uid });
};

route('GET', '/api/releases', () => {
  const counts = db.prepare('SELECT state, COUNT(*) n FROM board_updates WHERE release_id = ? GROUP BY state');
  const onBuild = db.prepare('SELECT COUNT(*) n FROM boards WHERE agent_build = ?');
  const releases = db.prepare(`${releaseSel} ORDER BY r.version_code DESC`).all().map((r) => ({
    ...r, boardsOnIt: onBuild.get(r.versionCode).n, rollout: Object.fromEntries(counts.all(r.id).map((c) => [c.state, c.n])),
  }));
  const versions = db.prepare(`SELECT agent_version version, agent_build build, COUNT(*) n FROM boards GROUP BY agent_version, agent_build ORDER BY agent_build DESC`).all();
  return { releases, summary: appSummary(), versions, total: db.prepare('SELECT COUNT(*) n FROM boards').get().n };
});

route('GET', '/api/releases/summary', () => appSummary());

route('PUT', '/api/releases', async ({ req, user }) => {
  const f = await receiveFile(req, APK_NAME, MAX_APK, user);
  let info;
  try {
    info = readApk(path.join(FILES, String(f.id)));
    if (info.package !== AGENT_PACKAGE) throw bad(`This APK is a different app (${info.package}), not the Gyan Smart Class board app`);
    const dup = db.prepare('SELECT version_name FROM releases WHERE version_code = ?').get(info.versionCode);
    if (dup) throw bad(`Build ${info.versionCode} is already uploaded. Build the app again so it gets a new build number.`);
  } catch (e) {
    deleteFile(f);
    throw e.status ? e : bad(e.message);
  }
  const r = db.prepare('INSERT INTO releases(file_id, version_code, version_name, uploaded_at, uploaded_by) VALUES(?, ?, ?, ?, ?)')
    .run(f.id, info.versionCode, info.versionName, Date.now(), user);
  db.audit(user, 'agent_release_uploaded', verLabel(info.versionName, info.versionCode), `${(f.size / 1048576).toFixed(1)} MB`);
  // Keep the newest few versions; never drop one that boards are still installing.
  const old = db.prepare(`SELECT r.id, r.file_id FROM releases r WHERE r.id NOT IN (SELECT id FROM releases ORDER BY version_code DESC LIMIT ${KEEP_RELEASES})
    AND NOT EXISTS (SELECT 1 FROM board_updates bu WHERE bu.release_id = r.id AND bu.state NOT IN ('done','manual'))`).all();
  for (const o of old) deleteFile({ id: o.file_id }); // cascades to the release row
  const highest = db.prepare('SELECT MAX(agent_build) n FROM boards').get().n || 0;
  hub.broadcastAdmin({ t: 'updates_changed' });
  return { ...releaseById(r.lastInsertRowid), warning: info.versionCode <= highest ? `Some boards already run build ${highest}. Android can't install an older or equal build over it, so those boards will skip this version.` : null };
}, { raw: true });

route('GET', '/api/releases/:id/download', ({ req, res, params }) => {
  const r = params.id === 'latest' ? latestRelease() : releaseById(params.id);
  if (!r) throw new HttpError(404, 'No board app uploaded yet');
  serveFile(req, res, path.join(FILES, String(r.fileId)), r.size, MIME['.apk'], APK_NAME);
}, { raw: true });

route('DELETE', '/api/releases/:id', ({ params, user }) => {
  const r = releaseById(params.id);
  const uids = db.prepare('SELECT board_uid FROM board_updates WHERE release_id = ?').all(r.id).map((x) => x.board_uid);
  deleteFile({ id: r.fileId });
  db.audit(user, 'agent_release_deleted', verLabel(r.versionName, r.versionCode));
  for (const uid of uids) pushUpdate(uid);
  hub.broadcastAdmin({ t: 'updates_changed' });
  return { ok: true };
});

function parseClock(v) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || '').trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw bad('Choose a time like 16:00');
  return Number(m[1]) * 60 + Number(m[2]);
}

route('POST', '/api/releases/:id/rollout', async ({ req, params, user }) => {
  const r = releaseById(params.id);
  const body = await readJson(req);
  const mode = ['idle', 'after', 'now'].includes(body.mode) ? body.mode : 'idle';
  const atMinute = mode === 'after' ? parseClock(body.at) : null;
  const boards = new Map();
  for (const sc of targetsToScopes(body.targets)) for (const b of boardsInScope(db, sc.scope, sc.scopeId)) boards.set(b.uid, b);
  if (!boards.size) throw bad('No boards in the selected target');
  const now = Date.now();
  const res = { queued: 0, upToDate: 0, manual: 0 };
  const up = db.prepare(`INSERT INTO board_updates(board_uid, release_id, mode, at_minute, state, progress, error, from_version, created_at, created_by, updated_at)
    VALUES(?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?) ON CONFLICT(board_uid) DO UPDATE SET release_id = excluded.release_id, mode = excluded.mode,
    at_minute = excluded.at_minute, state = excluded.state, progress = 0, error = excluded.error, from_version = excluded.from_version,
    created_at = excluded.created_at, created_by = excluded.created_by, updated_at = excluded.updated_at`);
  db.tx(() => {
    for (const b of boards.values()) {
      if (b.agent_build && b.agent_build >= r.versionCode) { res.upToDate++; continue; }
      const manual = !b.agent_build;
      up.run(b.uid, r.id, mode, atMinute, manual ? 'manual' : 'pending',
        manual ? 'The app on this board is too old to update itself. Install this version once from a pendrive.' : null,
        b.agent_version ? verLabel(b.agent_version, b.agent_build || '?') : null, now, user, now);
      res[manual ? 'manual' : 'queued']++;
    }
  });
  const when = mode === 'now' ? 'now' : mode === 'after' ? `after ${body.at}` : 'when idle';
  db.audit(user, 'agent_update_started', verLabel(r.versionName, r.versionCode),
    `${res.queued} board(s), ${when}${res.manual ? `; ${res.manual} need a pendrive install` : ''}${res.upToDate ? `; ${res.upToDate} already up to date` : ''}`);
  for (const uid of boards.keys()) pushUpdate(uid);
  hub.broadcastAdmin({ t: 'updates_changed' });
  return res;
});

route('POST', '/api/releases/:id/cancel', async ({ req, params, user }) => {
  const r = releaseById(params.id);
  const body = await readJson(req);
  const rows = db.prepare(`SELECT bu.board_uid uid, b.board_id boardId FROM board_updates bu JOIN boards b ON b.uid = bu.board_uid
    WHERE bu.release_id = ? AND bu.state NOT IN ('done', 'installing')`).all(r.id).filter((x) => !body.uid || x.uid === body.uid);
  const del = db.prepare('DELETE FROM board_updates WHERE board_uid = ?');
  for (const x of rows) { del.run(x.uid); pushUpdate(x.uid); }
  if (rows.length) db.audit(user, 'agent_update_cancelled', verLabel(r.versionName, r.versionCode), rows.map((x) => x.boardId).join(', '));
  hub.broadcastAdmin({ t: 'updates_changed' });
  return { cancelled: rows.length };
});

route('GET', '/api/releases/:id/status', ({ params }) => {
  const r = releaseById(params.id);
  return db.prepare(`SELECT b.uid, b.board_id boardId, c.name className, b.agent_version agentVersion, b.agent_build agentBuild,
      b.device_owner deviceOwner, b.sdk, bu.state, bu.progress, bu.error, bu.mode, bu.at_minute atMinute, bu.from_version fromVersion,
      bu.updated_at updatedAt, bu.created_at createdAt FROM board_updates bu JOIN boards b ON b.uid = bu.board_uid
      LEFT JOIN classes c ON c.id = b.class_id WHERE bu.release_id = ? ORDER BY b.board_id`).all(r.id)
    .map((x) => ({ ...x, deviceOwner: !!x.deviceOwner, online: hub.isOnline(x.uid) }));
});

// ---- teachers & "upload from phone\"
// The board shows a QR code for a short-lived session. The teacher's phone opens /p/<code>, picks or types
// their name, uploads files into their own folder and can open any of them on that board.
const PHONE_TTL = 10 * 60_000;          // QR valid while on screen
const PHONE_MAX_LIFE = 2 * 3600_000;     // phone activity extends it, up to 2 h
const PHONE_MAX_FILE = Number(process.env.PHONE_MAX_UPLOAD_MB || 500) * 1024 * 1024;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const phoneSessions = new Map(); // code -> { uid, createdAt, expiresAt }
setInterval(() => { const now = Date.now(); for (const [k, v] of phoneSessions) if (v.expiresAt < now) phoneSessions.delete(k); }, 60_000).unref();

function phoneCode() {
  const b = crypto.randomBytes(8);
  return [...b].map((x) => CODE_ALPHABET[x % CODE_ALPHABET.length]).join('');
}
const cleanTeacherName = (v) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 60);

function phoneSession(req, code) {
  code = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const s = phoneSessions.get(code);
  if (!s || s.expiresAt < Date.now()) {
    if (rateLimited('phone-bad:' + clientIp(req), 30, 10 * 60_000)) throw new HttpError(429, 'Too many attempts. Wait a few minutes.');
    throw new HttpError(410, 'This code has expired. On the board, tap “Upload from phone” again.');
  }
  const board = stmtBoard.get(s.uid);
  if (!board) throw new HttpError(410, 'This board is no longer registered.');
  s.expiresAt = Math.min(s.createdAt + PHONE_MAX_LIFE, Math.max(s.expiresAt, Date.now() + PHONE_TTL));
  return { s, code, board };
}
function teacherById(id) {
  const t = db.prepare('SELECT * FROM teachers WHERE id = ?').get(Number(id));
  if (!t) throw bad('Choose your name again');
  return t;
}
const teacherFilesStmt = () => db.prepare(`SELECT f.id, f.name, f.size, f.mime, f.sha256, tf.uploaded_at uploadedAt, tf.board_uid boardUid
  FROM teacher_files tf JOIN files f ON f.id = tf.file_id WHERE tf.teacher_id = ? ORDER BY tf.uploaded_at DESC`);
const teacherList = () => db.prepare('SELECT id, name FROM teachers ORDER BY name COLLATE NOCASE').all();

function boardEvent(board, type, detail, pkg = null) {
  db.prepare(`INSERT OR IGNORE INTO events(board_uid, class_id, uid, ts, type, package, detail) VALUES(?, ?, ?, ?, ?, ?, ?)`)
    .run(board.uid, board.class_id, 'srv-' + rand(9), Date.now(), type, pkg, detail);
}

// Board asks for a QR session.
route('POST', '/api/agent/phone-session', ({ req, board }) => {
  if (rateLimited('phone-new:' + board.uid, 30, 10 * 60_000)) throw new HttpError(429, 'Too many codes. Wait a few minutes.');
  for (const [k, v] of phoneSessions) if (v.uid === board.uid) phoneSessions.delete(k); // one live code per board
  const code = phoneCode();
  const now = Date.now();
  phoneSessions.set(code, { uid: board.uid, createdAt: now, expiresAt: now + PHONE_TTL });
  const base = publicUrl(req);
  const url = `${base}/p/${code}`;
  const qr = QRCode.create(url, { errorCorrectionLevel: 'M' });
  const bits = Array.from(qr.modules.data, (v) => (v ? '1' : '0')).join('');
  return { code, url, short: `${base.replace(/^https?:\/\//, '')}/p`, expiresAt: now + PHONE_TTL, ttlSec: PHONE_TTL / 1000, qr: { size: qr.modules.size, bits } };
}, { auth: 'board' });

// Board's "Teachers" tile: every teacher with files (folders follow the teacher to any board).
route('GET', '/api/agent/teachers', () => {
  const st = teacherFilesStmt();
  return db.prepare('SELECT id, name FROM teachers ORDER BY name COLLATE NOCASE').all()
    .map((t) => ({ ...t, files: st.all(t.id) })).filter((t) => t.files.length);
}, { auth: 'board' });

// ---- phone page API (authorised only by the live QR code)
route('GET', '/api/phone/:code', ({ req, params }) => {
  const { s, board } = phoneSession(req, params.code);
  const id = boardIdentity(db, board);
  return { boardId: board.board_id, className: id.className, location: id.location, online: hub.isOnline(board.uid), expiresAt: s.expiresAt,
    maxMb: Math.round(PHONE_MAX_FILE / 1048576), teachers: teacherList() };
}, { auth: 'none' });

route('POST', '/api/phone/:code/teacher', async ({ req, params }) => {
  const { board } = phoneSession(req, params.code);
  const b = await readJson(req, 4096);
  if (b.teacherId) return teacherById(b.teacherId);
  const name = cleanTeacherName(b.name);
  if (name.length < 2) throw bad('Please type your name');
  const existing = db.prepare('SELECT * FROM teachers WHERE name = ?').get(name);
  if (existing) return existing;
  if (rateLimited('phone-name:' + clientIp(req), 10, 3600_000)) throw new HttpError(429, 'Too many new names from this phone');
  const r = db.prepare('INSERT INTO teachers(name, is_new, created_at, created_by) VALUES(?, 1, ?, ?)').run(name, Date.now(), 'phone@' + board.board_id);
  db.audit('teacher:' + name, 'teacher_added', name, `typed on phone at board ${board.board_id}`);
  hub.broadcastAdmin({ t: 'teachers_changed' });
  return teacherById(r.lastInsertRowid);
}, { auth: 'none' });

route('GET', '/api/phone/:code/files', ({ req, params, query }) => {
  phoneSession(req, params.code);
  return teacherFilesStmt().all(teacherById(query.get('teacher')).id);
}, { auth: 'none' });

route('PUT', '/api/phone/:code/files', async ({ req, params, query }) => {
  const { board } = phoneSession(req, params.code);
  const t = teacherById(query.get('teacher'));
  if (rateLimited('phone-up:' + board.uid, 60, 3600_000)) throw new HttpError(429, 'Too many uploads. Wait a while.');
  const f = await receiveFile(req, cleanFileName(query.get('name')), PHONE_MAX_FILE, 'teacher:' + t.name);
  db.prepare('INSERT INTO teacher_files(file_id, teacher_id, board_uid, uploaded_at) VALUES(?, ?, ?, ?)').run(f.id, t.id, board.uid, Date.now());
  boardEvent(board, 'teacher_upload', `${t.name}: ${f.name}`);
  db.audit('teacher:' + t.name, 'teacher_uploaded', f.name, `${(f.size / 1048576).toFixed(1)} MB from phone at ${board.board_id}`);
  hub.sendTo(board.uid, { t: 'phone', event: 'uploaded', teacher: t.name, name: f.name });
  hub.broadcastAdmin({ t: 'teachers_changed' });
  return f;
}, { auth: 'none', raw: true });

route('POST', '/api/phone/:code/open', async ({ req, params }) => {
  const { board } = phoneSession(req, params.code);
  const b = await readJson(req, 4096);
  const t = teacherById(b.teacherId);
  const f = db.prepare(`SELECT f.* FROM files f JOIN teacher_files tf ON tf.file_id = f.id WHERE f.id = ? AND tf.teacher_id = ?`).get(Number(b.fileId), t.id);
  if (!f) throw bad('File not found in your folder');
  const now = Date.now();
  const payload = { fileId: f.id, name: f.name, size: f.size, sha256: f.sha256, mime: f.mime, by: t.name };
  db.prepare('INSERT INTO commands(board_uid, type, payload, created_at, expires_at, created_by) VALUES(?, ?, ?, ?, ?, ?)')
    .run(board.uid, 'open_content', JSON.stringify(payload), now, now + 5 * 60_000, 'teacher:' + t.name);
  const online = hub.isOnline(board.uid);
  if (online) hub.flushCommands(board.uid);
  return { ok: true, online };
}, { auth: 'none' });

route('DELETE', '/api/phone/:code/files/:id', ({ req, params, query }) => {
  phoneSession(req, params.code);
  const t = teacherById(query.get('teacher'));
  const f = db.prepare(`SELECT f.* FROM files f JOIN teacher_files tf ON tf.file_id = f.id WHERE f.id = ? AND tf.teacher_id = ?`).get(Number(params.id), t.id);
  if (!f) throw bad('File not found in your folder');
  deleteFile(f);
  db.audit('teacher:' + t.name, 'teacher_file_deleted', f.name, 'from phone');
  hub.broadcastAdmin({ t: 'teachers_changed' });
  return { ok: true };
}, { auth: 'none' });

function deleteFile(f) {
  db.prepare('DELETE FROM files WHERE id = ?').run(f.id);
  fs.rmSync(path.join(FILES, String(f.id)), { force: true });
}

// ---- teachers (handler dashboard)
route('GET', '/api/teachers', () => db.prepare(`SELECT t.id, t.name, t.is_new isNew, t.created_at createdAt, t.created_by createdBy,
    COUNT(tf.file_id) files, COALESCE(SUM(f.size), 0) bytes, MAX(tf.uploaded_at) lastUpload
    FROM teachers t LEFT JOIN teacher_files tf ON tf.teacher_id = t.id LEFT JOIN files f ON f.id = tf.file_id
    GROUP BY t.id ORDER BY t.name COLLATE NOCASE`).all().map((t) => ({ ...t, isNew: !!t.isNew })));

route('POST', '/api/teachers', async ({ req, user }) => {
  const b = await readJson(req);
  const names = String(b.names || '').split(/[,\n]/).map(cleanTeacherName).filter((n) => n.length >= 2);
  if (!names.length) throw bad('Type at least one name');
  let added = 0;
  for (const n of names) added += db.prepare('INSERT OR IGNORE INTO teachers(name, created_at, created_by) VALUES(?, ?, ?)').run(n, Date.now(), user).changes;
  db.audit(user, 'teachers_added', names.join(', '));
  hub.broadcastAdmin({ t: 'teachers_changed' });
  return { added };
});

route('GET', '/api/teachers/:id/files', ({ params }) => teacherFilesStmt().all(teacherById(params.id).id).map((f) => ({
  ...f, boardId: f.boardUid ? stmtBoard.get(f.boardUid)?.board_id || null : null })));

// Rename / mark checked. Renaming to a name that already exists merges the two (fixes duplicates).
route('PATCH', '/api/teachers/:id', async ({ req, params, user }) => {
  const t = teacherById(params.id);
  const b = await readJson(req);
  if (b.name !== undefined) {
    const name = cleanTeacherName(b.name);
    if (name.length < 2) throw bad('Name is too short');
    const other = db.prepare('SELECT * FROM teachers WHERE name = ? AND id != ?').get(name, t.id);
    if (other) {
      db.tx(() => {
        db.prepare('UPDATE teacher_files SET teacher_id = ? WHERE teacher_id = ?').run(other.id, t.id);
        db.prepare('DELETE FROM teachers WHERE id = ?').run(t.id);
      });
      db.audit(user, 'teachers_merged', `${t.name} → ${other.name}`);
  hub.broadcastAdmin({ t: 'teachers_changed' });
      return { merged: true, id: other.id };
    }
    db.prepare('UPDATE teachers SET name = ?, is_new = 0 WHERE id = ?').run(name, t.id);
    db.audit(user, 'teacher_renamed', `${t.name} → ${name}`);
  hub.broadcastAdmin({ t: 'teachers_changed' });
  }
  if (b.reviewed) { db.prepare('UPDATE teachers SET is_new = 0 WHERE id = ?').run(t.id); hub.broadcastAdmin({ t: 'teachers_changed' }); }
  return { ok: true };
});

route('DELETE', '/api/teachers/:id', ({ params, user }) => {
  const t = teacherById(params.id);
  const files = db.prepare('SELECT f.* FROM files f JOIN teacher_files tf ON tf.file_id = f.id WHERE tf.teacher_id = ?').all(t.id);
  db.tx(() => { for (const f of files) deleteFile(f); db.prepare('DELETE FROM teachers WHERE id = ?').run(t.id); });
  db.audit(user, 'teacher_removed', t.name, `${files.length} file(s) deleted`);
  hub.broadcastAdmin({ t: 'teachers_changed' });
  return { ok: true };
});

route('DELETE', '/api/teacher-files/:id', ({ params, user }) => {
  const f = db.prepare('SELECT f.*, t.name teacher FROM files f JOIN teacher_files tf ON tf.file_id = f.id JOIN teachers t ON t.id = tf.teacher_id WHERE f.id = ?').get(Number(params.id));
  if (!f) throw new HttpError(404, 'Not found');
  deleteFile(f);
  db.audit(user, 'teacher_file_deleted', f.name, f.teacher);
  hub.broadcastAdmin({ t: 'teachers_changed' });
  return { ok: true };
});

// ---- audit & exports
route('GET', '/api/audit', ({ query }) => {
  const limit = Math.min(Number(query.get('limit')) || 300, 5000);
  return db.prepare(`SELECT ts, actor, action, target, detail FROM audit ORDER BY id DESC LIMIT ${limit}`).all();
});

route('GET', '/api/export/usage.csv', ({ res, query }) => {
  const { from, to } = range(query, 7);
  const args = [from, to];
  let cond = '';
  if (query.get('uid')) { cond += ' AND s.board_uid = ?'; args.push(query.get('uid')); }
  if (query.get('classId')) { cond += ' AND s.class_id = ?'; args.push(Number(query.get('classId'))); }
  const rows = db.prepare(`SELECT b.board_id, b.location, c.name cls, s.label, s.package, s.start_ts, s.end_ts FROM usage_sessions s
      JOIN boards b ON b.uid = s.board_uid LEFT JOIN classes c ON c.id = s.class_id
      WHERE s.end_ts > ? AND s.start_ts < ? ${cond} ORDER BY s.start_ts`).all(...args)
    .map((r) => [r.board_id, r.location, r.cls, r.label, r.package, fmt(r.start_ts), fmt(r.end_ts), ((r.end_ts - r.start_ts) / 60000).toFixed(1)]);
  sendCsv(res, 'usage', csv(rows, ['Board ID', 'Location', 'Class (at the time)', 'App', 'Package', 'Start', 'End', 'Minutes']));
}, { raw: true });

route('GET', '/api/export/events.csv', ({ res, query }) => {
  const rows = eventsQuery({ ...Object.fromEntries(query), limit: 5000 })
    .map((e) => [fmt(e.ts), e.boardId, e.className, e.type, e.package, e.detail]);
  sendCsv(res, 'events', csv(rows, ['Time', 'Board ID', 'Class (at the time)', 'Event', 'App', 'Detail']));
}, { raw: true });

route('GET', '/api/export/audit.csv', ({ res }) => {
  const rows = db.prepare('SELECT ts, actor, action, target, detail FROM audit ORDER BY id DESC LIMIT 20000').all()
    .map((a) => [fmt(a.ts), a.actor, a.action, a.target, a.detail]);
  sendCsv(res, 'handler-audit', csv(rows, ['Time', 'Handler', 'Action', 'Target', 'Detail']));
}, { raw: true });

function sendCsv(res, name, body) {
  res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="nodeguard-${name}-${new Date().toISOString().slice(0, 10)}.csv"` });
  res.end('﻿' + body);
}

// ---- settings
route('GET', '/api/settings', ({ req }) => ({
  enrollCode: db.getSetting('enroll_code'),
  agentPin: db.getSetting('agent_pin'),
  brands: getBrands(),
  googleDomain: googleCfg().domain,
  strictIp: db.getSetting('strict_ip', '0') === '1',
  retentionDays: Number(db.getSetting('retention_days', '365')),
  teacherRetentionDays: Number(db.getSetting('teacher_retention_days', '90')),
  uploadIntervalSec: Number(db.getSetting('upload_interval_sec', '300')),
  publicUrl: publicUrl(req),
  agentVersionMin: AGENT_VERSION_MIN,
}));

route('PATCH', '/api/settings', async ({ req, user }) => {
  const b = await readJson(req);
  const changed = [];
  if (b.agentPin !== undefined) {
    if (!/^\d{4,8}$/.test(String(b.agentPin))) throw bad('PIN must be 4-8 digits');
    db.setSetting('agent_pin', String(b.agentPin)); changed.push('board PIN');
  }
  if (b.brands !== undefined) {
    if (!Array.isArray(b.brands)) throw bad('brands must be a list');
    const seen = new Set();
    const list = b.brands.map(cleanBrand).filter((x) => x && !seen.has(x.toLowerCase()) && seen.add(x.toLowerCase())).sort((x, y) => x.localeCompare(y));
    db.setSetting('brands', JSON.stringify(list)); changed.push('board brands');
  }
  if (b.strictIp !== undefined) { db.setSetting('strict_ip', b.strictIp ? '1' : '0'); changed.push(`strict IP blocking ${b.strictIp ? 'on' : 'off'}`); }
  if (b.retentionDays !== undefined) {
    const d = Number(b.retentionDays);
    if (!(d >= 7 && d <= 3650)) throw bad('Retention must be 7-3650 days');
    db.setSetting('retention_days', d); changed.push(`retention ${d} days`);
  }
  if (b.teacherRetentionDays !== undefined) {
    const d = Number(b.teacherRetentionDays);
    if (!(d >= 1 && d <= 3650)) throw bad('Teacher file retention must be 1-3650 days');
    db.setSetting('teacher_retention_days', d); changed.push(`teacher files kept ${d} days`);
  }
  if (b.uploadIntervalSec !== undefined) {
    const s = Number(b.uploadIntervalSec);
    if (!(s >= 30 && s <= 3600)) throw bad('Upload interval must be 30-3600 seconds');
    db.setSetting('upload_interval_sec', s); changed.push(`upload interval ${s}s`);
  }
  if (b.publicUrl !== undefined) {
    const u = String(b.publicUrl).trim().replace(/\/$/, '');
    if (u && !/^https?:\/\/[^\s/]+(:\d+)?$/.test(u)) throw bad('Public URL must look like https://boards.myschool.in');
    db.setSetting('public_url', u); changed.push('public URL');
  }
  if (changed.length) db.audit(user, 'settings_changed', '', changed.join(', '));
  hub.syncAll();
  return { ok: true };
});

route('POST', '/api/settings/rotate-enroll', ({ user }) => {
  db.setSetting('enroll_code', enrollCode());
  db.audit(user, 'enroll_code_rotated');
  return { enrollCode: db.getSetting('enroll_code') };
});

// The file that goes on the pendrive next to the APK.
route('GET', '/api/setup-file', ({ req, res, user }) => {
  db.audit(user, 'setup_file_downloaded');
  const body = JSON.stringify({ nodeguard: 1, server: publicUrl(req), enrollCode: db.getSetting('enroll_code') }, null, 2);
  res.writeHead(200, { 'content-type': 'application/json', 'content-disposition': 'attachment; filename="nodeguard-setup.json"' });
  res.end(body);
}, { raw: true });

// ---------------------------------------------------------------- request dispatch
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  // Public download of the newest board app: open <server>/app in the board's browser, install, done.
  if (p === '/app' || p === '/app/' || p === '/app.apk') {
    const r = latestRelease();
    if (!r) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('The board app has not been uploaded yet. Upload it in the dashboard under "Board app".'); }
    return serveFile(req, res, path.join(FILES, String(r.fileId)), r.size, MIME['.apk'], APK_NAME);
  }
  if (!p.startsWith('/api/')) return serveStatic(p, res);

  for (const r of routes) {
    if (r.method !== req.method) continue;
    const m = r.re.exec(p);
    if (!m) continue;
    const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
    const ctx = { req, res, params, query: url.searchParams };
    if (r.auth === 'admin') {
      const token = (req.headers.authorization || '').replace(/^Bearer /, '') || url.searchParams.get('token');
      const user = authAdmin(token);
      if (!user) throw new HttpError(401, 'Please log in');
      ctx.user = user; ctx.token = token;
    } else if (r.auth === 'board') {
      const board = authBoard(req);
      if (!board) throw new HttpError(401, 'Board not authorized');
      ctx.board = board;
    }
    const out = await r.handler(ctx);
    if (!r.raw) sendJson(res, 200, out ?? { ok: true });
    else if (out !== undefined && !res.headersSent) sendJson(res, 200, out);
    return;
  }
  throw new HttpError(404, 'Not found');
}

function serveStatic(p, res) {
  const rel = p === '/' ? 'index.html' : (p === '/p' || p.startsWith('/p/')) ? 'phone.html' : p.slice(1);
  const file = path.join(PUBLIC, path.normalize(rel));
  if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    // SPA fallback
    const idx = path.join(PUBLIC, 'index.html');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return fs.createReadStream(idx).pipe(res);
  }
  res.writeHead(200, { 'content-type': mimeOf(file), 'cache-control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) sendJson(res, status, { error: status === 500 ? 'Server error' : e.message });
    else res.end();
  });
});
server.requestTimeout = 0; // allow long uploads
hub.attach(server);

// ---------------------------------------------------------------- housekeeping
function retention() {
  const days = Number(db.getSetting('retention_days', '365'));
  const cut = Date.now() - days * 86400_000;
  db.prepare('DELETE FROM usage_sessions WHERE end_ts < ?').run(cut);
  db.prepare('DELETE FROM events WHERE ts < ?').run(cut);
  db.prepare('DELETE FROM commands WHERE created_at < ?').run(Date.now() - 90 * 86400_000);
  const tcut = Date.now() - Number(db.getSetting('teacher_retention_days', '90')) * 86400_000;
  const old = db.prepare('SELECT f.id FROM teacher_files tf JOIN files f ON f.id = tf.file_id WHERE tf.uploaded_at < ?').all(tcut);
  for (const f of old) deleteFile(f);
  if (old.length) db.audit('system', 'teacher_files_expired', '', `${old.length} file(s) past the retention period`);
  for (const f of fs.readdirSync(FILES)) if (f.endsWith('.tmp') && Date.now() - fs.statSync(path.join(FILES, f)).mtimeMs > 86400_000) fs.rmSync(path.join(FILES, f), { force: true });
}
retention();
setInterval(retention, 6 * 3600_000).unref();

server.listen(PORT, HOST, () => console.log(`NodeGuard server on http://${HOST}:${PORT}  (data: ${DATA})`));

const shutdown = () => { hub.close(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

export { server, db, hub, boardIdentity };
