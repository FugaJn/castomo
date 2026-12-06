'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

process.env.ADMIN_SETUP_CODE = 'correct-horse-battery-staple';
const { createApp } = require('./server.js');
const { stripJpeg } = require('./jpeg.js');
const { backupDb } = require('./backup.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'castomo-p0-'));
const app = createApp({ dataDir: dir, trustProxy: true, trustHops: 1, fetchText: async () => { throw new Error('offline'); } });
let base;
test.before(async () => { await new Promise((ok) => app.server.listen(0, '127.0.0.1', ok)); base = 'http://127.0.0.1:' + app.server.address().port; });
test.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

function client(ip) {
  let cookie = '';
  const f = async (method, url, body, headers) => {
    const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(ip ? { 'x-forwarded-for': ip } : {}), ...(cookie ? { cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const sc = r.headers.getSetCookie?.() || [];
    if (sc.length) cookie = sc.map((s) => s.split(';')[0]).join('; ');
    let j = null; try { j = await r.json(); } catch (_) { /* no body */ }
    return { status: r.status, body: j };
  };
  f.clear = () => { cookie = ''; };
  return f;
}
const PW = 'Str0ng!Pass', PW2 = 'N3w!Passw0rd';
const owner = client('10.0.0.1'), ann = client('10.0.0.2'), ben = client('10.0.0.3'), cat = client('10.0.0.4'), anon = client('10.0.0.9');
let ids = {};

/* a tiny but structurally valid JPEG: SOI, JFIF, EXIF with fake GPS text, comment, scan data, EOI */
function jpegWith(exifText) {
  const seg = (m, payload) => { const b = Buffer.alloc(4 + payload.length); b[0] = 0xff; b[1] = m; b.writeUInt16BE(payload.length + 2, 2); payload.copy(b, 4); return b; };
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0')),
    seg(0xe1, Buffer.from('Exif\0\0' + exifText)),
    seg(0xfe, Buffer.from('secret comment')),
    seg(0xda, Buffer.from([1, 1, 0, 0, 63, 0])),
    Buffer.alloc(300, 0x11), Buffer.from([0xff, 0xd9])
  ]);
}
const dataUrl = (buf) => 'data:image/jpeg;base64,' + buf.toString('base64');

test('setup: users and an owner', async () => {
  for (const [c, n] of [[owner, 'owner1'], [ann, 'ann'], [ben, 'ben'], [cat, 'cat']]) {
    const r = await c('POST', '/api/register', { nick: n, password: PW }); assert.equal(r.status, 200, JSON.stringify(r.body)); ids[n] = r.body.id;
  }
  assert.equal((await owner('POST', '/api/admin/claim', { code: 'correct-horse-battery-staple' })).status, 200);
});

test('stripJpeg removes EXIF/comments, keeps JFIF and image data, rejects junk', () => {
  const src = jpegWith('GPSLatitude=35.1 GPSLongitude=136.9');
  const out = stripJpeg(src);
  assert.ok(!out.includes('GPSLatitude') && !out.includes('Exif') && !out.includes('secret comment'));
  assert.ok(out.includes('JFIF'));
  assert.ok(out.length < src.length);
  assert.deepEqual(out.subarray(-302), src.subarray(-302)); /* scan data and EOI unchanged */
  assert.throws(() => stripJpeg(Buffer.from('not a jpeg at all')));
  assert.throws(() => stripJpeg(src.subarray(0, 30)));
});

test('server strips GPS from uploaded photos', async () => {
  const r = await ann('POST', '/api/catches', { fish: 'aji', date: new Date().toISOString().slice(0, 10), loc: { k: 'area', v: 'aichi' }, photo: dataUrl(jpegWith('GPSLatitude=35.1')) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const st = await ann('GET', '/api/state');
  const file = path.join(dir, 'uploads', st.body.catches[0].photo.replace('/uploads/', ''));
  const saved = fs.readFileSync(file);
  assert.ok(!saved.includes('GPSLatitude') && !saved.includes('Exif'));
  assert.equal(saved[0], 0xff);
  assert.equal((await ann('POST', '/api/catches', { fish: 'aji', date: new Date().toISOString().slice(0, 10), loc: { k: 'area', v: 'aichi' }, photo: dataUrl(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(400, 7)])) })).status, 400);
});

test('logged-out visitors see no catches and only nicknames', async () => {
  const d = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
  assert.equal((await ann('POST', '/api/posts', { date: d, time: '06:00', spot: 'nagoya', meet: 'Station', fish: 'aji', transport: 'car', seats: 2 })).status, 200);
  const a = await anon('GET', '/api/state');
  assert.equal(a.body.catches.length, 0);
  assert.equal(a.body.posts.length, 1);
  assert.deepEqual(a.body.groups, []);
  for (const u of a.body.users) assert.ok(u.nick && u.bio === '' && u.name === '' && u.spot === '');
  assert.ok(a.body.users.length <= 1);
  const l = await ann('GET', '/api/state');
  assert.ok(l.body.catches.length >= 1 && l.body.users.length >= 4);
});

test('password reset: admin code, single use, expiry, sessions revoked', async () => {
  const other = client('10.0.0.5');
  assert.equal((await other('POST', '/api/login', { nick: 'ben', password: PW })).status, 200);
  assert.equal((await ben('POST', '/api/admin/reset-code', { nick: 'cat' })).status, 403); /* non-admin */
  assert.equal((await anon('POST', '/api/reset-password', { nick: 'ben', code: 'AAAAA-AAAAA', password: PW2 })).status, 403);
  const r = await owner('POST', '/api/admin/reset-code', { nick: 'ben' });
  assert.equal(r.status, 200); assert.match(r.body.code, /^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
  assert.equal((await anon('POST', '/api/reset-password', { nick: 'ben', code: r.body.code, password: 'weak' })).status, 400);
  assert.equal((await anon('POST', '/api/reset-password', { nick: 'cat', code: r.body.code, password: PW2 })).status, 403); /* wrong user */
  const ok = await anon('POST', '/api/reset-password', { nick: 'ben', code: r.body.code.toLowerCase().replace('-', ' '), password: PW2 });
  assert.equal(ok.status, 200);
  assert.equal((await anon('POST', '/api/reset-password', { nick: 'ben', code: r.body.code, password: PW })).status, 403); /* single use */
  assert.equal((await other('GET', '/api/me/history')).status, 401); /* old sessions revoked */
  anon.clear();
  assert.equal((await client('10.0.0.6')('POST', '/api/login', { nick: 'ben', password: PW })).status, 401);
  assert.equal((await ben('POST', '/api/login', { nick: 'ben', password: PW2 })).status, 200);
  /* expiry */
  const r2 = await owner('POST', '/api/admin/reset-code', { nick: 'ben' });
  app.db.prepare("UPDATE reset_codes SET expires_at='2000-01-01T00:00:00.000Z'").run();
  assert.equal((await client('10.0.0.7')('POST', '/api/reset-password', { nick: 'ben', code: r2.body.code, password: PW })).status, 403);
  /* a plain admin cannot reset an owner */
  assert.equal((await owner('POST', '/api/admin/admins', { nick: 'cat' })).status, 200);
  assert.equal((await cat('POST', '/api/admin/reset-code', { nick: 'owner1' })).status, 403);
  assert.equal((await cat('POST', '/api/admin/reset-code', { nick: 'ann' })).status, 200);
});

test('changing your password signs out your other devices', async () => {
  const d2 = client('10.0.0.8');
  assert.equal((await d2('POST', '/api/login', { nick: 'ann', password: PW })).status, 200);
  assert.equal((await ann('PATCH', '/api/me', { password: PW2, currentPassword: PW })).status, 200);
  assert.equal((await d2('GET', '/api/me/history')).status, 401);
  assert.equal((await ann('GET', '/api/me/history')).status, 200);
});

test('rate limits use the proxy-appended address, not a forged one', async () => {
  let last = 0;
  for (let i = 0; i < 32; i++) last = (await anon('POST', '/api/login', { nick: 'nobody' + i, password: 'x' }, { 'x-forwarded-for': `6.6.6.${i}, 7.7.7.7` })).status;
  assert.equal(last, 429); /* every request came from 7.7.7.7 as far as the trusted proxy is concerned */
});

test('trips: leave frees the ride seat, host can remove, edit guards seats, cancel notifies', async () => {
  const d = new Date(Date.now() + 6 * 86400000).toISOString().slice(0, 10);
  const mk = await ann('POST', '/api/posts', { date: d, time: '05:00', spot: 'nagoya', meet: 'Gate', fish: 'aji', transport: 'car', seats: 2 });
  const pid = mk.body.id;
  const seats = async () => (await ann('GET', '/api/state')).body.posts.find((p) => p.id === pid);
  /* ben and cat both need a ride and are accepted */
  for (const c of [ben, cat]) assert.equal((await c('POST', `/api/posts/${pid}/join`, { needRide: true })).status, 200);
  const ids2 = { ben: ids.ben, cat: ids.cat };
  for (const u of Object.values(ids2)) assert.equal((await ann('POST', `/api/posts/${pid}/accept`, { uid: u })).status, 200);
  assert.equal((await seats()).seatsFree, 0);
  assert.equal((await ben('POST', `/api/posts/${pid}/leave`)).status, 200);
  let p = await seats(); assert.equal(p.seatsFree, 1); assert.ok(!p.members.includes(ids.ben));
  assert.equal((await ann('POST', `/api/posts/${pid}/leave`)).status, 409); /* host */
  assert.equal((await ben('DELETE', `/api/posts/${pid}/members/${ids.cat}`)).status, 403);
  assert.equal((await ann('PATCH', `/api/posts/${pid}`, { seats: 0 })).status, 409); /* one seat still taken */
  assert.equal((await ann('PATCH', `/api/posts/${pid}`, { seats: 4, meet: 'North gate', time: '05:30' })).status, 200);
  p = await seats(); assert.equal(p.seats, 4); assert.equal(p.seatsFree, 3); assert.equal(p.time, '05:30');
  assert.equal((await ben('PATCH', `/api/posts/${pid}`, { note: 'x' })).status, 403);
  assert.equal((await ann('PATCH', `/api/posts/${pid}`, { date: '2001-01-01' })).status, 400);
  assert.equal((await ann('DELETE', `/api/posts/${pid}/members/${ids.cat}`)).status, 200);
  p = await seats(); assert.equal(p.seatsFree, 4); assert.deepEqual(p.members, [ids.ann]);
  const inbox = (await cat('GET', '/api/state')).body.inbox.map((i) => i.kind);
  assert.ok(inbox.includes('trip_removed'));
  /* cancel notifies remaining members */
  await ben('POST', `/api/posts/${pid}/join`, {}); await ann('POST', `/api/posts/${pid}/accept`, { uid: ids.ben });
  assert.equal((await ann('DELETE', `/api/posts/${pid}`)).status, 200);
  assert.ok((await ben('GET', '/api/state')).body.inbox.some((i) => i.kind === 'trip_cancelled'));
});

test('direct messages are listed through dm_rooms for both people', async () => {
  assert.equal((await ben('POST', `/api/rooms/dm-${ids.cat}/messages`, { text: 'hi' })).status, 200);
  const a = (await ben('GET', '/api/state')).body.rooms, b = (await cat('GET', '/api/state')).body.rooms;
  assert.ok(a['dm-' + ids.cat] && b['dm-' + ids.ben]);
  assert.equal(b['dm-' + ids.ben].messages[0].x, 'hi');
});

test('backup produces a verified, openable copy and prunes old ones', () => {
  const out = path.join(dir, 'bk');
  for (let i = 0; i < 4; i++) backupDb(dir, out, 3, new Date(Date.UTC(2026, 0, 1, 0, 0, i)));
  const files = fs.readdirSync(out).filter((f) => f.endsWith('.db')).sort();
  assert.equal(files.length, 3);
  const copy = new DatabaseSync(path.join(out, files[files.length - 1]), { readOnly: true });
  assert.ok(copy.prepare('SELECT COUNT(*) n FROM users').get().n >= 4);
  copy.close();
});
