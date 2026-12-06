// Generates the per-build GPU rankings: node scripts/runit-rank.mjs [data/community.json] [out-dir]
// Writes gpu-rank-by-build.json, gpu-rank-by-build.csv and GPU_RANK_POR_PROJETO.md.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { rankGpus, baseline, TIERS, tierOf, estimate, compareBuilds, placeIn, upgradeStep, GPUS } from '../assets/js/runit-engine.js';
import { buildHardwareDb } from '../assets/js/hardware-db.js';

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const FULL = process.argv.includes('--full');
const src = args[0] || 'data/community.json';
const out = args[1] || 'out';
mkdirSync(out, { recursive: true });
const community = JSON.parse(readFileSync(src, 'utf8'));
const dataDir = dirname(src);
const gpusJson = existsSync(join(dataDir, 'gpus.json')) ? JSON.parse(readFileSync(join(dataDir, 'gpus.json'), 'utf8')) : null;
const cpusJson = existsSync(join(dataDir, 'cpus.json')) ? JSON.parse(readFileSync(join(dataDir, 'cpus.json'), 'utf8')) : null;
const db = gpusJson || cpusJson ? buildHardwareDb({ gpusJson, cpusJson }) : null;
const tierLabel = (k) => TIERS.find((t) => t.key === k).label['pt-BR'];

const result = { generatedFrom: { updated: community.updated, reference: community.reference, totals: community.totals }, builds: {} };
const skipped = [];
for (const [id, entry] of Object.entries(community.builds)) {
  const modes = {};
  for (const mode of ['off', 'on']) {
    const r = rankGpus(entry, id, mode, FULL ? { fullCatalog: true } : {}, db);
    if (r) modes[mode] = r;
  }
  if (!Object.keys(modes).length) { skipped.push({ id, name: entry.name, why: 'sem fps por fabricante em nenhum modo' }); continue; }
  result.builds[id] = { name: entry.name, repo: entry.repo, publishedMode: entry.rt, labScore: entry.lab.score, testers: entry.testers, modes };
}
writeFileSync(`${out}/gpu-rank-by-build.json`, JSON.stringify({ ...result, skipped }, null, 1));

// CSV: one row per build × mode × card
const csv = ['build_id,build,rt,source,rank,gpu,vendor,vram_gb,fps,fps_low,fps_high,tier,confidence,flags'];
for (const [id, b] of Object.entries(result.builds)) for (const [mode, r] of Object.entries(b.modes)) for (const x of r.ranked) {
  csv.push([id, `"${b.name}"`, mode, r.source, x.rank, `"${x.gpu}"`, x.vendor, x.vram, x.fps, x.low, x.high, x.tier, x.confidence, `"${x.flags.join(' ')}"`].join(','));
}
writeFileSync(`${out}/gpu-rank-by-build.csv`, csv.join('\n'));

// Markdown appendix
const md = [];
md.push('# Rank interno de placas de vídeo por projeto (build)', '');
md.push(`Fonte: \`data/community.json\` atualizado em **${community.updated}** · referência: ${community.reference} · ${community.totals.testers} testers, ${community.totals.reports} reports.`, '');
md.push('> **Isto é um rank MODELADO, não medido placa a placa.** `community.json` só tem 1 fps por build/modo (já normalizado para a PC de referência) e o fps por fabricante. Cada placa recebe o fps do fabricante dela na build, movido pela curva calibrada nos reports reais do Lab (índice^0,56), mais ajuste de VRAM. Placas de um fabricante sem nenhum report na build **não entram no rank** (ficam em "sem teste").', '');
md.push('Legenda de faixas: ' + TIERS.map((t) => `**${t.label['pt-BR']}** ≥${t.min} fps`).join(' · '), '');
md.push('Confiança: **alta** = fps medido + fabricante com ≥20 reports e ≥50 testers; **média** = medido, fabricante com 5–19 reports; **baixa** = fps provisório (build ainda sem fps publicado) ou fabricante com 3–4 reports.', '');

// summary table
md.push('## Resumo: 1 linha por build e modo de RT', '');
md.push('| Build | RT | Base | fps ref. (RTX 4070) | VRAM nec. | Placas no rank | #1 | Última | Sem teste |', '|---|---|---|---:|---:|---:|---|---|---:|');
const buildOrder = Object.entries(result.builds).sort((a, b) => b[1].labScore - a[1].labScore);
for (const [id, b] of buildOrder) for (const [mode, r] of Object.entries(b.modes)) {
  const top = r.ranked[0], last = r.ranked[r.ranked.length - 1];
  md.push(`| ${b.name} | ${mode === 'on' ? 'ligado' : 'desligado'} | ${r.source === 'measured' ? 'medido' : 'provisório'} | ${r.baseFps} | ${r.vramNeed ?? '–'} | ${r.total} | ${top.gpu} (${top.fps}) | ${last.gpu} (${last.fps}) | ${r.untested.length} |`);
}
md.push('');
if (skipped.length) {
  md.push('### Builds sem rank (dados insuficientes)', '');
  for (const s of skipped) md.push(`- **${s.name}** (\`${s.id}\`): ${s.why}.`);
  md.push('');
}

