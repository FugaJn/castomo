#!/usr/bin/env node
'use strict';
/*
 * One-off: remove EXIF/GPS and other metadata from photos that were uploaded before the server did this itself.
 *   node strip-uploads.js            dry run: lists how many files would change
 *   node strip-uploads.js --apply    rewrites changed files (writes a temp file, then renames)
 * Image pixels are untouched (no re-encoding). Run a backup first (node backup.js plus a copy of the uploads folder).
 */
const fs = require('node:fs');
const path = require('node:path');
const { stripJpeg } = require('./jpeg.js');
const dir = path.join(path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data')), 'uploads');
const apply = process.argv.includes('--apply');
let total = 0, changed = 0, saved = 0, bad = 0;
for (const f of fs.readdirSync(dir)) {
  if (!/^[0-9a-f]{24}\.jpg$/.test(f)) continue;
  total++;
  const p = path.join(dir, f), buf = fs.readFileSync(p);
  let out; try { out = stripJpeg(buf); } catch (_) { bad++; console.warn('skipped (not a clean JPEG): ' + f); continue; }
  if (out.length === buf.length) continue;
  changed++; saved += buf.length - out.length;
  if (apply) { const tmp = p + '.tmp'; fs.writeFileSync(tmp, out); fs.renameSync(tmp, p); }
}
console.log(`${total} photos checked, ${changed} ${apply ? 'cleaned' : 'would be cleaned'} (${saved} bytes of metadata), ${bad} skipped.${apply ? '' : ' Re-run with --apply to rewrite them.'}`);
