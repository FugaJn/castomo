'use strict';
/*
 * Remove metadata (EXIF incl. GPS, XMP, IPTC, comments) from a JPEG without re-encoding it.
 * Walks the marker segments up to the start-of-scan and copies the image data unchanged.
 * Kept: APP0 (JFIF) and APP2 (ICC colour profile), which carry no personal data.
 * Throws on anything that is not a well-formed JPEG header.
 */
function stripJpeg(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error('not a jpeg');
  const out = [buf.subarray(0, 2)];
  let i = 2;
  for (;;) {
    if (i + 4 > buf.length) throw new Error('truncated jpeg');
    if (buf[i] !== 0xff) throw new Error('bad marker');
    let m = buf[i + 1];
    while (m === 0xff) { i++; if (i + 1 >= buf.length) throw new Error('truncated jpeg'); m = buf[i + 1]; } /* fill bytes */
    if (m === 0xd9) { out.push(buf.subarray(i)); break; } /* EOI before any scan */
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { out.push(buf.subarray(i, i + 2)); i += 2; continue; } /* no length field */
    const len = buf.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > buf.length) throw new Error('bad segment length');
    const seg = buf.subarray(i, i + 2 + len);
    const dropped = m === 0xfe || (m >= 0xe1 && m <= 0xef && m !== 0xe2);
    if (!dropped) out.push(seg);
    i += 2 + len;
    if (m === 0xda) { out.push(buf.subarray(i)); break; } /* start of scan: the rest is image data */
  }
  return Buffer.concat(out);
}
module.exports = { stripJpeg };
