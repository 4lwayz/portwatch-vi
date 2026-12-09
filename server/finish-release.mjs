// Finishes a site build on the VPS (run by portwatch-update after the build, before it goes live), so the
// server sends fewer bytes:
//   1. Files whose content is the same as in the live build keep their old modification time. nginx's ETag and
//      Last-Modified come from it, so a returning browser gets "304 Not Modified" instead of the whole file again.
//      Before this, every data commit (every 15 minutes or so) gave every file a new date.
//   2. Text files get .gz (gzip -9) and .br (Brotli 11) copies for nginx's gzip_static and brotli_static:
//      smaller than nginx compresses on the fly, and made once per content instead of once per request.
//   3. JPEG and PNG images of 30 KB or more get .avif and/or .webp copies (photo.jpg.avif, photo.jpg.webp).
//      nginx sends the smallest one the browser's Accept header allows, under the same address.
// Copies are kept in a cache folder by content hash (FINISH_CACHE, default /srv/portwatch/cache), so each is
// made once per content, and one that came out no smaller is remembered and not tried again.
//
// Usage: node server/finish-release.mjs <new build folder> [<live build folder>]
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const [out, live] = process.argv.slice(2);
if (!out) { console.error('usage: finish-release.mjs <new build> [<live build>]'); process.exit(2); }
const CACHE = process.env.FINISH_CACHE || '/srv/portwatch/cache';
fs.mkdirSync(CACHE, { recursive: true });
const touch = (p) => { const now = new Date(); fs.utimesSync(p, now, now); };

const TEXT = /\.(html|css|js|mjs|json|svg|xml|txt|webmanifest)$/i;
const IMAGE = /\.(jpe?g|png)$/i;
const MIN_TEXT = 1024;
const MIN_IMAGE = 30 * 1024;
const VARIANTS = /\.(gz|br|avif|webp)$/i;

const has = (cmd) => { try { execFileSync(cmd, ['-h'], { stdio: 'ignore' }); return true; } catch (e) { return e.code !== 'ENOENT'; } };
const tools = { avifenc: has('avifenc'), cwebp: has('cwebp') };

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile() && !VARIANTS.test(e.name)) yield p;
  }
}

// What each kind of file gets: [suffix, make(sourcePath, body) -> Buffer | null]
const textCopies = [
  ['.gz', (_, body) => zlib.gzipSync(body, { level: 9 })],
  ['.br', (_, body) => zlib.brotliCompressSync(body, { params: {
    [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
    [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length,
  } })],
];
function encode(cmd, args, dst) {
  try { execFileSync(cmd, args, { stdio: 'ignore', timeout: 120_000 }); return fs.readFileSync(dst); } catch { return null; } finally { fs.rmSync(dst, { force: true }); }
}
const imageCopies = (file) => {
  const photo = /\.jpe?g$/i.test(file);
  const list = [];
  // Photos: AVIF quality 42 looked the same as the JPEG on the Miami hero at about half the bytes.
  if (photo && tools.avifenc) list.push(['.avif', (src) => encode('avifenc', ['-q', '42', '-s', '6', '-j', '1', '--ignore-exif', '--ignore-xmp', src, `${src}.tmp.avif`], `${src}.tmp.avif`)]);
  // WebP for browsers without AVIF; PNGs (logos, icons) only losslessly, so edges stay sharp.
  if (tools.cwebp) list.push(['.webp', (src) => encode('cwebp', ['-quiet', '-metadata', 'none', ...(photo ? ['-q', '65', '-m', '6'] : ['-lossless', '-z', '9']), src, '-o', `${src}.tmp.webp`], `${src}.tmp.webp`)]);
  return list;
};

const count = { files: 0, kept: 0, made: 0, reused: 0, skipped: 0 };
for (const file of walk(out)) {
  count.files++;
  const rel = path.relative(out, file);
  const old = live ? path.join(live, rel) : null;
  const body = fs.readFileSync(file);
  let oldStat = null;
  try {
    const s = fs.statSync(old);
    if (s.size === body.length && fs.readFileSync(old).equals(body)) oldStat = s;
  } catch { /* new file */ }
  if (oldStat) { fs.utimesSync(file, oldStat.atime, oldStat.mtime); count.kept++; }

  let copies = [];
  if (TEXT.test(file) && body.length >= MIN_TEXT) copies = textCopies;
  else if (IMAGE.test(file) && body.length >= MIN_IMAGE) copies = imageCopies(file);
  const mtime = (oldStat || fs.statSync(file)).mtime;

  if (!copies.length) continue;
  const key = createHash('sha256').update(body).digest('hex').slice(0, 32);
  for (const [suffix, make] of copies) {
    const dst = file + suffix;
    const cached = path.join(CACHE, key + suffix);
    if (fs.existsSync(`${cached}.none`)) { count.skipped++; touch(`${cached}.none`); continue; }
    if (fs.existsSync(cached)) {
      count.reused++;
    } else {
      const packed = make(file, body);
      // Only worth keeping when clearly smaller than what it stands in for; remember when it isn't.
      if (!packed || packed.length > body.length * 0.9) { fs.writeFileSync(`${cached}.none`, ''); count.skipped++; continue; }
      fs.writeFileSync(cached, packed);
      count.made++;
    }
    touch(cached);
    fs.copyFileSync(cached, dst);
    fs.utimesSync(dst, mtime, mtime);
  }
}

// Forget copies no build has used for a week.
let pruned = 0;
for (const name of fs.readdirSync(CACHE)) {
  const p = path.join(CACHE, name);
  if (Date.now() - fs.statSync(p).mtimeMs > 7 * 864e5) { fs.rmSync(p, { force: true }); pruned++; }
}
console.log(`finish: ${count.files} files, ${count.kept} unchanged (dates kept), ${count.made} copies made, ${count.reused} reused, ${count.skipped} not worth it, ${pruned} old copies forgotten`);
