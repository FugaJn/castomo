'use strict';
/* Admin-issued, single-use password reset codes. Only a hash is stored; the code is shown once to the admin. */
const crypto = require('node:crypto');
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; /* no 0/O, 1/I/L */
const TTL_MS = 60 * 60 * 1000;
const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const hashCode = (s) => crypto.createHash('sha256').update(norm(s)).digest('hex');
function makeCode() {
  let c = '';
  for (const b of crypto.randomBytes(10)) c += ALPHABET[b % ALPHABET.length];
  return c.slice(0, 5) + '-' + c.slice(5);
}
/* Creates (or replaces) the user's code and returns it with its expiry. */
function issue(db, userId, createdBy) {
  const code = makeCode(), now = new Date(), exp = new Date(now.getTime() + TTL_MS).toISOString();
  db.prepare('INSERT INTO reset_codes(user_id,code_hash,expires_at,created_by,created_at) VALUES(?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET code_hash=excluded.code_hash, expires_at=excluded.expires_at, created_by=excluded.created_by, created_at=excluded.created_at')
    .run(userId, hashCode(code), exp, createdBy || null, now.toISOString());
  return { code, expiresAt: exp };
}
module.exports = { issue, hashCode, norm };
