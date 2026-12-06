#!/usr/bin/env node
'use strict';
/*
 * Consistent backup of the Castomo database while the server is running.
 *   node backup.js [outdir]        (DATA_DIR as for the server; default outdir: <DATA_DIR>/backups)
 * Uses SQLite's VACUUM INTO, which produces a clean snapshot (copying a live WAL database file can give a broken copy).
 * Keeps the newest KEEP snapshots (default 14). Photos are not copied here: they are never modified after upload,
 * so deploy/backup.sh syncs the uploads folder separately.
 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function backupDb(dataDir, outDir, keep = 14, now = new Date()) {
  const src = path.join(dataDir, 'castomo.db');
  if (!fs.existsSync(src)) throw new Error('no database at ' + src);
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const out = path.join(outDir, `castomo-${stamp}.db`);
  if (fs.existsSync(out)) throw new Error('backup already exists: ' + out);
  const db = new DatabaseSync(src);
  try {
    db.exec('PRAGMA busy_timeout=10000');
    db.prepare('VACUUM INTO ?').run(out);
  } finally { db.close(); }
  /* verify the copy opens and passes an integrity check before trusting it */
  const chk = new DatabaseSync(out, { readOnly: true });
  try { const r = chk.prepare('PRAGMA integrity_check').get(); if (r.integrity_check !== 'ok') throw new Error('integrity check failed: ' + r.integrity_check); } finally { chk.close(); }
  const old = fs.readdirSync(outDir).filter((f) => /^castomo-\d{8}T\d{6}Z\.db$/.test(f)).sort().reverse().slice(keep);
  for (const f of old) fs.rmSync(path.join(outDir, f), { force: true });
  return { file: out, removed: old.length };
}
module.exports = { backupDb };

if (require.main === module) {
  const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
  const outDir = path.resolve(process.argv[2] || path.join(dataDir, 'backups'));
  try {
    const r = backupDb(dataDir, outDir, Number(process.env.KEEP) || 14);
    console.log('Backup written: ' + r.file + (r.removed ? ` (removed ${r.removed} old)` : ''));
  } catch (e) { console.error('Backup FAILED: ' + e.message); process.exit(1); }
}