md.push('## Rank completo por build', '');
md.push('Cada bloco abre para a tabela inteira. `#` empata quando o fps arredondado é igual. `fps` é o estimado a 1440p→4K sem frame generation, CPU de referência (Ryzen 7 7700X), 32 GB de RAM.', '');
for (const [id, b] of buildOrder) {
  md.push(`### ${b.name} \`${id}\``, '');
  md.push(`Lab score ${b.labScore} · ${b.testers} testers${b.repo ? ` · \`${b.repo}\`` : ''} · modo publicado: RT ${b.publishedMode === 'on' ? 'ligado' : 'desligado'}`, '');
  for (const [mode, r] of Object.entries(b.modes)) {
    md.push(`<details><summary><b>RT ${mode === 'on' ? 'ligado' : 'desligado'}</b> · ${r.source === 'measured' ? 'fps medido' : 'fps PROVISÓRIO'} ${r.baseFps} na PC de referência · ${r.total} placas ranqueadas · ${r.untested.length} sem teste</summary>`, '');
    md.push('| # | Placa | VRAM | fps | Faixa | Intervalo | Conf. | Notas |', '|---:|---|---:|---:|---|---|---|---|');
    const note = (f) => ({ vram: 'VRAM curta', ram: 'RAM curta', cpu: 'CPU limita', 'vram-headroom': 'folga de VRAM', provisional: 'provisório', 'thin-brand': 'poucos reports' }[f] || f);
    for (const x of r.ranked) md.push(`| ${x.rank} | ${x.gpu} | ${x.vram} GB | ${x.fps} | ${tierLabel(x.tier)} | ${x.low}–${x.high} | ${{ high: 'alta', medium: 'média', low: 'baixa' }[x.confidence]} | ${x.flags.filter((f) => f !== 'vram-headroom').map(note).join(', ')} |`);
    const vend = [...new Set(r.untested.map((u) => u.vendor))];
    if (r.untested.length) md.push('', `Sem teste (${vend.join(', ')}): ${r.untested.length} placas fora do rank${r.untested[0].status === 'os' ? ' (build só de Linux e a PC era Windows)' : ''}.`);
    md.push('', '</details>', '');
  }
}
writeFileSync(`${out}/GPU_RANK_POR_PROJETO.md`, md.join('\n'));

// ---- sanity checks printed for the author ----
const ids = Object.keys(result.builds);
console.log('builds com rank:', ids.length, '| sem rank:', skipped.length, skipped.map((s) => s.id).join(', '));
console.log('placas na lista:', GPUS.length, db ? `| hardware-db: ${db.counts.allGpus} GPUs, ${db.counts.allCpus} CPUs` : '');
// 1. the RTX 4070 on the reference PC equals the build's brand frame rate (shrunk): where the brand gap is big, say so
let wide = 0;
for (const [id, b] of Object.entries(result.builds)) for (const [mode, r] of Object.entries(b.modes)) {
  const e = estimate(community.builds[id], id, mode, { gpu: 'RTX 4070', cpu: 'Ryzen 7 7700X', ram: 32, os: 'Windows 11' });
  if (e.ok && Math.abs(Math.log(e.fps / r.baseFps)) > Math.log(2)) wide++;
}
console.log('builds/modos em que a RTX 4070 fica >2x longe do fps base (fabricantes muito diferentes):', wide);
// 2. within a brand, rank must follow the index except where VRAM penalty reorders it: count inversions
let inv = 0, pairs = 0;
for (const b of Object.values(result.builds)) for (const r of Object.values(b.modes)) {
  for (let i = 0; i < r.ranked.length; i++) for (let j = i + 1; j < r.ranked.length; j++) {
    const a = r.ranked[i], c = r.ranked[j];
    if (a.vendor !== c.vendor) continue;
    pairs++; if (a.index < c.index - 1e-9) inv++;
  }
}
console.log(`inversões de índice dentro do mesmo fabricante: ${inv} de ${pairs} pares (${(100 * inv / pairs).toFixed(2)}%)`);
// 3. how different are the rankings between builds? Spearman on cards ranked in both
const spearman = (A, B) => {
  const names = A.ranked.map((x) => x.gpu).filter((n) => B.ranked.some((y) => y.gpu === n));
  if (names.length < 20) return null;
  const rk = (R) => new Map(R.ranked.filter((x) => names.includes(x.gpu)).map((x, i) => [x.gpu, i + 1]));
  const a = rk(A), b = rk(B); const n = names.length;
  const d2 = names.reduce((s, g) => s + (a.get(g) - b.get(g)) ** 2, 0);
  return 1 - (6 * d2) / (n * (n * n - 1));
};
const flat = ids.map((id) => [id, result.builds[id].modes[result.builds[id].publishedMode] || Object.values(result.builds[id].modes)[0]]);
let lo = { s: 2 }, count = 0, sum = 0;
for (let i = 0; i < flat.length; i++) for (let j = i + 1; j < flat.length; j++) {
  const s = spearman(flat[i][1], flat[j][1]); if (s == null) continue; count++; sum += s;
  if (s < lo.s) lo = { s, a: flat[i][0], b: flat[j][0] };
}
console.log(`Spearman médio entre builds: ${(sum / count).toFixed(3)} (${count} pares) · mínimo ${lo.s.toFixed(3)} (${lo.a} × ${lo.b})`);
// 4. extremes
const flatAll = [];
for (const [id, b] of Object.entries(result.builds)) for (const [mode, r] of Object.entries(b.modes)) flatAll.push([id, mode, r.source, r.ranked[0].gpu, r.ranked[0].fps]);
flatAll.sort((a, b) => b[4] - a[4]);
console.log('top 5 fps:', flatAll.slice(0, 5).map((x) => x.join(' ')).join(' | '));
// 5. example PC
const pc = { gpu: 'RTX 3060 12GB', cpu: 'Ryzen 5 5600', ram: 16, os: 'Windows 11' };
const cmp = compareBuilds(community, pc);
console.log('RTX 3060 12GB / 5600 / 16GB:', cmp.ok.slice(0, 6).map((r) => `${r.name} RT${r.mode} ${r.fps}`).join(' | '));
console.log('blocked:', cmp.blocked.length, 'nodata:', cmp.nodata.length);
