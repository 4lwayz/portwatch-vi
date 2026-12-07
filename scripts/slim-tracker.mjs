// Writes the copy of tracker.json the homepage fetches: everything except the scout's own bookkeeping,
// which no page reads (#350). The full file stays public at data/tracker.json (the footer links to it).
//
//   node scripts/slim-tracker.mjs _site
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// Written by the scout for its next run, never read by the site. `ignored` alone is half the file.
const SCOUT_ONLY = ['ignored', 'candidates', 'flagged', 'dmca'];

const root = process.argv[2] ?? '_site';
const data = JSON.parse(await readFile(new URL('../data/tracker.json', import.meta.url), 'utf8'));
const before = JSON.stringify(data).length;
for (const key of SCOUT_ONLY) delete data[key];
const out = join(root, 'data', 'tracker-site.json');
await mkdir(dirname(out), { recursive: true });
await writeFile(out, JSON.stringify(data));
console.log(`Wrote ${out}: ${Math.round(before / 1024)} KB -> ${Math.round(JSON.stringify(data).length / 1024)} KB`);
