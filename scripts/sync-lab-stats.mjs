// Syncs public per-build Lab hardware statistics from /api/lab/stats/<id> into data/hardware-tests.json
// so Run It has real tested-GPU medians, VRAM/RAM telemetry, and individual community reports even on static hosts.
// Usage: node scripts/sync-lab-stats.mjs [data/community.json] [data/hardware-tests.json]
import { readFileSync, writeFileSync } from 'node:fs';

const src = process.argv[2] || 'data/community.json';
const dst = process.argv[3] || 'data/hardware-tests.json';
const apiBase = (process.env.LAB_STATS_API || 'https://portwatch-vi.xyz/api/lab/stats').replace(/\/$/, '');

const community = JSON.parse(readFileSync(src, 'utf8'));
const ids = Object.keys(community.builds || {});
const builds = {};
let totalRecent = 0;

await Promise.all(ids.map(async (id) => {
  try {
    const res = await fetch(`${apiBase}/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(12000) });
    if (!res.ok) return;
    const d = await res.json();
    const packMode = (m) => ({
      reports: m?.reports ?? 0,
      hours: m?.hours ?? 0,
      crashesPerHour: m?.crashes?.perHour ?? null,
      fps: {
        n: m?.fps?.n ?? 0,
        median: m?.fps?.median ?? null,
        p25: m?.fps?.p25 ?? null,
        p75: m?.fps?.p75 ?? null,
        low: m?.fps?.low ?? null,
      },
      byCard: m?.fps?.byCard || [],
      byCpu: m?.fps?.byCpu || [],
      vramByCap: m?.vram?.byCap || [],
      ramByCap: m?.ram?.byCap || [],
    });
    builds[id] = {
      name: d.build?.name || community.builds[id]?.name || id,
      totals: d.totals || { testers: 0, reports: 0 },
      modes: {
        off: packMode(d.modes?.off),
        on: packMode(d.modes?.on),
      },
      sameCards: d.sameCards || [],
      recent: d.recent || [],
    };
    totalRecent += (d.recent || []).length;
  } catch (err) {
    console.warn(`Skipped ${id}: ${err.message}`);
  }
}));

const out = { updated: new Date().toISOString(), builds };
writeFileSync(dst, `${JSON.stringify(out)}\n`);
console.log(`Synced ${Object.keys(builds).length}/${ids.length} builds (${totalRecent} recent reports) -> ${dst}`);
