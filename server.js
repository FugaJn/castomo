'use strict';
/* Node's default gives each connection attempt only 250 ms, which is too short from servers far from the data sources (Overpass, JMA, Open-Meteo) and shows up as ETIMEDOUT. */
try { const net = require('node:net'); if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === 'function') net.setDefaultAutoSelectFamilyAttemptTimeout(5000); } catch (_) { /* older Node */ }
/*
 * Castomo server. Node 22.5+, no npm dependencies.
 *  - JSON API under /api, static client from /public
 *  - SQLite storage (node:sqlite), photos on disk under DATA_DIR/uploads
 *  - Cookie sessions, scrypt password hashing, Server-Sent Events for live updates
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const scrypt = promisify(crypto.scrypt);
const D = require('./public/spots.js');
const { openDb, tx } = require('./db.js');
const { createForecaster, km: kmBetween } = require('./marine.js');
const osm = require('./osm.js');

const PREF_IDS = new Set(D.PREFS.map((p) => p.id));
const REGION_IDS = new Set(D.REGIONS.map((r) => r.id));
const FISH_IDS = new Set(Object.keys(D.FISH));
const STYLE_IDS = new Set(Object.keys(D.STYLES));
const COOKIE = 'castomo_session';
const SESSION_MS = 30 * 24 * 3600 * 1000;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json'
};

class HttpError extends Error {
  constructor(status, code, message) { super(message || code); this.status = status; this.code = code; }
}
const bad = (code, msg) => new HttpError(400, code, msg);
const rid = () => crypto.randomBytes(8).toString('hex');
const nowISO = () => new Date().toISOString();
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

function str(v, { min = 0, max = 200, name = 'field' } = {}) {
  if (v == null) v = '';
  if (typeof v !== 'string') throw bad('invalid_' + name);
  v = v.trim();
  if (v.length < min || v.length > max) throw bad('invalid_' + name);
  return v;
}
function intIn(v, min, max, name) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw bad('invalid_' + name);
  return n;
}
function validDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d) && d.toISOString().slice(0, 10) === s;
}
function validTime(s) { return typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s); }
function dayStr(offset) { return new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10); }

/* password rules: 8+ chars with an uppercase letter, a lowercase letter, a number and a special character */
function checkPassword(pw) {
  if (typeof pw !== 'string' || pw.length > 64) throw bad('weak_password');
  const ok = pw.length >= 8 && /[A-Z]/.test(pw) && /[a-z]/.test(pw) && /[0-9]/.test(pw) && /[^A-Za-z0-9\s]/.test(pw);
  if (!ok) throw bad('weak_password');
  return pw;
}
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 64);
  return 'scrypt$' + salt.toString('base64') + '$' + key.toString('base64');
}
async function verifyPassword(pw, stored) {
  const [alg, saltB, keyB] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const key = await scrypt(String(pw), Buffer.from(saltB, 'base64'), 64);
  const want = Buffer.from(keyB, 'base64');
  return key.length === want.length && crypto.timingSafeEqual(key, want);
}
const NICK_RE = /^[\p{L}\p{N}_.\-]{2,24}$/u;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function createApp(opts = {}) {
  const dataDir = path.resolve(opts.dataDir || process.env.DATA_DIR || path.join(__dirname, 'data'));
  const publicDir = path.join(__dirname, 'public');
  const uploadDir = path.join(dataDir, 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });
  const db = openDb(path.join(dataDir, 'castomo.db'));
  const cookieSecure = opts.cookieSecure ?? process.env.COOKIE_SECURE === '1';
  const trustProxy = opts.trustProxy ?? process.env.TRUST_PROXY === '1';
  const q = (sql) => db.prepare(sql);
  const spotOk = (id) => typeof id === 'string' && !!q('SELECT 1 FROM spots WHERE id=? AND active=1').get(id);
  const isAdmin = (u) => !!u && (u.role === 'admin' || u.role === 'owner');
  const isOwner = (u) => !!u && u.role === 'owner';
  const setupCode = String(process.env.ADMIN_SETUP_CODE || '');
  const fetchText = opts.fetchText || (async (url, signal) => {
    const r = await fetch(url, { signal, headers: { 'user-agent': 'Castomo/1.0 (angler community app)' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.text();
  });
  const marine = createForecaster({ dataDir, fetchText, now: opts.now, log: (m) => console.warn('[forecast] ' + m) });
  const validLat = (v) => typeof v === 'number' && v >= 20 && v <= 46;
  const validLng = (v) => typeof v === 'number' && v >= 122 && v <= 154;
  let spotsRev = Date.now();
  function audit(user, action, target, detail) {
    q('INSERT INTO audit_log(actor,actor_nick,action,target,detail,created_at) VALUES(?,?,?,?,?,?)').run(user ? user.id : null, user ? user.nick : 'cli', action, String(target || '').slice(0, 80), String(detail || '').slice(0, 600), nowISO());
  }

  /* ---------- new-spot discovery from photo locations ---------- */
  /* A place is "ready" for the admin when photos come from 10+ different anglers, or 20+ photos from one angler. */
  const MIN_ANGLERS = Number(process.env.CANDIDATE_MIN_ANGLERS) || 10;
  const MIN_SOLO = Number(process.env.CANDIDATE_MIN_SOLO) || 20;
  const NEAR_KM = 0.6;
  /* A shared private pin is "popular" once this many different people have received it (friend shares and link opens both count). */
  const PIN_SHARE_MIN = Number(process.env.PIN_SHARE_MIN) || 2;
  function notifyAdminsPinIfReady(pinId) {
    const p = q('SELECT id,name,share_notified_at,admin_status FROM pins WHERE id=?').get(pinId);
    if (!p || p.share_notified_at || p.admin_status) return;
    const n = q('SELECT COUNT(DISTINCT to_user) n FROM pin_shares WHERE pin_id=?').get(pinId).n;
    if (n < PIN_SHARE_MIN) return;
    const now = nowISO();
    q('UPDATE pins SET share_notified_at=? WHERE id=?').run(now, pinId);
    for (const a of q("SELECT id FROM users WHERE role IN ('admin','owner')").all()) q('INSERT INTO inbox(user_id,kind,body,ref_text,created_at) VALUES(?,?,?,?,?)').run(a.id, 'hot_pin', n + '|' + p.name, '', now);
  }
  const activeSpotNear = (lat, lng, spots) => (spots || q('SELECT lat,lng FROM spots WHERE active=1 AND lat IS NOT NULL').all()).some((s) => Math.abs(s.lat - lat) < 0.02 && Math.abs(s.lng - lng) < 0.03 && kmBetween(lat, lng, s.lat, s.lng) < NEAR_KM);
  /* general location shown to everyone else: the centre of a ~5 km grid cell */
  const coarse = (v) => Math.round((Math.floor(v / 0.05) * 0.05 + 0.025) * 1000) / 1000;
  function notifyAdminsIfReady(candId) {
    const c = q('SELECT notified_at,status FROM candidates WHERE id=?').get(candId);
    if (!c || c.notified_at || c.status !== 'watching') return;
    const st = q('SELECT COUNT(DISTINCT user_id) a, MAX(k) m FROM (SELECT user_id, COUNT(*) k FROM spot_hits WHERE cand_id=? GROUP BY user_id)').get(candId);
    const hits = q('SELECT COUNT(*) n, COUNT(DISTINCT user_id) a FROM spot_hits WHERE cand_id=?').get(candId);
    if (!(hits.a >= MIN_ANGLERS || (st.m || 0) >= MIN_SOLO)) return;
    q('UPDATE candidates SET notified_at=? WHERE id=?').run(nowISO(), candId);
    const now = nowISO();
    for (const a of q("SELECT id FROM users WHERE role IN ('admin','owner')").all()) q('INSERT INTO inbox(user_id,kind,body,ref_text,created_at) VALUES(?,?,?,?,?)').run(a.id, 'new_spot', hits.n + '|' + hits.a, '', now);
  }
  /* A catch photo carried GPS data. If it is not near a known spot, count it toward a hidden candidate place. The coordinates are never sent to ordinary users. */
  function trackHit(catchId, userId, lat, lng) {
    if (!validLat(lat) || !validLng(lng)) return;
    if (activeSpotNear(lat, lng)) return;
    tx(db, () => {
      let cand = null;
      for (const c of q('SELECT * FROM candidates WHERE abs(lat-?)<0.02 AND abs(lng-?)<0.03').all(lat, lng)) if (kmBetween(lat, lng, c.lat, c.lng) < 0.4) { cand = c; break; }
      if (cand && cand.status !== 'watching') return;
      if (!cand) { cand = { id: rid(), lat, lng }; q('INSERT INTO candidates(id,lat,lng,created_at) VALUES(?,?,?,?)').run(cand.id, lat, lng, nowISO()); }
      q('INSERT INTO spot_hits(cand_id,catch_id,user_id,lat,lng,created_at) VALUES(?,?,?,?,?,?)').run(cand.id, catchId, userId, lat, lng, nowISO());
      const avg = q('SELECT AVG(lat) a, AVG(lng) b FROM spot_hits WHERE cand_id=?').get(cand.id);
      q('UPDATE candidates SET lat=?, lng=? WHERE id=?').run(avg.a, avg.b, cand.id);
      notifyAdminsIfReady(cand.id);
    });
  }

  /* ---------- rate limiting (in memory) ---------- */
  const buckets = new Map();
  function limit(key, max, windowMs) {
    const now = Date.now();
    let b = buckets.get(key);
    if (!b || b.reset < now) { b = { n: 0, reset: now + windowMs }; buckets.set(key, b); }
    b.n++;
    if (b.n > max) throw new HttpError(429, 'rate_limited');
  }
  const sweep = setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (b.reset < now) buckets.delete(k); q('DELETE FROM sessions WHERE expires_at < ?').run(nowISO()); }, 600000);
  sweep.unref();

  /* ---------- live updates (SSE) ---------- */
  const clients = new Set();
  function broadcast() { for (const res of clients) res.write('event: changed\ndata: {}\n\n'); }
  const beat = setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 25000);
  beat.unref();

  /* ---------- sessions ---------- */
  function cookieOf(req, name) {
    const h = req.headers.cookie || '';
    for (const part of h.split(';')) { const i = part.indexOf('='); if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim()); }
    return '';
  }
  function setCookie(res, value, maxAge) {
    /* maxAge null = browser-session cookie (gone when the browser is closed) */
    res.setHeader('Set-Cookie', `${COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/${maxAge == null ? '' : '; Max-Age=' + maxAge}${cookieSecure ? '; Secure' : ''}`);
  }
  function startSession(res, userId, keep) {
    const token = crypto.randomBytes(32).toString('base64url'), ms = keep ? SESSION_MS : 12 * 3600 * 1000;
    q('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)').run(sha(token), userId, new Date(Date.now() + ms).toISOString());
    setCookie(res, token, keep ? Math.floor(ms / 1000) : null);
  }
  function userFromReq(req) {
    const t = cookieOf(req, COOKIE);
    if (!t) return null;
    return q('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?').get(sha(t), nowISO()) || null;
  }
  function clientIp(req) {
    if (trustProxy) { const f = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim(); if (f) return f; }
    return req.socket.remoteAddress || '';
  }

  /* ---------- helpers over the data ---------- */
  const needUser = (c) => { if (!c.user) throw new HttpError(401, 'login_required'); return c.user; };
  const json = (s, fb) => { try { return JSON.parse(s); } catch (_) { return fb; } };
  const isPostMember = (pid, uid) => !!q('SELECT 1 FROM post_members WHERE post_id=? AND user_id=?').get(pid, uid);
  const isGroupMember = (gid, uid) => !!q('SELECT 1 FROM group_members WHERE group_id=? AND user_id=?').get(gid, uid);
  const pair = (a, b) => (a < b ? [a, b] : [b, a]);
  const dmRoom = (a, b) => 'dm-' + pair(a, b).join('-');
  function addMessage(room, userId, text, sys) {
    const r = q('INSERT INTO messages(room,user_id,text,sys,created_at) VALUES(?,?,?,?,?)').run(room, userId, text || '', sys || '', nowISO());
    const id = Number(r.lastInsertRowid);
    if (!sys && userId) q('INSERT INTO reads(room,user_id,last_id) VALUES(?,?,?) ON CONFLICT(room,user_id) DO UPDATE SET last_id=MAX(last_id,excluded.last_id)').run(room, userId, id);
    return id;
  }
  function resolveRoom(user, key) {
    if (key === 'all') return { internal: 'all', kind: 'all' };
    let m;
    if ((m = /^region-([a-z]+)$/.exec(key)) && REGION_IDS.has(m[1])) return { internal: key, kind: 'region' };
    if ((m = /^post-([0-9a-f]{16})$/.exec(key))) { if (isPostMember(m[1], user.id)) return { internal: key, kind: 'post', id: m[1] }; throw new HttpError(403, 'forbidden'); }
    if ((m = /^group-([0-9a-f]{16})$/.exec(key))) { if (isGroupMember(m[1], user.id)) return { internal: key, kind: 'group', id: m[1] }; throw new HttpError(403, 'forbidden'); }
    if ((m = /^dm-([0-9a-f]{16})$/.exec(key))) {
      if (m[1] === user.id || !q('SELECT 1 FROM users WHERE id=?').get(m[1])) throw new HttpError(404, 'no_room');
      return { internal: dmRoom(user.id, m[1]), kind: 'dm', other: m[1] };
    }
    throw new HttpError(404, 'no_room');
  }
  function friendRow(a, b) { const [x, y] = pair(a, b); return q('SELECT * FROM friendships WHERE user_a=? AND user_b=?').get(x, y); }

  /* ---------- state for the client ---------- */
  function roomMessages(room, viewerId) {
    const rows = q('SELECT * FROM (SELECT * FROM messages WHERE room=? ORDER BY id DESC LIMIT 200) ORDER BY id').all(room);
    const status = /^(post|group|dm)-/.test(room);
    let reads = [];
    let allowed = null;
    if (status) {
      reads = q('SELECT user_id,last_id FROM reads WHERE room=?').all(room);
      const m = /^(post|group)-(.+)$/.exec(room);
      if (m) allowed = new Set((m[1] === 'post' ? q('SELECT user_id FROM post_members WHERE post_id=?') : q('SELECT user_id FROM group_members WHERE group_id=?')).all(m[2]).map((r) => r.user_id));
    }
    return rows.map((r) => ({
      id: r.id, u: r.user_id || '', t: r.created_at, x: r.text, sys: r.sys || '',
      seen: status && !r.sys ? reads.filter((x) => x.user_id !== r.user_id && x.last_id >= r.id && (!allowed || allowed.has(x.user_id))).map((x) => x.user_id) : []
    }));
  }
  function buildState(user) {
    const uid = user ? user.id : '';
    const users = q('SELECT u.id,u.nick,u.name,u.avatar,u.spot,u.style,u.target,u.bio,u.langs,u.fish,(SELECT COUNT(*) FROM post_members pm WHERE pm.user_id=u.id) AS trips FROM users u ORDER BY u.created_at').all()
      .map((u) => ({ id: u.id, nick: u.nick, name: u.name, avatar: u.avatar ? '/uploads/' + u.avatar : '', spot: u.spot, style: u.style, target: u.target, bio: u.bio, langs: json(u.langs, []), fish: json(u.fish, []), trips: u.trips }));
    const me = user ? { id: user.id, nick: user.nick, name: user.name, avatar: user.avatar ? '/uploads/' + user.avatar : '', email: user.email, spot: user.spot, style: user.style, target: user.target, bio: user.bio, role: user.role, admin: isAdmin(user), owner: isOwner(user) } : null;

    const friends = { accepted: [], incoming: [], outgoing: [] };
    if (user) {
      for (const f of q('SELECT * FROM friendships WHERE user_a=? OR user_b=?').all(uid, uid)) {
        const other = f.user_a === uid ? f.user_b : f.user_a;
        if (f.status === 'accepted') friends.accepted.push(other);
        else (f.requester === uid ? friends.outgoing : friends.incoming).push(other);
      }
    }

    const cutoff = dayStr(-1);
    const prow = q('SELECT * FROM posts WHERE date>=? ORDER BY date,time').all(cutoff);
    const members = {}, reqs = {};
    for (const m of q('SELECT post_id,user_id FROM post_members').all()) (members[m.post_id] = members[m.post_id] || []).push(m.user_id);
    for (const r of q('SELECT * FROM post_requests ORDER BY created_at').all()) (reqs[r.post_id] = reqs[r.post_id] || []).push(r);
    const posts = prow.map((p) => {
      const mem = members[p.id] || [];
      const inside = uid && mem.includes(uid);
      const mine = p.host === uid;
      const list = (reqs[p.id] || []).filter((r) => mine || r.user_id === uid).map((r) => ({ uid: r.user_id, needRide: !!r.need_ride, canDrive: !!r.can_drive, msg: r.msg }));
      return { id: p.id, host: p.host, date: p.date, time: p.time, spot: p.spot, custom: p.custom, meet: inside ? p.meet : '', fish: p.fish, transport: p.transport, seats: p.seats, seatsFree: p.seats_free, note: p.note, members: mem, requests: list };
    });

    const crow = q('SELECT * FROM catches ORDER BY when_date DESC, created_at DESC LIMIT 150').all();
    const likes = {}, comments = {};
    if (crow.length) {
      const ph = crow.map(() => '?').join(',');
      const ids = crow.map((c) => c.id);
      for (const l of q(`SELECT catch_id,user_id FROM catch_likes WHERE catch_id IN (${ph})`).all(...ids)) (likes[l.catch_id] = likes[l.catch_id] || []).push(l.user_id);
      for (const c of q(`SELECT * FROM catch_comments WHERE catch_id IN (${ph}) ORDER BY created_at`).all(...ids)) (comments[c.catch_id] = comments[c.catch_id] || []).push({ id: c.id, u: c.user_id, t: c.created_at, x: c.text });
    }
    const spotPts = crow.some((c) => c.lat != null) ? q('SELECT lat,lng FROM spots WHERE active=1 AND lat IS NOT NULL').all() : [];
    const catches = crow.map((c) => {
      const showT = !!c.tackle_pub || c.by_user === uid;
      /* map point: only for photos taken away from every public spot. The owner sees the exact spot, everyone else a general area. */
      let pt;
      if (c.lat != null && c.lng != null && !activeSpotNear(c.lat, c.lng, spotPts)) pt = c.by_user === uid ? { lat: c.lat, lng: c.lng, exact: true } : { lat: coarse(c.lat), lng: coarse(c.lng), exact: false };
      return {
        pt,
        id: c.id, by: c.by_user, when: c.when_date, loc: { k: c.loc_k, v: c.loc_v }, fish: c.fish, size: c.size,
        photo: c.photo ? '/uploads/' + c.photo : '', cap: c.cap,
        tackle: showT ? { rod: c.rod, reel: c.reel, line: c.line, lure: c.lure, pub: !!c.tackle_pub } : { rod: '', reel: '', line: '', lure: '', pub: false },
        likes: likes[c.id] || [], comments: comments[c.id] || []
      };
    });

    const groups = [], rooms = {};
    if (user) {
      for (const g of q('SELECT g.* FROM groups g JOIN group_members gm ON gm.group_id=g.id WHERE gm.user_id=? ORDER BY g.created_at DESC').all(uid)) {
        groups.push({ id: g.id, name: g.name, desc: g.descr, owner: g.owner, members: q('SELECT user_id FROM group_members WHERE group_id=? ORDER BY joined_at').all(g.id).map((r) => r.user_id) });
      }
      const keys = ['all', ...D.REGIONS.map((r) => 'region-' + r.id)];
      for (const p of prow) if (members[p.id] && members[p.id].includes(uid)) keys.push('post-' + p.id);
      for (const g of groups) keys.push('group-' + g.id);
      for (const r of q("SELECT DISTINCT room FROM messages WHERE room LIKE 'dm-%' AND (room LIKE ? OR room LIKE ?)").all(`dm-${uid}-%`, `dm-%-${uid}`)) keys.push(r.room);
      for (const internal of keys) {
        let clientKey = internal;
        if (internal.startsWith('dm-')) { const [, a, b] = internal.split('-'); clientKey = 'dm-' + (a === uid ? b : a); }
        const rd = q('SELECT last_id FROM reads WHERE room=? AND user_id=?').get(internal, uid);
        rooms[clientKey] = { read: rd ? rd.last_id : 0, messages: roomMessages(internal, uid) };
      }
    }
    const feedback = user ? q('SELECT id,kind,text,status,note,created_at FROM feedback WHERE user_id=? ORDER BY created_at DESC LIMIT 20').all(uid) : [];
    const pins = user ? q('SELECT id,name,note,lat,lng,created_at FROM pins WHERE user_id=? ORDER BY created_at DESC').all(uid) : [];
    const sharedWith = {};
    if (user) for (const r of q('SELECT s.pin_id,s.to_user FROM pin_shares s JOIN pins p ON p.id=s.pin_id WHERE p.user_id=?').all(uid)) (sharedWith[r.pin_id] = sharedWith[r.pin_id] || []).push(r.to_user);
    for (const pn of pins) pn.shared = sharedWith[pn.id] || [];
    const sharedPins = user ? q('SELECT p.id,p.name,p.note,p.lat,p.lng,p.user_id AS by,s.created_at FROM pin_shares s JOIN pins p ON p.id=s.pin_id WHERE s.to_user=? ORDER BY s.created_at DESC').all(uid) : [];
    const pinLinks = user ? q('SELECT token,pin_id,created_at FROM pin_links WHERE user_id=? ORDER BY created_at DESC').all(uid) : [];
    const inbox = user ? q('SELECT id,kind,body,ref_text,created_at,read_at FROM inbox WHERE user_id=? ORDER BY id DESC LIMIT 50').all(uid) : [];
    const setup = { claimable: !!user && setupCode.length >= 16 && !q("SELECT 1 FROM users WHERE role='owner'").get() };
    return { me, users, friends, posts, catches, groups, rooms, feedback, inbox, pins, sharedPins, pinLinks, setup, spotsRev };
  }

  /* ---------- routes ---------- */
  const routes = [];
  const route = (method, pattern, handler) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), handler });

  route('GET', '/api/state', (c) => buildState(c.user));

  route('POST', '/api/register', async (c) => {
    limit('reg:' + c.ip, 20, 3600000);
    const b = c.body;
    const nick = str(b.nick, { min: 2, max: 24, name: 'nick' });
    if (!NICK_RE.test(nick)) throw bad('invalid_nick');
    checkPassword(b.password);
    const email = str(b.email, { max: 80, name: 'email' });
    if (email && !EMAIL_RE.test(email)) throw bad('invalid_email');
    const name = str(b.name, { max: 40, name: 'name' });
    const spot = b.spot ? (spotOk(b.spot) ? b.spot : (() => { throw bad('invalid_spot'); })()) : 'nagoya';
    const style = b.style ? (STYLE_IDS.has(b.style) ? b.style : (() => { throw bad('invalid_style'); })()) : '';
    const target = b.target ? (FISH_IDS.has(b.target) ? b.target : (() => { throw bad('invalid_target'); })()) : 'any';
    const bio = str(b.bio, { max: 200, name: 'bio' });
    const lang = ['ja', 'vi'].includes(b.lang) ? b.lang : 'en';
    if (q('SELECT 1 FROM users WHERE nick=?').get(nick)) throw new HttpError(409, 'nick_taken');
    const id = rid();
    const pw = await hashPassword(b.password);
    q('INSERT INTO users(id,nick,name,email,pw,spot,style,target,bio,langs,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id, nick, name, email, pw, spot, style, target, bio, JSON.stringify([lang]), nowISO());
    startSession(c.res, id, c.body.keep !== false);
    broadcast();
    return { id };
  });

  route('POST', '/api/login', async (c) => {
    const nick = str(c.body.nick, { max: 24, name: 'nick' });
    limit('login:' + c.ip, 30, 900000);
    limit('loginnick:' + nick.toLowerCase(), 10, 900000);
    const u = q('SELECT * FROM users WHERE nick=?').get(nick);
    const ok = u ? await verifyPassword(String(c.body.password || ''), u.pw) : (await verifyPassword('x', 'scrypt$AAAAAAAAAAAAAAAAAAAAAA==$' + Buffer.alloc(64).toString('base64')), false);
    if (!ok) throw new HttpError(401, 'bad_credentials');
    startSession(c.res, u.id, c.body.keep === true);
    return { id: u.id };
  });

  route('POST', '/api/logout', (c) => {
    const t = cookieOf(c.req, COOKIE);
    if (t) q('DELETE FROM sessions WHERE token_hash=?').run(sha(t));
    setCookie(c.res, '', 0);
    return {};
  });

  route('PATCH', '/api/me', async (c) => {
    const user = needUser(c), b = c.body;
    const set = {};
    if ('name' in b) set.name = str(b.name, { max: 40, name: 'name' });
    if ('email' in b) { const e = str(b.email, { max: 80, name: 'email' }); if (e && !EMAIL_RE.test(e)) throw bad('invalid_email'); set.email = e; }
    if ('bio' in b) set.bio = str(b.bio, { max: 200, name: 'bio' });
    if ('spot' in b) { if (!spotOk(b.spot)) throw bad('invalid_spot'); set.spot = b.spot; }
    if ('style' in b) { if (b.style && !STYLE_IDS.has(b.style)) throw bad('invalid_style'); set.style = b.style || ''; }
    if ('target' in b) { if (!FISH_IDS.has(b.target)) throw bad('invalid_target'); set.target = b.target; }
    if ('nick' in b && b.nick !== user.nick) {
      const nick = str(b.nick, { min: 2, max: 24, name: 'nick' });
      if (!NICK_RE.test(nick)) throw bad('invalid_nick');
      const other = q('SELECT id FROM users WHERE nick=?').get(nick);
      if (other && other.id !== user.id) throw new HttpError(409, 'nick_taken');
      set.nick = nick;
    }
    if (b.password) {
      limit('pwchange:' + user.id, 10, 900000);
      if (!(await verifyPassword(String(b.currentPassword || ''), user.pw))) throw new HttpError(401, 'bad_credentials');
      checkPassword(b.password);
      set.pw = await hashPassword(b.password);
    }
    const keys = Object.keys(set);
    if (keys.length) q(`UPDATE users SET ${keys.map((k) => k + '=?').join(',')} WHERE id=?`).run(...keys.map((k) => set[k]), user.id);
    broadcast();
    return {};
  });

  /* ---------- profile picture and own history ---------- */
  route('POST', '/api/me/avatar', (c) => {
    const user = needUser(c);
    limit('avatar:' + user.id, 20, 3600000);
    const name = savePhoto(c.body.photo);
    const old = q('SELECT avatar FROM users WHERE id=?').get(user.id).avatar;
    q('UPDATE users SET avatar=? WHERE id=?').run(name, user.id);
    if (old) fs.rmSync(path.join(uploadDir, old), { force: true });
    broadcast();
    return { avatar: '/uploads/' + name };
  });
  route('DELETE', '/api/me/avatar', (c) => {
    const user = needUser(c);
    const old = q('SELECT avatar FROM users WHERE id=?').get(user.id).avatar;
    q("UPDATE users SET avatar='' WHERE id=?").run(user.id);
    if (old) fs.rmSync(path.join(uploadDir, old), { force: true });
    broadcast();
    return {};
  });
  route('GET', '/api/me/history', (c) => {
    const user = needUser(c);
    const posts = q(`SELECT p.id,p.host,p.date,p.time,p.spot,p.custom,p.fish,p.transport,p.note,p.created_at,
        (SELECT COUNT(*) FROM post_members m WHERE m.post_id=p.id) AS members
      FROM posts p WHERE p.host=? OR EXISTS(SELECT 1 FROM post_members m WHERE m.post_id=p.id AND m.user_id=?) ORDER BY p.created_at DESC LIMIT 200`).all(user.id, user.id)
      .map((p) => ({ k: 'post', id: p.id, role: p.host === user.id ? 'host' : 'member', date: p.date, time: p.time, spot: p.spot, custom: p.custom, fish: p.fish, transport: p.transport, note: p.note, members: p.members, at: p.created_at }));
    const catches = q(`SELECT c.id,c.when_date,c.loc_k,c.loc_v,c.fish,c.size,c.photo,c.cap,c.created_at,
        (SELECT COUNT(*) FROM catch_likes l WHERE l.catch_id=c.id) AS likes, (SELECT COUNT(*) FROM catch_comments m WHERE m.catch_id=c.id) AS comments
      FROM catches c WHERE c.by_user=? ORDER BY c.created_at DESC LIMIT 200`).all(user.id)
      .map((x) => ({ k: 'catch', id: x.id, date: x.when_date, loc: { k: x.loc_k, v: x.loc_v }, fish: x.fish, size: x.size, photo: x.photo ? '/uploads/' + x.photo : '', cap: x.cap, likes: x.likes, comments: x.comments, at: x.created_at }));
    return { items: posts.concat(catches).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)) };
  });

  route('DELETE', '/api/me', async (c) => {
    const user = needUser(c);
    limit('pwchange:' + user.id, 10, 900000);
    if (isOwner(user)) throw new HttpError(409, 'owner_cannot_delete');
    if (!(await verifyPassword(String(c.body.password || ''), user.pw))) throw new HttpError(401, 'bad_credentials');
    tx(db, () => {
      for (const g of q('SELECT * FROM groups WHERE owner=?').all(user.id)) {
        const next = q('SELECT user_id FROM group_members WHERE group_id=? AND user_id<>? ORDER BY joined_at LIMIT 1').get(g.id, user.id);
        if (next) q('UPDATE groups SET owner=? WHERE id=?').run(next.user_id, g.id);
        else { q('DELETE FROM groups WHERE id=?').run(g.id); q('DELETE FROM messages WHERE room=?').run('group-' + g.id); q('DELETE FROM reads WHERE room=?').run('group-' + g.id); }
      }
      for (const p of q('SELECT id FROM posts WHERE host=?').all(user.id)) { q('DELETE FROM messages WHERE room=?').run('post-' + p.id); q('DELETE FROM reads WHERE room=?').run('post-' + p.id); }
      for (const ct of q("SELECT photo FROM catches WHERE by_user=? AND photo<>''").all(user.id)) fs.rm(path.join(uploadDir, ct.photo), { force: true }, () => {});
      if (user.avatar) fs.rm(path.join(uploadDir, user.avatar), { force: true }, () => {});
      q("DELETE FROM messages WHERE room LIKE 'dm-%' AND (room LIKE ? OR room LIKE ?)").run(`dm-${user.id}-%`, `dm-%-${user.id}`);
      q('DELETE FROM users WHERE id=?').run(user.id);
    });
    setCookie(c.res, '', 0);
    broadcast();
    return {};
  });

  /* friends */
  route('POST', '/api/friends', (c) => {
    const user = needUser(c);
    limit('w:' + user.id, 120, 60000);
    const to = str(c.body.to, { min: 1, max: 40, name: 'user' });
    if (to === user.id || !q('SELECT 1 FROM users WHERE id=?').get(to)) throw new HttpError(404, 'no_user');
    const row = friendRow(user.id, to);
    const [a, b] = pair(user.id, to);
    if (!row) q('INSERT INTO friendships(user_a,user_b,requester,status,created_at) VALUES(?,?,?,?,?)').run(a, b, user.id, 'pending', nowISO());
    else if (row.status === 'pending' && row.requester !== user.id) q("UPDATE friendships SET status='accepted' WHERE user_a=? AND user_b=?").run(a, b);
    broadcast();
    return {};
  });
  route('POST', '/api/friends/:id/accept', (c) => {
    const user = needUser(c), row = friendRow(user.id, c.params.id);
    if (!row || row.status !== 'pending' || row.requester === user.id) throw new HttpError(404, 'no_request');
    q("UPDATE friendships SET status='accepted' WHERE user_a=? AND user_b=?").run(row.user_a, row.user_b);
    broadcast();
    return {};
  });
  route('DELETE', '/api/friends/:id', (c) => {
    const user = needUser(c), [a, b] = pair(user.id, c.params.id);
    q('DELETE FROM friendships WHERE user_a=? AND user_b=?').run(a, b);
    broadcast();
    return {};
  });

  /* posts */
  route('POST', '/api/posts', (c) => {
    const user = needUser(c), b = c.body;
    limit('w:' + user.id, 120, 60000);
    if (!validDate(b.date) || b.date < dayStr(-1)) throw bad('invalid_date');
    if (!validTime(b.time)) throw bad('invalid_time');
    let spot = b.spot, custom = '';
    if (spot === 'custom') { custom = str(b.custom, { min: 1, max: 40, name: 'spot' }); } else if (!spotOk(spot)) throw bad('invalid_spot');
    const meet = str(b.meet, { min: 1, max: 80, name: 'meet' });
    if (!FISH_IDS.has(b.fish)) throw bad('invalid_fish');
    if (!['car', 'ride', 'transit'].includes(b.transport)) throw bad('invalid_transport');
    const seats = b.transport === 'car' ? intIn(b.seats ?? 0, 0, 7, 'seats') : 0;
    const note = str(b.note, { max: 240, name: 'note' });
    const id = rid();
    tx(db, () => {
      q('INSERT INTO posts(id,host,date,time,spot,custom,meet,fish,transport,seats,seats_free,note,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id, user.id, b.date, b.time, spot, custom, meet, b.fish, b.transport, seats, seats, note, nowISO());
      q('INSERT INTO post_members(post_id,user_id) VALUES(?,?)').run(id, user.id);
    });
    broadcast();
    return { id };
  });
  /* Removal helpers, shared by owners, admins and the reports queue. */
  const removePost = (p) => { q('DELETE FROM posts WHERE id=?').run(p.id); q('DELETE FROM messages WHERE room=?').run('post-' + p.id); q('DELETE FROM reads WHERE room=?').run('post-' + p.id); };
  const removeCatch = (r) => { q('DELETE FROM catches WHERE id=?').run(r.id); if (r.photo) fs.rm(path.join(uploadDir, r.photo), { force: true }, () => {}); };
  const removeComment = (r) => { q('DELETE FROM catch_comments WHERE id=?').run(r.id); };
  /* What a report points at: author, readable text, photo. Null if it no longer exists. */
  function reportTarget(type, id) {
    if (type === 'post') {
      const p = q('SELECT p.*, u.nick FROM posts p JOIN users u ON u.id=p.host WHERE p.id=?').get(id);
      return p ? { row: p, author: p.host, nick: p.nick, text: [p.custom, p.meet, p.note].filter(Boolean).join(' / ').slice(0, 300), photo: '' } : null;
    }
    if (type === 'catch') {
      const r = q('SELECT c.*, u.nick FROM catches c JOIN users u ON u.id=c.by_user WHERE c.id=?').get(id);
      return r ? { row: r, author: r.by_user, nick: r.nick, text: (r.fish + ' ' + r.cap).trim().slice(0, 300), photo: r.photo ? '/uploads/' + r.photo : '' } : null;
    }
    if (type === 'comment') {
      const r = q('SELECT m.*, u.nick FROM catch_comments m JOIN users u ON u.id=m.user_id WHERE m.id=?').get(id);
      return r ? { row: r, author: r.user_id, nick: r.nick, text: r.text.slice(0, 300), photo: '' } : null;
    }
    return null;
  }

  route('POST', '/api/reports', (c) => {
    const user = needUser(c), b = c.body;
    limit('rep:' + user.id, 30, 3600000);
    if (!['post', 'catch', 'comment'].includes(b.type)) throw bad('invalid_type');
    if (!['spam', 'not_fishing', 'other'].includes(b.reason)) throw bad('invalid_reason');
    const id = typeof b.id === 'string' ? b.id : '';
    const t = reportTarget(b.type, id);
    if (!t) throw new HttpError(404, 'not_found');
    if (t.author === user.id) throw bad('own_content');
    if (q('SELECT 1 FROM reports WHERE reporter=? AND type=? AND target_id=?').get(user.id, b.type, id)) throw new HttpError(409, 'already_reported');
    const note = str(b.note, { max: 200, name: 'note' });
    q('INSERT INTO reports(id,reporter,type,target_id,reason,note,snapshot,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(rid(), user.id, b.type, id, b.reason, note, JSON.stringify({ nick: t.nick, text: t.text, photo: t.photo }), nowISO());
    broadcast();
    return {};
  });

  route('DELETE', '/api/posts/:id', (c) => {
    const user = needUser(c), p = q('SELECT * FROM posts WHERE id=?').get(c.params.id);
    if (!p) throw new HttpError(404, 'not_found');
    if (p.host !== user.id && !isAdmin(user)) throw new HttpError(403, 'forbidden');
    if (p.host !== user.id) audit(user, 'post.delete', p.id, p.spot + ' ' + p.date);
    tx(db, () => removePost(p));
    broadcast();
    return {};
  });
  route('POST', '/api/posts/:id/join', (c) => {
    const user = needUser(c), b = c.body;
    limit('w:' + user.id, 120, 60000);
    const p = q('SELECT * FROM posts WHERE id=?').get(c.params.id);
    if (!p) throw new HttpError(404, 'not_found');
    if (isPostMember(p.id, user.id)) throw new HttpError(409, 'already_in');
    if (q('SELECT 1 FROM post_requests WHERE post_id=? AND user_id=?').get(p.id, user.id)) throw new HttpError(409, 'already_requested');
    const needRide = !!b.needRide;
    if (needRide && !(p.transport === 'car' && p.seats_free > 0)) throw new HttpError(409, 'no_seats');
    q('INSERT INTO post_requests(post_id,user_id,need_ride,can_drive,msg,created_at) VALUES(?,?,?,?,?,?)').run(p.id, user.id, needRide ? 1 : 0, b.canDrive && p.transport === 'ride' ? 1 : 0, str(b.msg, { max: 200, name: 'msg' }), nowISO());
    broadcast();
    return {};
  });
  route('DELETE', '/api/posts/:id/join', (c) => {
    const user = needUser(c);
    q('DELETE FROM post_requests WHERE post_id=? AND user_id=?').run(c.params.id, user.id);
    broadcast();
    return {};
  });
  route('POST', '/api/posts/:id/accept', (c) => {
    const user = needUser(c), p = q('SELECT * FROM posts WHERE id=?').get(c.params.id);
    if (!p) throw new HttpError(404, 'not_found');
    if (p.host !== user.id) throw new HttpError(403, 'forbidden');
    const uid = str(c.body.uid, { min: 1, max: 40, name: 'user' });
    tx(db, () => {
      const r = q('SELECT * FROM post_requests WHERE post_id=? AND user_id=?').get(p.id, uid);
      if (!r) throw new HttpError(404, 'no_request');
      if (r.need_ride) {
        const res = q('UPDATE posts SET seats_free=seats_free-1 WHERE id=? AND seats_free>0').run(p.id);
        if (!res.changes) throw new HttpError(409, 'no_seats');
      }
      q('INSERT OR IGNORE INTO post_members(post_id,user_id) VALUES(?,?)').run(p.id, uid);
      q('DELETE FROM post_requests WHERE post_id=? AND user_id=?').run(p.id, uid);
      addMessage('post-' + p.id, uid, '', 'joined');
    });
    broadcast();
    return {};
  });
  route('POST', '/api/posts/:id/decline', (c) => {
    const user = needUser(c), p = q('SELECT * FROM posts WHERE id=?').get(c.params.id);
    if (!p) throw new HttpError(404, 'not_found');
    if (p.host !== user.id) throw new HttpError(403, 'forbidden');
    q('DELETE FROM post_requests WHERE post_id=? AND user_id=?').run(p.id, str(c.body.uid, { min: 1, max: 40, name: 'user' }));
    broadcast();
    return {};
  });

  /* catches */
  function savePhoto(dataUrl) {
    const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || '');
    if (!m) throw bad('invalid_photo');
    const buf = Buffer.from(m[1], 'base64');
    if (buf.length > 1_800_000 || buf.length < 200 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) throw bad('invalid_photo');
    const name = crypto.randomBytes(12).toString('hex') + '.jpg';
    fs.writeFileSync(path.join(uploadDir, name), buf);
    return name;
  }
  /* Fields a catch owner sets when posting and may change later (everything except the photo and its GPS). */
  function catchFields(b, prev) {
    if (!FISH_IDS.has(b.fish) || b.fish === 'any') throw bad('invalid_fish');
    if (!validDate(b.date) || b.date > dayStr(1)) throw bad('invalid_date');
    const loc = b.loc || {};
    let lv;
    if (prev && loc.k === prev.loc_k && loc.v === prev.loc_v) lv = prev.loc_v; /* unchanged, even if that spot was later hidden */
    else if (loc.k === 'spot' && spotOk(loc.v)) lv = loc.v;
    else if (loc.k === 'area' && PREF_IDS.has(loc.v)) lv = loc.v;
    else if (loc.k === 'custom') lv = str(loc.v, { min: 1, max: 40, name: 'loc' });
    else throw bad('invalid_loc');
    const size = b.size ? intIn(b.size, 1, 300, 'size') : 0;
    const t = b.tackle || {};
    return { date: b.date, locK: loc.k, locV: lv, fish: b.fish, size, cap: str(b.cap, { max: 240, name: 'cap' }),
      rod: str(t.rod, { max: 60, name: 'rod' }), reel: str(t.reel, { max: 60, name: 'reel' }), line: str(t.line, { max: 60, name: 'line' }), lure: str(t.lure, { max: 60, name: 'lure' }), pub: t.pub ? 1 : 0 };
  }
  route('POST', '/api/catches', (c) => {
    const user = needUser(c), b = c.body;
    limit('w:' + user.id, 120, 60000);
    const f = catchFields(b);
    const photo = b.photo ? savePhoto(b.photo) : '';
    const id = rid();
    const g = b.gps;
    const hasGps = !!(g && validLat(g.lat) && validLng(g.lng));
    const glat = hasGps ? Math.round(g.lat * 1e5) / 1e5 : null, glng = hasGps ? Math.round(g.lng * 1e5) / 1e5 : null;
    q('INSERT INTO catches(id,by_user,when_date,loc_k,loc_v,fish,size,photo,cap,rod,reel,line,lure,tackle_pub,created_at,lat,lng) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, user.id, f.date, f.locK, f.locV, f.fish, f.size, photo, f.cap, f.rod, f.reel, f.line, f.lure, f.pub, nowISO(), glat, glng);
    if (hasGps) { try { trackHit(id, user.id, glat, glng); } catch (e) { console.warn('[spots] ' + e.message); } }
    broadcast();
    return { id };
  });
  route('PATCH', '/api/catches/:id', (c) => {
    const user = needUser(c), r = q('SELECT * FROM catches WHERE id=?').get(c.params.id);
    if (!r) throw new HttpError(404, 'not_found');
    if (r.by_user !== user.id) throw new HttpError(403, 'forbidden');
    limit('w:' + user.id, 120, 60000);
    const f = catchFields(c.body, r);
    q('UPDATE catches SET when_date=?,loc_k=?,loc_v=?,fish=?,size=?,cap=?,rod=?,reel=?,line=?,lure=?,tackle_pub=? WHERE id=?')
      .run(f.date, f.locK, f.locV, f.fish, f.size, f.cap, f.rod, f.reel, f.line, f.lure, f.pub, r.id);
    broadcast();
    return {};
  });
  route('DELETE', '/api/catches/:id', (c) => {
    const user = needUser(c), r = q('SELECT * FROM catches WHERE id=?').get(c.params.id);
    if (!r) throw new HttpError(404, 'not_found');
    if (r.by_user !== user.id && !isAdmin(user)) throw new HttpError(403, 'forbidden');
    if (r.by_user !== user.id) audit(user, 'catch.delete', r.id, r.fish);
    removeCatch(r);
    broadcast();
    return {};
  });
  route('POST', '/api/catches/:id/like', (c) => {
    const user = needUser(c);
    limit('w:' + user.id, 120, 60000);
    if (!q('SELECT 1 FROM catches WHERE id=?').get(c.params.id)) throw new HttpError(404, 'not_found');
    const had = q('SELECT 1 FROM catch_likes WHERE catch_id=? AND user_id=?').get(c.params.id, user.id);
    if (had) q('DELETE FROM catch_likes WHERE catch_id=? AND user_id=?').run(c.params.id, user.id);
    else q('INSERT INTO catch_likes(catch_id,user_id) VALUES(?,?)').run(c.params.id, user.id);
    broadcast();
    return { liked: !had };
  });
  route('POST', '/api/catches/:id/comments', (c) => {
    const user = needUser(c);
    limit('w:' + user.id, 120, 60000);
    if (!q('SELECT 1 FROM catches WHERE id=?').get(c.params.id)) throw new HttpError(404, 'not_found');
    const text = str(c.body.text, { min: 1, max: 200, name: 'text' });
    q('INSERT INTO catch_comments(id,catch_id,user_id,text,created_at) VALUES(?,?,?,?,?)').run(rid(), c.params.id, user.id, text, nowISO());
    broadcast();
    return {};
  });
  route('DELETE', '/api/comments/:id', (c) => {
    const user = needUser(c), r = q('SELECT * FROM catch_comments WHERE id=?').get(c.params.id);
    if (!r) throw new HttpError(404, 'not_found');
    const owner = q('SELECT by_user FROM catches WHERE id=?').get(r.catch_id);
    if (r.user_id !== user.id && (!owner || owner.by_user !== user.id) && !isAdmin(user)) throw new HttpError(403, 'forbidden');
    if (r.user_id !== user.id && !(owner && owner.by_user === user.id)) audit(user, 'comment.delete', r.id, r.text.slice(0, 80));
    removeComment(r);
    broadcast();
    return {};
  });

  /* groups (private) */
  route('POST', '/api/groups', (c) => {
    const user = needUser(c), b = c.body;
    limit('w:' + user.id, 120, 60000);
    const name = str(b.name, { min: 1, max: 40, name: 'name' }), descr = str(b.desc, { max: 160, name: 'desc' });
    const want = Array.isArray(b.members) ? [...new Set(b.members.filter((x) => typeof x === 'string'))].slice(0, 50) : [];
    const id = rid();
    tx(db, () => {
      q('INSERT INTO groups(id,name,descr,owner,created_at) VALUES(?,?,?,?,?)').run(id, name, descr, user.id, nowISO());
      q('INSERT INTO group_members(group_id,user_id,joined_at) VALUES(?,?,?)').run(id, user.id, nowISO());
      for (const m of want) if (m !== user.id && q('SELECT 1 FROM users WHERE id=?').get(m)) q('INSERT OR IGNORE INTO group_members(group_id,user_id,joined_at) VALUES(?,?,?)').run(id, m, nowISO());
    });
    broadcast();
    return { id };
  });
  function ownGroup(c) {
    const user = needUser(c), g = q('SELECT * FROM groups WHERE id=?').get(c.params.id);
    if (!g || !isGroupMember(g.id, user.id)) throw new HttpError(404, 'not_found');
    return { user, g };
  }
  route('POST', '/api/groups/:id/members', (c) => {
    const { user, g } = ownGroup(c);
    if (g.owner !== user.id) throw new HttpError(403, 'forbidden');
    const uid = str(c.body.uid, { min: 1, max: 40, name: 'user' });
    if (!q('SELECT 1 FROM users WHERE id=?').get(uid)) throw new HttpError(404, 'no_user');
    if (!isGroupMember(g.id, uid)) { q('INSERT INTO group_members(group_id,user_id,joined_at) VALUES(?,?,?)').run(g.id, uid, nowISO()); addMessage('group-' + g.id, uid, '', 'added'); }
    broadcast();
    return {};
  });
  route('DELETE', '/api/groups/:id/members/:uid', (c) => {
    const { user, g } = ownGroup(c);
    const uid = c.params.uid;
    if (uid === user.id) {
      tx(db, () => {
        q('DELETE FROM group_members WHERE group_id=? AND user_id=?').run(g.id, uid);
        const next = q('SELECT user_id FROM group_members WHERE group_id=? ORDER BY joined_at LIMIT 1').get(g.id);
        if (!next) { q('DELETE FROM groups WHERE id=?').run(g.id); q('DELETE FROM messages WHERE room=?').run('group-' + g.id); q('DELETE FROM reads WHERE room=?').run('group-' + g.id); }
        else { if (g.owner === uid) q('UPDATE groups SET owner=? WHERE id=?').run(next.user_id, g.id); addMessage('group-' + g.id, uid, '', 'left'); }
      });
    } else {
      if (g.owner !== user.id) throw new HttpError(403, 'forbidden');
      if (isGroupMember(g.id, uid)) { q('DELETE FROM group_members WHERE group_id=? AND user_id=?').run(g.id, uid); addMessage('group-' + g.id, uid, '', 'left'); }
    }
    broadcast();
    return {};
  });

  /* chat */
  route('POST', '/api/rooms/:room/messages', (c) => {
    const user = needUser(c);
    limit('msg:' + user.id, 30, 10000);
    const room = resolveRoom(user, decodeURIComponent(c.params.room));
    const text = str(c.body.text, { min: 1, max: 1000, name: 'text' });
    const id = addMessage(room.internal, user.id, text, '');
    broadcast();
    return { id };
  });
  route('POST', '/api/rooms/:room/read', (c) => {
    const user = needUser(c);
    const room = resolveRoom(user, decodeURIComponent(c.params.room));
    const last = q('SELECT MAX(id) AS m FROM messages WHERE room=?').get(room.internal).m || 0;
    const upTo = Math.min(intIn(c.body.lastId ?? 0, 0, 2 ** 31, 'id'), last);
    const cur = q('SELECT last_id FROM reads WHERE room=? AND user_id=?').get(room.internal, user.id);
    if (!cur || cur.last_id < upTo) { q('INSERT INTO reads(room,user_id,last_id) VALUES(?,?,?) ON CONFLICT(room,user_id) DO UPDATE SET last_id=excluded.last_id').run(room.internal, user.id, upTo); broadcast(); }
    return {};
  });

  /* ---------- feedback (any signed-in user) ---------- */
  /* ---------- private map pins: only ever returned to the user who made them ---------- */
  const pinCoords = (b) => {
    const lat = Number(b.lat), lng = Number(b.lng);
    if (!validLat(lat) || !validLng(lng)) throw bad('invalid_coords');
    return [Math.round(lat * 1e5) / 1e5, Math.round(lng * 1e5) / 1e5];
  };
  route('POST', '/api/pins', (c) => {
    const user = needUser(c), b = c.body;
    limit('pin:' + user.id, 60, 60000);
    if (q('SELECT COUNT(*) AS n FROM pins WHERE user_id=?').get(user.id).n >= 200) throw bad('too_many_pins');
    const name = str(b.name, { min: 1, max: 40, name: 'name' }), note = str(b.note, { max: 300, name: 'note' });
    const [lat, lng] = pinCoords(b), id = rid();
    q('INSERT INTO pins(id,user_id,name,note,lat,lng,created_at) VALUES(?,?,?,?,?,?,?)').run(id, user.id, name, note, lat, lng, nowISO());
    return { id };
  });
  route('PATCH', '/api/pins/:id', (c) => {
    const user = needUser(c), b = c.body;
    const p = q('SELECT * FROM pins WHERE id=? AND user_id=?').get(c.params.id, user.id);
    if (!p) throw new HttpError(404, 'not_found');
    const name = 'name' in b ? str(b.name, { min: 1, max: 40, name: 'name' }) : p.name;
    const note = 'note' in b ? str(b.note, { max: 300, name: 'note' }) : p.note;
    const [lat, lng] = ('lat' in b || 'lng' in b) ? pinCoords({ lat: 'lat' in b ? b.lat : p.lat, lng: 'lng' in b ? b.lng : p.lng }) : [p.lat, p.lng];
    q('UPDATE pins SET name=?, note=?, lat=?, lng=? WHERE id=?').run(name, note, lat, lng, p.id);
    return {};
  });
  route('DELETE', '/api/pins/:id', (c) => {
    const user = needUser(c);
    q('DELETE FROM pins WHERE id=? AND user_id=?').run(c.params.id, user.id);
    return {};
  });

  /* ---------- sharing pins ---------- */
  const ownPin = (id, user) => { const p = q('SELECT * FROM pins WHERE id=? AND user_id=?').get(id, user.id); if (!p) throw new HttpError(404, 'not_found'); return p; };
  /* Give a user access to a pin. Returns true when this is a new share. */
  function sharePin(pin, toId, via) {
    const r = q('INSERT OR IGNORE INTO pin_shares(pin_id,to_user,via,created_at) VALUES(?,?,?,?)').run(pin.id, toId, via, nowISO());
    if (r.changes) notifyAdminsPinIfReady(pin.id);
    return r.changes > 0;
  }
  route('POST', '/api/pins/:id/share', (c) => {
    const user = needUser(c), p = ownPin(c.params.id, user);
    limit('pshare:' + user.id, 60, 60000);
    const to = String(c.body.to || '');
    const f = to !== user.id && friendRow(user.id, to);
    if (!f || f.status !== 'accepted') throw new HttpError(403, 'not_friends');
    if (sharePin(p, to, 'friend')) q('INSERT INTO inbox(user_id,kind,body,ref_text,created_at) VALUES(?,?,?,?,?)').run(to, 'pin_shared', user.nick + '|' + p.name, '', nowISO());
    broadcast();
    return {};
  });
  route('DELETE', '/api/pins/:id/share/:uid', (c) => {
    const user = needUser(c), p = ownPin(c.params.id, user);
    q('DELETE FROM pin_shares WHERE pin_id=? AND to_user=?').run(p.id, c.params.uid);
    broadcast();
    return {};
  });
  /* A link for one pin ({ pin: id }) or for all of your pins at the moment it is opened ({}). */
  route('POST', '/api/pin-links', (c) => {
    const user = needUser(c);
    limit('plink:' + user.id, 20, 3600000);
    let pinId = null;
    if (c.body.pin) pinId = ownPin(String(c.body.pin), user).id;
    else if (!q('SELECT 1 FROM pins WHERE user_id=?').get(user.id)) throw bad('no_pins');
    if (q('SELECT COUNT(*) n FROM pin_links WHERE user_id=?').get(user.id).n >= 30) throw bad('too_many_links');
    const old = q('SELECT token FROM pin_links WHERE user_id=? AND pin_id IS ?').get(user.id, pinId);
    if (old) return { token: old.token };
    const token = crypto.randomBytes(24).toString('hex');
    q('INSERT INTO pin_links(token,user_id,pin_id,created_at) VALUES(?,?,?,?)').run(token, user.id, pinId, nowISO());
    broadcast();
    return { token };
  });
  route('DELETE', '/api/pin-links/:token', (c) => {
    const user = needUser(c);
    q('DELETE FROM pin_links WHERE token=? AND user_id=?').run(c.params.token, user.id);
    broadcast();
    return {};
  });
  const linkPins = (l) => l.pin_id ? q('SELECT * FROM pins WHERE id=?').all(l.pin_id) : q('SELECT * FROM pins WHERE user_id=? ORDER BY created_at').all(l.user_id);
  /* Preview before accepting: who shared, how many pins and their names. No coordinates yet. */
  route('GET', '/api/pin-links/:token', (c) => {
    const user = needUser(c);
    limit('plinkview:' + user.id, 60, 60000);
    const l = q('SELECT * FROM pin_links WHERE token=?').get(c.params.token);
    if (!l) throw new HttpError(404, 'not_found');
    const owner = q('SELECT id,nick FROM users WHERE id=?').get(l.user_id), pins = linkPins(l);
    return { by: owner ? owner.nick : '', own: l.user_id === user.id, count: pins.length, names: pins.slice(0, 5).map((p) => p.name) };
  });
  route('POST', '/api/pin-links/:token/accept', (c) => {
    const user = needUser(c);
    limit('plinkacc:' + user.id, 30, 60000);
    const l = q('SELECT * FROM pin_links WHERE token=?').get(c.params.token);
    if (!l) throw new HttpError(404, 'not_found');
    if (l.user_id === user.id) throw bad('own_link');
    let added = 0;
    tx(db, () => { for (const p of linkPins(l)) if (sharePin(p, user.id, 'link')) added++; });
    broadcast();
    return { added };
  });
  /* the receiver's side: drop a shared pin from your map, or keep a private copy of it */
  route('DELETE', '/api/shared-pins/:id', (c) => {
    const user = needUser(c);
    q('DELETE FROM pin_shares WHERE pin_id=? AND to_user=?').run(c.params.id, user.id);
    broadcast();
    return {};
  });
  route('POST', '/api/shared-pins/:id/save', (c) => {
    const user = needUser(c);
    const p = q('SELECT p.* FROM pins p JOIN pin_shares s ON s.pin_id=p.id WHERE p.id=? AND s.to_user=?').get(c.params.id, user.id);
    if (!p) throw new HttpError(404, 'not_found');
    if (q('SELECT COUNT(*) AS n FROM pins WHERE user_id=?').get(user.id).n >= 200) throw bad('too_many_pins');
    const id = rid();
    q('INSERT INTO pins(id,user_id,name,note,lat,lng,created_at) VALUES(?,?,?,?,?,?,?)').run(id, user.id, p.name, p.note, p.lat, p.lng, nowISO());
    broadcast();
    return { id };
  });

  /* ---------- inbox (messages from admins) ---------- */
  route('POST', '/api/inbox/read', (c) => {
    const user = needUser(c);
    q('UPDATE inbox SET read_at=? WHERE user_id=? AND read_at IS NULL').run(nowISO(), user.id);
    return {};
  });
  route('DELETE', '/api/inbox/:id', (c) => {
    const user = needUser(c);
    q('DELETE FROM inbox WHERE id=? AND user_id=?').run(Number(c.params.id) || 0, user.id);
    broadcast();
    return {};
  });

  route('POST', '/api/feedback', (c) => {
    const user = needUser(c), b = c.body;
    limit('fb:' + user.id, 5, 3600000);
    const kind = ['bug', 'idea', 'other'].includes(b.kind) ? b.kind : null;
    if (!kind) throw bad('invalid_kind');
    const text = str(b.text, { min: 5, max: 2000, name: 'text' });
    const page = str(b.page, { max: 40, name: 'page' });
    const id = rid(), now = nowISO();
    q('INSERT INTO feedback(id,user_id,kind,text,page,lang,status,note,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id, user.id, kind, text, page, ['ja', 'vi'].includes(b.lang) ? b.lang : 'en', 'new', '', now, now);
    broadcast();
    return { id };
  });

  /* ---------- admin ---------- */
  const needAdmin = (c) => { const u = needUser(c); if (!isAdmin(u)) throw new HttpError(403, 'forbidden'); return u; };
  const needOwner = (c) => { const u = needUser(c); if (!isOwner(u)) throw new HttpError(403, 'forbidden'); return u; };
  const slug = (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

  /* One-time owner claim with the secret ADMIN_SETUP_CODE from the server's environment. Works only while there is no owner. */
  route('POST', '/api/admin/claim', (c) => {
    const user = needUser(c);
    limit('claim:' + c.ip, 5, 3600000);
    limit('claim:' + user.id, 5, 3600000);
    if (setupCode.length < 16) throw new HttpError(404, 'not_found');
    if (q("SELECT 1 FROM users WHERE role='owner'").get()) throw new HttpError(409, 'owner_exists');
    const a = crypto.createHash('sha256').update(String(c.body.code || '')).digest();
    const b = crypto.createHash('sha256').update(setupCode).digest();
    if (!crypto.timingSafeEqual(a, b)) throw new HttpError(403, 'bad_code');
    q("UPDATE users SET role='owner' WHERE id=?").run(user.id);
    audit(user, 'owner.claim', user.id, user.nick);
    broadcast();
    return {};
  });

  function candidateList() {
    const rows = q(`SELECT c.id,c.lat,c.lng,c.created_at, COUNT(h.id) n, COUNT(DISTINCT h.user_id) anglers, MAX(h.created_at) last,
      (SELECT MAX(k) FROM (SELECT COUNT(*) k FROM spot_hits WHERE cand_id=c.id GROUP BY user_id)) solo
      FROM candidates c JOIN spot_hits h ON h.cand_id=c.id WHERE c.status='watching' GROUP BY c.id HAVING anglers>=? OR solo>=? ORDER BY n DESC LIMIT 100`).all(MIN_ANGLERS, MIN_SOLO);
    if (!rows.length) return [];
    const spots = q('SELECT id,en,ja,pref,lat,lng FROM spots WHERE active=1 AND lat IS NOT NULL').all();
    return rows.map((r) => {
      let near = null, best = Infinity;
      for (const s of spots) { const d = kmBetween(r.lat, r.lng, s.lat, s.lng); if (d < best) { best = d; near = s; } }
      const photos = q("SELECT ca.photo FROM spot_hits h JOIN catches ca ON ca.id=h.catch_id WHERE h.cand_id=? AND ca.photo<>'' ORDER BY h.id DESC LIMIT 4").all(r.id).map((x) => '/uploads/' + x.photo);
      return { id: r.id, lat: Math.round(r.lat * 1e5) / 1e5, lng: Math.round(r.lng * 1e5) / 1e5, n: r.n, anglers: r.anglers, last: r.last, photos,
        near: near ? { id: near.id, en: near.en, ja: near.ja, km: Math.round(best * 10) / 10 } : null,
        type: osm.classify({}, r.lat, r.lng), pref: near ? near.pref : 'aichi' };
    });
  }
  /* Private pins that several different people have received. Only admins see this list. */
  function hotPinList() {
    return q(`SELECT p.id,p.name,p.note,p.lat,p.lng,p.created_at,u.nick, COUNT(DISTINCT s.to_user) n, MAX(s.created_at) last
      FROM pins p JOIN pin_shares s ON s.pin_id=p.id JOIN users u ON u.id=p.user_id WHERE p.admin_status='' GROUP BY p.id HAVING n>=? ORDER BY n DESC, last DESC LIMIT 100`).all(PIN_SHARE_MIN)
      .map((r) => ({ id: r.id, name: r.name, note: r.note, lat: r.lat, lng: r.lng, nick: r.nick, n: r.n, last: r.last }));
  }
  route('GET', '/api/admin/overview', (c) => {
    needAdmin(c);
    const count = (sql) => q(sql).get().n;
    const used = {};
    for (const r of q('SELECT spot AS s, COUNT(*) AS n FROM users GROUP BY spot').all()) used[r.s] = (used[r.s] || 0) + r.n;
    for (const r of q("SELECT spot AS s, COUNT(*) AS n FROM posts WHERE spot<>'custom' GROUP BY spot").all()) used[r.s] = (used[r.s] || 0) + r.n;
    const spots = q('SELECT * FROM spots ORDER BY pref, en').all().map((s) => ({ id: s.id, en: s.en, ja: s.ja, type: s.type, pref: s.pref, builtin: !!s.builtin, active: !!s.active, lat: s.lat, lng: s.lng, used: used[s.id] || 0 }));
    const feedback = q('SELECT f.*, u.nick FROM feedback f LEFT JOIN users u ON u.id=f.user_id ORDER BY f.created_at DESC LIMIT 300').all()
      .map((f) => ({ id: f.id, kind: f.kind, text: f.text, page: f.page, lang: f.lang, status: f.status, note: f.note, created_at: f.created_at, updated_at: f.updated_at, uid: f.user_id || '', nick: f.nick || '' }));
    return {
      counts: {
        users: count('SELECT COUNT(*) AS n FROM users'), posts: q('SELECT COUNT(*) AS n FROM posts WHERE date>=?').get(dayStr(0)).n,
        catches: count('SELECT COUNT(*) AS n FROM catches'), groups: count('SELECT COUNT(*) AS n FROM groups'), messages: count('SELECT COUNT(*) AS n FROM messages'),
        spots: count('SELECT COUNT(*) AS n FROM spots WHERE active=1'), reportsOpen: count("SELECT COUNT(*) AS n FROM reports WHERE status='open'"), candidatesReady: candidateList().length, hotPins: hotPinList().length, feedbackNew: count("SELECT COUNT(*) AS n FROM feedback WHERE status='new'"),
        newUsers7d: q('SELECT COUNT(*) AS n FROM users WHERE created_at>=?').get(new Date(Date.now() - 7 * 86400000).toISOString()).n
      },
      reports: q("SELECT r.*, u.nick AS rnick, h.nick AS hnick FROM reports r LEFT JOIN users u ON u.id=r.reporter LEFT JOIN users h ON h.id=r.handled_by ORDER BY (r.status='open') DESC, r.created_at DESC LIMIT 200").all()
        .map((r) => ({ id: r.id, type: r.type, target: r.target_id, reason: r.reason, note: r.note, status: r.status, created_at: r.created_at, handled_at: r.handled_at, reporter: r.rnick || '', handler: r.hnick || '', snap: JSON.parse(r.snapshot || '{}'), live: r.status === 'open' ? !!reportTarget(r.type, r.target_id) : false })),
      candidates: candidateList(), hotPins: hotPinList(), spots, feedback,
      admins: q("SELECT id,nick,role,created_at FROM users WHERE role IN ('admin','owner') ORDER BY role DESC, created_at").all(),
      audit: q('SELECT id,actor_nick,action,target,detail,created_at FROM audit_log ORDER BY id DESC LIMIT 60').all()
    };
  });

  function createSpot(user, b) {
    const en = str(b.en, { min: 2, max: 60, name: 'en' }), ja = str(b.ja, { min: 1, max: 60, name: 'ja' });
    if (!['s', 'b', 'f'].includes(b.type)) throw bad('invalid_type');
    if (!PREF_IDS.has(b.pref)) throw bad('invalid_pref');
    const lat = Number(b.lat), lng = Number(b.lng);
    if (!validLat(lat) || !validLng(lng)) throw bad('invalid_coords');
    const id = b.id ? str(b.id, { min: 2, max: 40, name: 'id' }) : slug(en);
    if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(id) || id === 'custom') throw bad('invalid_id');
    if (q('SELECT 1 FROM spots WHERE id=?').get(id)) throw new HttpError(409, 'id_taken');
    /* Tide numbers for a new spot start from a neighbour in the same prefecture. They are sample values, as for built-in spots. */
    const nb = q('SELECT mean,a,p,p2,p3 FROM spots WHERE pref=? AND type<>? ORDER BY builtin DESC, id LIMIT 1').get(b.pref, 'f') || q('SELECT mean,a,p,p2,p3 FROM spots LIMIT 1').get();
    const off = (D.hash(id) % 100) / 250;
    q('INSERT INTO spots(id,en,ja,type,pref,mean,a,p,p2,p3,lat,lng,builtin,active,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,1,?)').run(id, en, ja, b.type, b.pref, nb.mean, nb.a, nb.p + off, nb.p2 + off, nb.p3 + off, lat, lng, nowISO());
    audit(user, 'spot.add', id, en + ' / ' + ja);
    spotsRev = Date.now();
    return id;
  }
  route('POST', '/api/admin/spots', (c) => {
    const user = needAdmin(c);
    limit('w:' + user.id, 120, 60000);
    const id = createSpot(user, c.body);
    broadcast();
    return { id };
  });
  route('POST', '/api/admin/candidates/:id', (c) => {
    const user = needAdmin(c), b = c.body;
    limit('w:' + user.id, 120, 60000);
    const cand = q("SELECT * FROM candidates WHERE id=?").get(c.params.id);
    if (!cand) throw new HttpError(404, 'not_found');
    if (cand.status !== 'watching') throw new HttpError(409, 'already_handled');
    if (b.action === 'approve') {
      const spotId = createSpot(user, { en: b.en, ja: b.ja, type: b.type, pref: b.pref, lat: b.lat != null ? b.lat : cand.lat, lng: b.lng != null ? b.lng : cand.lng });
      q("UPDATE candidates SET status='approved', spot_id=?, handled_by=?, handled_at=? WHERE id=?").run(spotId, user.id, nowISO(), cand.id);
      audit(user, 'candidate.approve', cand.id, spotId);
    } else if (b.action === 'reject') {
      q("UPDATE candidates SET status='rejected', handled_by=?, handled_at=? WHERE id=?").run(user.id, nowISO(), cand.id);
      audit(user, 'candidate.reject', cand.id, '');
    } else throw bad('invalid_action');
    broadcast();
    return {};
  });

  /* Review of a popular shared pin: publish it as a public spot (with names the admin edits), or dismiss it. */
  route('POST', '/api/admin/pins/:id', (c) => {
    const user = needAdmin(c), b = c.body;
    limit('w:' + user.id, 120, 60000);
    const p = q('SELECT * FROM pins WHERE id=?').get(c.params.id);
    if (!p) throw new HttpError(404, 'not_found');
    if (p.admin_status) throw new HttpError(409, 'already_handled');
    if (b.action === 'publish') {
      const spotId = tx(db, () => {
        const id = createSpot(user, { en: b.en, ja: b.ja, type: b.type, pref: b.pref, lat: b.lat != null ? b.lat : p.lat, lng: b.lng != null ? b.lng : p.lng });
        q("UPDATE pins SET admin_status='published', spot_id=? WHERE id=?").run(id, p.id);
        q('INSERT INTO inbox(user_id,kind,body,ref_text,created_at) VALUES(?,?,?,?,?)').run(p.user_id, 'pin_public', String(b.en).trim(), p.name.slice(0, 200), nowISO());
        return id;
      });
      audit(user, 'pin.publish', p.id, spotId);
    } else if (b.action === 'dismiss') {
      q("UPDATE pins SET admin_status='dismissed' WHERE id=?").run(p.id);
      audit(user, 'pin.dismiss', p.id, '');
    } else throw bad('invalid_action');
    broadcast();
    return {};
  });

  route('PATCH', '/api/admin/spots/:id', (c) => {
    const user = needAdmin(c), b = c.body;
    limit('w:' + user.id, 120, 60000);
    const s = q('SELECT * FROM spots WHERE id=?').get(c.params.id);
    if (!s) throw new HttpError(404, 'not_found');
    const set = {};
    if ('en' in b) set.en = str(b.en, { min: 2, max: 60, name: 'en' });
    if ('ja' in b) set.ja = str(b.ja, { min: 1, max: 60, name: 'ja' });
    if ('type' in b) { if (!['s', 'b', 'f'].includes(b.type)) throw bad('invalid_type'); set.type = b.type; }
    if ('pref' in b) { if (!PREF_IDS.has(b.pref)) throw bad('invalid_pref'); set.pref = b.pref; }
    if ('lat' in b || 'lng' in b) {
      const lat = Number('lat' in b ? b.lat : s.lat), lng = Number('lng' in b ? b.lng : s.lng);
      if (!validLat(lat) || !validLng(lng)) throw bad('invalid_coords');
      set.lat = lat; set.lng = lng;
    }
    if ('active' in b) set.active = b.active ? 1 : 0;
    const keys = Object.keys(set);
    if (keys.length) {
      q(`UPDATE spots SET ${keys.map((k) => k + '=?').join(',')} WHERE id=?`).run(...keys.map((k) => set[k]), s.id);
      audit(user, 'spot.edit', s.id, keys.map((k) => k + '=' + set[k]).join(', '));
      spotsRev = Date.now();
      broadcast();
    }
    return {};
  });

  route('PATCH', '/api/admin/feedback/:id', (c) => {
    const user = needAdmin(c), b = c.body;
    const f = q('SELECT * FROM feedback WHERE id=?').get(c.params.id);
    if (!f) throw new HttpError(404, 'not_found');
    const status = 'status' in b ? (['new', 'in_progress', 'done', 'wontfix'].includes(b.status) ? b.status : (() => { throw bad('invalid_status'); })()) : f.status;
    const note = 'note' in b ? str(b.note, { max: 1000, name: 'note' }) : f.note;
    q('UPDATE feedback SET status=?, note=?, updated_at=? WHERE id=?').run(status, note, nowISO(), f.id);
    const replied = note !== f.note && note.length > 0 && !!f.user_id;
    if (replied) q('INSERT INTO inbox(user_id,kind,body,ref_text,created_at) VALUES(?,?,?,?,?)').run(f.user_id, 'admin_reply', note, f.text.slice(0, 200), nowISO());
    audit(user, 'feedback.update', f.id, status + (note !== f.note ? ' (reply)' : ''));
    broadcast();
    return {};
  });
  route('DELETE', '/api/admin/feedback/:id', (c) => {
    const user = needAdmin(c);
    const f = q('SELECT id FROM feedback WHERE id=?').get(c.params.id);
    if (!f) throw new HttpError(404, 'not_found');
    q('DELETE FROM feedback WHERE id=?').run(f.id);
    audit(user, 'feedback.delete', f.id, '');
    broadcast();
    return {};
  });

  /* Handle a report: delete the reported content (the author is told in their inbox) or dismiss the report. */
  route('POST', '/api/admin/reports/:id', (c) => {
    const user = needAdmin(c), b = c.body;
    const r = q('SELECT * FROM reports WHERE id=?').get(c.params.id);
    if (!r) throw new HttpError(404, 'not_found');
    if (r.status !== 'open') throw new HttpError(409, 'already_handled');
    if (!['remove', 'dismiss'].includes(b.action)) throw bad('invalid_action');
    const now = nowISO(), same = [r.type, r.target_id];
    if (b.action === 'remove') {
      const t = reportTarget(r.type, r.target_id);
      tx(db, () => {
        if (t) {
          if (r.type === 'post') removePost(t.row); else if (r.type === 'catch') removeCatch(t.row); else removeComment(t.row);
          if (t.author !== user.id) q('INSERT INTO inbox(user_id,kind,body,ref_text,created_at) VALUES(?,?,?,?,?)').run(t.author, 'moderation', r.type + '|' + r.reason, t.text.slice(0, 200), now);
        }
        q("UPDATE reports SET status='removed', handled_by=?, handled_at=? WHERE type=? AND target_id=? AND status='open'").run(user.id, now, ...same);
      });
      audit(user, 'report.remove', r.target_id, r.type + ' (' + r.reason + ')');
    } else {
      q("UPDATE reports SET status='dismissed', handled_by=?, handled_at=? WHERE type=? AND target_id=? AND status='open'").run(user.id, now, ...same);
      audit(user, 'report.dismiss', r.target_id, r.type);
    }
    broadcast();
    return {};
  });

  /* Owner-only: pull fishing spots from OpenStreetMap into the spot list (can take a minute). */
  /* The import runs in the background (it can take several minutes) and the page polls its status. */
  const impJob = { state: 'idle', total: osm.REGIONS.length, done: 0, found: 0, added: 0, duplicates: 0, unnamed: 0, failed: [], lastError: '', current: '', startedAt: null, finishedAt: null };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  /* Ask each Overpass server in turn for one box. */
  async function fetchBox(box) {
    const errs = [];
    for (const ep of osm.ENDPOINTS) {
      const host = new URL(ep).host, ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 80000);
      try {
        const text = await fetchText(osm.urlFor(ep, box), ctrl.signal);
        /* A busy server can answer with an XML/HTML error page even though JSON was asked for. */
        if (/^\s*</.test(text)) throw new Error((/(?:runtime|parse) error:[^<]*/i.exec(text) || ['error page'])[0].replace(/\s+/g, ' ').trim());
        const json = JSON.parse(text);
        if (!json || !Array.isArray(json.elements)) throw new Error('unexpected response');
        if (/runtime error|timed out|out of memory/i.test(json.remark || '')) throw new Error('server busy: ' + String(json.remark).slice(0, 60));
        return { json, errs };
      } catch (e) {
        const code = ctrl.signal.aborted ? 'timeout' : String(e.cause && e.cause.code || e.message).slice(0, 90);
        errs.push(host.replace(/^overpass[.-]?/, '').replace(/\.[a-z]+$/, '') + ': ' + code);
        console.warn('[osm] ' + box[0] + ' [' + box.slice(1).join(',') + '] via ' + host + ': ' + e.message + (e.cause && e.cause.code ? ' (' + e.cause.code + ')' : ''));
      } finally { clearTimeout(timer); }
    }
    return { json: null, errs };
  }
  function addSpots(json) {
    const { spots, unnamed } = osm.parseOverpass(json);
    const r = osm.importSpots(db, tx, spots);
    impJob.found += spots.length; impJob.unnamed += unnamed; impJob.added += r.added; impJob.duplicates += r.duplicates;
    if (r.added) { spotsRev = Date.now(); broadcast(); }
  }
  /* Try the whole region first. If every server fails, wait, then ask for it in four smaller boxes, each tried twice.
     errs is null on success, otherwise the errors from the last failed request; reached is true if any box came back. */
  async function importRegion(region, delay) {
    impJob.current = region[0];
    const whole = await fetchBox(region);
    if (whole.json) { addSpots(whole.json); return { errs: null, reached: true }; }
    /* Smaller boxes cannot help when every server refuses the request itself. */
    if (whole.errs.every((e) => /HTTP (401|403|406)$/.test(e))) return { errs: whole.errs, reached: false };
    let errs = null, lost = 0, reached = false;
    const parts = osm.quarters(region);
    for (let i = 0; i < parts.length && lost < 2; i++) {
      impJob.current = region[0] + ' ' + (i + 1) + '/' + parts.length;
      let got = null;
      for (let attempt = 0; attempt < 2 && !got; attempt++) {
        if (delay) await sleep(delay * (attempt ? 30 : 10));
        got = await fetchBox(parts[i]);
        if (!got.json) { errs = got.errs; got = null; }
      }
      if (got) { addSpots(got.json); reached = true; } else lost++;
    }
    return { errs: lost ? errs : null, reached };
  }
  /* Regions that failed last time go first, so they are not always the ones asked for after the servers have had enough. */
  function importOrder() {
    const last = q("SELECT detail FROM audit_log WHERE action='spots.import' ORDER BY id DESC LIMIT 1").get();
    const failed = ((last && /failed regions: ([A-Za-z,]+)/.exec(last.detail) || [])[1] || '').split(',');
    return [...osm.REGIONS].sort((a, b) => failed.includes(b[0]) - failed.includes(a[0]));
  }
  async function runImport(user) {
    const delay = opts.importDelayMs != null ? opts.importDelayMs : 2000;
    const reasons = new Map();   // error text -> regions that hit it
    try {
      let dead = 0;   // regions in a row that no server answered at all
      const fail = (name, why) => { impJob.failed.push(name); reasons.set(why, (reasons.get(why) || []).concat(name)); };
      for (const region of importOrder()) {
        /* Carrying on against servers that are not answering risks getting this server's address blocked. */
        if (dead >= 2) { fail(region[0], 'not tried'); impJob.done++; continue; }
        const { errs, reached } = await importRegion(region, delay);
        if (errs) { impJob.lastError = errs.join('; '); fail(region[0], impJob.lastError); }
        dead = reached ? 0 : dead + 1;
        impJob.done++;
        if (delay) await sleep(delay);
      }
      const why = [...reasons].map(([r, names]) => names.join(',') + ' = ' + r).join(' | ');
      audit(user, 'spots.import', 'osm', `found ${impJob.found}, added ${impJob.added}, failed regions: ${impJob.failed.join(',') || 'none'}` + (why ? ` (${why})` : ''));
    } catch (e) { console.warn('[osm] import crashed: ' + e.message); impJob.failed.push('internal'); }
    impJob.state = 'done'; impJob.current = ''; impJob.finishedAt = nowISO();
  }
  route('POST', '/api/admin/import-osm', (c) => {
    const user = needAdmin(c);
    if (!isOwner(user)) throw new HttpError(403, 'forbidden');
    if (impJob.state === 'running') throw new HttpError(409, 'import_running');
    Object.assign(impJob, { state: 'running', total: osm.REGIONS.length, done: 0, found: 0, added: 0, duplicates: 0, unnamed: 0, failed: [], lastError: '', current: '', startedAt: nowISO(), finishedAt: null });
    runImport(user);
    return { ...impJob };
  });
  route('GET', '/api/admin/import-osm', (c) => { needAdmin(c); return { ...impJob }; });

  /* The whitelist: only accounts whose role is admin or owner can use /api/admin. Only an owner can change it. */
  route('POST', '/api/admin/admins', (c) => {
    const user = needOwner(c);
    limit('w:' + user.id, 120, 60000);
    const nick = str(c.body.nick, { min: 2, max: 24, name: 'nick' });
    const t = q('SELECT * FROM users WHERE nick=?').get(nick);
    if (!t) throw new HttpError(404, 'no_user');
    if (t.role === 'user') { q("UPDATE users SET role='admin' WHERE id=?").run(t.id); audit(user, 'admin.add', t.id, t.nick); }
    broadcast();
    return {};
  });
  route('DELETE', '/api/admin/admins/:id', (c) => {
    const user = needOwner(c);
    const t = q('SELECT * FROM users WHERE id=?').get(c.params.id);
    if (!t) throw new HttpError(404, 'no_user');
    if (t.role === 'owner') throw new HttpError(409, 'cannot_remove_owner');
    if (t.role === 'admin') { q("UPDATE users SET role='user' WHERE id=?").run(t.id); audit(user, 'admin.remove', t.id, t.nick); }
    broadcast();
    return {};
  });

  route('GET', '/api/spots', () => ({ rev: spotsRev, spots: q('SELECT id,en,ja,type,pref,mean,a,p,p2,p3,lat,lng,src,active FROM spots ORDER BY pref, en').all().map((s) => ({ ...s, active: !!s.active })) }));

  /* Live tide (JMA) and weather (Open-Meteo) for one spot. Public data; cached on the server. */
  route('GET', '/api/forecast/:id', async (c) => {
    limit('fc:' + c.ip, 120, 600000);
    const s = q('SELECT id,type,lat,lng FROM spots WHERE id=?').get(c.params.id);
    if (!s) throw new HttpError(404, 'not_found');
    return marine.forecast(s);
  });

  route('GET', '/api/events', (c) => {
    c.res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    c.res.write('retry: 3000\n\n');
    clients.add(c.res);
    c.req.on('close', () => clients.delete(c.res));
    return Symbol.for('handled');
  });
  route('GET', '/api/health', () => ({ ok: true }));

  /* ---------- http plumbing ---------- */
  const SECURITY = {
    ...(cookieSecure ? { 'Strict-Transport-Security': 'max-age=15552000' } : {}),
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob: https://cyberjapandata.gsi.go.jp https://tiles.openfreemap.org; connect-src 'self' https://tiles.openfreemap.org; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
  };
  function send(res, status, obj, extra) {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY, ...extra });
    res.end(body);
  }
  function readBody(req, max = 3_000_000) {
    return new Promise((resolve, reject) => {
      let size = 0, over = false;
      const chunks = [];
      req.on('data', (ch) => { size += ch.length; if (size > max) over = true; else chunks.push(ch); });
      req.on('end', () => {
        if (over) return reject(new HttpError(413, 'too_large'));
        if (!chunks.length) return resolve({});
        try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8')); resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : {}); } catch (_) { reject(bad('bad_json')); }
      });
      req.on('error', reject);
    });
  }
  function serveFile(req, res, file, cache) {
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain', ...SECURITY }); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': cache, ...SECURITY });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).pipe(res);
    });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      const p = decodeURIComponent(url.pathname);
      if (p.startsWith('/api/')) {
        const user = userFromReq(req);
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          const origin = req.headers.origin;
          if (origin) { let host = ''; try { host = new URL(origin).host; } catch (_) {} if (host !== req.headers.host) throw new HttpError(403, 'bad_origin'); }
          if (!String(req.headers['content-type'] || '').startsWith('application/json')) throw new HttpError(415, 'json_required');
        }
        let hit = null, params = null;
        for (const r of routes) { if (r.method !== req.method) continue; const m = r.re.exec(p); if (m) { hit = r; params = m.groups || {}; break; } }
        if (!hit) throw new HttpError(404, 'not_found');
        const body = req.method === 'GET' || req.method === 'HEAD' ? {} : await readBody(req);
        const out = await hit.handler({ req, res, user, params, body, ip: clientIp(req), url });
        if (out === Symbol.for('handled')) return;
        return send(res, 200, out === undefined ? {} : out);
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method_not_allowed');
      if (p.startsWith('/uploads/')) {
        const name = p.slice(9);
        if (!/^[0-9a-f]{24}\.jpg$/.test(name)) { res.writeHead(404, SECURITY); return res.end(); }
        return serveFile(req, res, path.join(uploadDir, name), 'public, max-age=31536000, immutable');
      }
      const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
      const file = path.join(publicDir, rel);
      if (!file.startsWith(publicDir + path.sep)) { res.writeHead(404, SECURITY); return res.end(); }
      return serveFile(req, res, file, /\.(png|jpg|ico)$/.test(rel) ? 'public, max-age=86400' : 'no-cache');
    } catch (e) {
      if (e instanceof HttpError) return send(res, e.status, { error: e.code, message: e.message });
      console.error(e);
      return send(res, 500, { error: 'server_error' });
    }
  });

  return {
    server, db, dataDir,
    close() { clearInterval(sweep); clearInterval(beat); for (const r of clients) r.end(); clients.clear(); return new Promise((ok) => { server.close(() => { db.close(); ok(); }); server.closeAllConnections?.(); }); }
  };
}

module.exports = { createApp };

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const app = createApp();
  app.server.listen(port, process.env.HOST || '0.0.0.0', () => console.log(`Castomo is running on http://localhost:${port}  (data: ${app.dataDir})`));
  const stop = () => app.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
