'use strict';
/*
 * Turn `osmium export -f geojsonseq -a type,id` output (one GeoJSON feature per line, on stdin)
 * into osm-data/spots.json, which the server imports. Run by .github/workflows/osm-data.yml.
 */
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { matches, KEPT_TAGS } = require('../osm.js');

/* Centre of the bounding box of any GeoJSON geometry. */
function centre(geometry) {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  (function walk(c) {
    if (typeof c[0] === 'number') { w = Math.min(w, c[0]); e = Math.max(e, c[0]); s = Math.min(s, c[1]); n = Math.max(n, c[1]); } else c.forEach(walk);
  })(geometry.coordinates);
  return { lat: Math.round((s + n) / 2 * 1e5) / 1e5, lon: Math.round((w + e) / 2 * 1e5) / 1e5 };
}

async function main() {
  const out = process.argv[2] || path.join(__dirname, '..', 'osm-data', 'spots.json');
  const min = Number(process.env.MIN_SPOTS) || 100;
  const found = new Map();
  for await (const line of readline.createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const text = line.replace(/^\x1e/, '').trim();
    if (!text) continue;
    const f = JSON.parse(text), p = f.properties || {};
    if (!matches(p)) continue;
    const tags = {};
    for (const k of KEPT_TAGS) if (p[k] != null) tags[k] = p[k];
    found.set(p['@type'] + '/' + p['@id'], { type: p['@type'], id: p['@id'], ...centre(f.geometry), tags });
  }
  /* A broken download or filter must not replace good data with next to nothing. */
  if (found.size < min) throw new Error('only ' + found.size + ' places matched (expected at least ' + min + ')');
  const elements = [...found.keys()].sort().map((k) => found.get(k));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, '{"generated":' + JSON.stringify(new Date().toISOString()) + ',"elements":[\n' + elements.map((x) => JSON.stringify(x)).join(',\n') + '\n]}\n');
  console.log(elements.length + ' places written to ' + out);
}
main().catch((e) => { console.error(e.message); process.exit(1); });
