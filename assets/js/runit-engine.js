// PortWatch "Run It" engine: given a PC (GPU, CPU, RAM, OS) it estimates how every community build runs on it,
// and ranks every graphics card in lab-hardware.js for each build.
// Dependency-free like lab-engine.js: it runs in the browser (lab/runit.html), in a Cloudflare Function and in Node
// (scripts/runit-rank.mjs). It reads data/community.json (scoreBuilds' output) and never writes anything.
//
// Why a model and not a lookup: community.json holds ONE frame rate per build and RT mode, already put on the
// reference PC (RTX 4070 / Ryzen 7 7700X, 1440p upscaled to 4K, no frame generation), plus that frame rate per
// card brand (`byVendor`) and per system (`byOs`). There is no per-card table in it. So a card's frame rate is
// the build's brand frame rate moved along the same hardware curve lab-engine.js fits:
//
//   fps(card, cpu) = brandFps × (card.index/100)^gpuExp × (cpu.index/100)^cpuExp × vramFactor × ramFactor × osFactor
//
// `card.index` / `cpu.index` are lab-hardware.js's (reference = 100). When measured per-card medians are published
// (`byCard`), `blendMeasured` blends the model into them as reports come in, with the same shrinkage the engine
// uses for its learned card corrections (CONFIG.cardCorrectionStrength).

import { GPUS, CPUS, findGpu, findCpu } from './lab-hardware.js';
import { labScore, CONFIG, LAB_PLATFORMS, LAB_GPU_MIN_REPORTS, osFamily } from './lab-engine.js';

export const RUNIT = {
  gpuExponent: 0.56, // empirically fitted across 143 real build×card medians (ports hit CPU/translator bottlenecks vs raw 0.85 prior)
  cpuExponent: 0.30, // empirically fitted across 219 real reports
  refGpuVram: 12, // RTX 4070
  refRam: 32,
  defaultVramNeed: 13, // GB, when a mode has no measured need yet (median of the measured builds)
  softVramCap: 10, // resident working-set knee (13-26 GB in gta.vramGb is opportunistic cache on 16-24 GB cards)
  hardVramCliff: 6, // below 6 GB (2-4 GB cards), 1440p->4K hits severe PCIe paging
  vramSoftExponent: 0.30,
  vramStrictExponent: 0.45, // when memoryAtLeast.vram is true (majority of testers flagged vramOut)
  vramHardExponent: 1.25,
  ramProcessRatio: 0.62, // lab/index.html note: testers reported whole-OS RAM (~25 GB on 32 GB PCs) while game uses ~10-12 GB
  ramExponent: 1.1,
  upsideCap: 1.05, // prevents fake +30% bonus on 16-32 GB cards
  vendorK: 10, // brand frame rate is shrunk to the build's overall one: weight n/(n+10)
  osK: 10,
  minVerified: LAB_GPU_MIN_REPORTS, // 5 reports for a brand label: the site's own rule
  minThin: 3, // community.json only lists a brand from 3 reports
  provisionalSpread: [0.65, 1.45], // band on a build with no measured frame rate yet
  cardSpread: { verified: [0.85, 1.15], thin: [0.75, 1.3] },
  targetFps: 30, // LAB_TRACKS.perf: fps ÷ 30
  measuredCardStrength: CONFIG.cardCorrectionStrength, // 25
};

// Bands of frame rate on the 1440p→4K standard. The site's own yardstick is 30 fps (full marks on the frame-rate
// track), so that is the top; the rest are where a build starts to feel different.
export const TIERS = [
  { key: 'target', min: 30, color: '#16a36a', label: { en: 'Hits the 30 fps target', 'pt-BR': 'Bate a meta de 30 fps', es: 'Alcanza los 30 fps', 'zh-CN': '达到 30 fps 目标' } },
  { key: 'smooth', min: 20, color: '#5aa83c', label: { en: 'Close to smooth', 'pt-BR': 'Quase fluido', es: 'Casi fluido', 'zh-CN': '接近流畅' } },
  { key: 'playable', min: 15, color: '#b7a21f', label: { en: 'Playable, choppy', 'pt-BR': 'Jogável, travando', es: 'Jugable, con tirones', 'zh-CN': '可玩但卡顿' } },
  { key: 'rough', min: 10, color: '#ff8a3d', label: { en: 'Rough', 'pt-BR': 'Pesado', es: 'Pesado', 'zh-CN': '较卡顿' } },
  { key: 'bad', min: 5, color: '#e5484d', label: { en: 'Barely moves', 'pt-BR': 'Quase parado', es: 'Casi inmóvil', 'zh-CN': '几乎无法运行' } },
  { key: 'slideshow', min: 0, color: '#9a1c2b', label: { en: 'Slideshow', 'pt-BR': 'Apresentação de slides', es: 'Presentación de diapositivas', 'zh-CN': '幻灯片' } },
];
export const tierOf = (fps) => (fps == null ? null : TIERS.find((t) => fps >= t.min));

const r1 = (v) => Math.round(v * 10) / 10;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const shrink = (value, base, n, k) => Math.exp((n / (n + k)) * Math.log(value) + (k / (n + k)) * Math.log(base));

// ---------- reading a build ----------

// The modes of one community.json build entry that have a usable baseline, with where the baseline comes from:
//  'measured'    the engine published gta.fps for the mode (enough testers, cards and weight)
//  'provisional' no gta.fps yet, but brands have 3+ reports: their geometric mean, weighted by reports
// Anything else is null: nothing honest to estimate from.
export function baseline(entry, mode) {
  const m = entry?.modes?.[mode];
  if (!m) return null;
  const vendors = Object.entries(m.byVendor || {}).filter(([, v]) => v.reports >= RUNIT.minThin && v.fps > 0);
  const fps = m.gta?.fps;
  let source = null, overall = null;
  if (Number.isFinite(fps) && fps > 0) { source = 'measured'; overall = fps; }
  else if (vendors.length) {
    const n = vendors.reduce((s, [, v]) => s + v.reports, 0);
    overall = Math.exp(vendors.reduce((s, [, v]) => s + v.reports * Math.log(v.fps), 0) / n);
    source = 'provisional';
  } else return null;
  return {
    mode, source, fps: overall, range: source === 'measured' ? m.fpsRange || null : null,
    vramNeed: m.gta?.vramGb ?? null, ramNeed: m.gta?.ramGb ?? null,
    vramAtLeast: Boolean(m.memoryAtLeast?.vram), ramAtLeast: Boolean(m.memoryAtLeast?.ram),
    vendors: Object.fromEntries(vendors.map(([n, v]) => [n, { reports: v.reports, fps: v.fps }])),
    os: m.byOs || {}, gta: m.gta, reports: m.reports, testers: m.testers, score: m.score,
  };
}

// ---------- the estimate ----------

function calcVramFactor(cardVram, rawNeed, vramAtLeast) {
  const softNeed = Math.min(RUNIT.softVramCap, rawNeed);
  const softExp = vramAtLeast ? RUNIT.vramStrictExponent : RUNIT.vramSoftExponent;
  const pen = (v) => (Math.min(1, v / softNeed) ** softExp) * (v < RUNIT.hardVramCliff ? (v / RUNIT.hardVramCliff) ** RUNIT.vramHardExponent : 1);
  const boost = cardVram >= rawNeed ? 1.04 : 1;
  return clamp((pen(cardVram) / pen(RUNIT.refGpuVram)) * boost, 0.05, RUNIT.upsideCap);
}

function calcEffectiveRamNeed(rawRamNeed, ramAtLeast) {
  if (!rawRamNeed) return 14;
  return clamp(Math.round(rawRamNeed * RUNIT.ramProcessRatio), 12, ramAtLeast ? 22 : 18);
}

// pc: { gpu, cpu, ram, os }  (names as in lab-hardware.js; os 'Windows 11' | 'Windows 10' | 'Linux' | 'Other')
// Returns { ok, status, fps, low, high, tier, confidence, score, parts, flags }.
//  status: 'ok' | 'untested' (nobody reported this card brand on the build) | 'os' (a Linux-only build on Windows)
//          | 'nodata' (the mode has nothing to estimate from) | 'unknown-gpu'
function findRefGpu(entry, mode, gpu, db) {
  const resolve = (n) => (db ? db.findGpu(n) : findGpu(n));
  const dist = (g) => Math.abs(Math.log((gpu.index || 1) / (g.index || 1))) + 0.35 * Math.abs(Math.log(Math.max(2, gpu.vram) / Math.max(2, g.vram)));
  const byCard = entry?.modes?.[mode]?.byCard;
  if (byCard && !byCard[gpu.name]) {
    let best = null, bestDist = Infinity;
    for (const cardName of Object.keys(byCard)) {
      const g = resolve(cardName);
      if (!g || g.vendor !== gpu.vendor || g.name === gpu.name) continue;
      const d = dist(g);
      if (d < bestDist) { best = g; bestDist = d; }
    }
    if (best) return { ref: best, refKind: 'build-card' };
  }
  if (gpu.estimatedFromDb && gpu.anchorGpu) {
    const a = resolve(gpu.anchorGpu);
    if (a) return { ref: a, refKind: 'lab-anchor' };
  }
  const pool = db ? db.labGpus : GPUS;
  let best = null, bestDist = Infinity;
  for (const g of pool) {
    if (g.vendor !== gpu.vendor || g.name === gpu.name) continue;
    const d = dist(g);
    if (d < bestDist) { best = g; bestDist = d; }
  }
  return best ? { ref: best, refKind: 'vendor-peer' } : null;
}

export function estimate(entry, id, mode, pc, db = null) {
  let gpu = typeof pc.gpu === 'string' ? (db ? db.findGpu(pc.gpu) : findGpu(pc.gpu)) : pc.gpu;
  if (gpu && pc.vramOverride > 0) gpu = { ...gpu, vram: Number(pc.vramOverride), vramEstimated: false };
  const cpu = (typeof pc.cpu === 'string' ? (db ? db.findCpu(pc.cpu) : findCpu(pc.cpu)) : pc.cpu)
    || (db ? db.findCpu(CONFIG.reference.cpu) : findCpu(CONFIG.reference.cpu));
  if (!gpu) return { ok: false, status: 'unknown-gpu' };
  const base = baseline(entry, mode);
  if (!base) return { ok: false, status: 'nodata', gpu };
  const sys = osFamily(pc.os) || 'Windows';
  const only = LAB_PLATFORMS[id];
  if (only && only !== sys) return { ok: false, status: 'os', gpu, only };
  const v = base.vendors[gpu.vendor];
  if (!v) return { ok: false, status: 'untested', gpu, vendor: gpu.vendor };

  const brandFps = shrink(v.fps, base.fps, v.reports, RUNIT.vendorK);
  const gpuTerm = (gpu.index / 100) ** RUNIT.gpuExponent;
  const vramNeed = base.vramNeed ?? RUNIT.defaultVramNeed;
  const vramFactor = calcVramFactor(gpu.vram, vramNeed, base.vramAtLeast);
  const modeledCardFps = brandFps * gpuTerm * vramFactor;
  let cardFps = modeledCardFps;
  const cardMeas = entry?.modes?.[mode]?.byCard?.[gpu.name];
  let measured = null;
  if (cardMeas && cardMeas.fps > 0 && cardMeas.n > 0) {
    const w = cardMeas.n / (cardMeas.n + RUNIT.measuredCardStrength);
    cardFps = Math.exp(w * Math.log(cardMeas.fps) + (1 - w) * Math.log(modeledCardFps));
    measured = cardMeas.n;
  }
  const cpuTerm = (cpu.index / 100) ** RUNIT.cpuExponent;
  const ram = Number(pc.ram) || RUNIT.refRam;
  const effRamNeed = calcEffectiveRamNeed(base.ramNeed, base.ramAtLeast);
  const ramFactor = clamp(Math.min(1, ram / effRamNeed) ** RUNIT.ramExponent, 0.1, 1);

  const validOs = Object.entries(base.os || {}).filter(([, o]) => o.reports >= RUNIT.minThin && o.fps > 0);
  const osRow = base.os[sys];
  let osFactor = 1;
  if (validOs.length >= 2 && osRow && osRow.reports >= RUNIT.minVerified && osRow.fps > 0) {
    const osReports = validOs.reduce((s, [, o]) => s + o.reports, 0);
    const osMean = Math.exp(validOs.reduce((s, [, o]) => s + o.reports * Math.log(o.fps), 0) / osReports);
    osFactor = clamp(shrink(osRow.fps, osMean, osRow.reports, RUNIT.osK) / osMean, 0.6, 1.4);
  }

  const fps = cardFps * cpuTerm * ramFactor * osFactor;
  const thin = v.reports < RUNIT.minVerified;
  let [cLo, cHi] = RUNIT.cardSpread[thin ? 'thin' : 'verified'];
  if (gpu.estimatedFromDb && !measured) { cLo *= 0.92; cHi *= 1.08; }
  let lo, hi;
  if (base.source === 'measured' && base.range) { lo = base.range[0] / base.fps; hi = base.range[1] / base.fps; }
  else if (base.source === 'measured') { lo = 0.8; hi = 1.2; }
  else [lo, hi] = RUNIT.provisionalSpread;
  const low = fps * lo * cLo, high = fps * hi * cHi;

  let confidence = base.source === 'provisional' || thin ? 'low' : v.reports >= 20 && base.testers >= 50 ? 'high' : 'medium';
  if (measured >= 15) confidence = 'high';
  else if (gpu.estimatedFromDb && confidence === 'high') confidence = 'medium';

  const equiv = { gpu: null, cpu: null };
  const refInfo = findRefGpu(entry, mode, gpu, db);
  if (refInfo && refInfo.ref.name !== gpu.name) {
    const refG = refInfo.ref;
    const refVramFactor = calcVramFactor(refG.vram, vramNeed, base.vramAtLeast);
    const refPerf = ((refG.index / 100) ** RUNIT.gpuExponent) * refVramFactor;
    const myPerf = cardFps / brandFps;
    const fpsDeltaPct = refPerf > 0 ? Math.round(((myPerf / refPerf) - 1) * 100) : 0;
    const markDeltaPct = (gpu.g3dMark && refG.g3dMark)
      ? Math.round(((gpu.g3dMark / refG.g3dMark) - 1) * 100)
      : Math.round(((gpu.index / refG.index) - 1) * 100);
    equiv.gpu = {
      fromDb: Boolean(gpu.estimatedFromDb),
      refGpu: refG.name,
      refVram: refG.vram,
      refKind: refInfo.refKind,
      g3dMark: gpu.g3dMark ?? null,
      refMark: refG.g3dMark ?? null,
      markDeltaPct,
      fpsDeltaPct,
    };
  }
  if (cpu.estimatedFromDb && cpu.anchorCpu) {
    equiv.cpu = {
      fromDb: true,
      refCpu: cpu.anchorCpu,
      cpuMark: cpu.cpuMark ?? null,
      markDeltaPct: cpu.markDeltaPct ?? 0,
      fpsDeltaPct: Math.round(((cpu.index / (cpu.anchorIndex || 100)) ** RUNIT.cpuExponent - 1) * 100),
    };
  }

  const flags = [];
  if (gpu.estimatedFromDb && equiv.gpu) {
    flags.push({
      k: 'db-gpu',
      ref: equiv.gpu.refGpu,
      refVram: equiv.gpu.refVram,
      vramDiff: gpu.vram !== equiv.gpu.refVram,
      markDeltaPct: equiv.gpu.markDeltaPct,
      fpsDeltaPct: equiv.gpu.fpsDeltaPct,
      vramEstimated: Boolean(gpu.vramEstimated),
      vram: gpu.vram,
    });
  }
  if (cpu.estimatedFromDb && equiv.cpu) {
    flags.push({
      k: 'db-cpu',
      ref: equiv.cpu.refCpu,
      markDeltaPct: equiv.cpu.markDeltaPct,
      fpsDeltaPct: equiv.cpu.fpsDeltaPct,
    });
  }
  if (vramFactor < 0.88) flags.push({ k: 'vram', need: vramNeed, have: gpu.vram });
  else if (gpu.vram < Math.min(12, vramNeed)) flags.push({ k: 'vram-cache', need: vramNeed, have: gpu.vram });
  if (ramFactor < 0.96) flags.push({ k: 'ram', need: effRamNeed, have: ram });
  if (cpuTerm < 0.85) flags.push({ k: 'cpu', cpu: cpu.name });
  if (gpu.vram >= vramNeed * 1.4 && fps > 0) flags.push({ k: 'vram-headroom' });
  if (base.source === 'provisional') flags.push({ k: 'provisional' });
  if (thin) flags.push({ k: 'thin-brand', reports: v.reports });

  // The Lab's own score for this PC: same labScore(), same fidelity and memory, only the frame rate is the PC's.
  const score = base.gta ? labScore({ ...base.gta, fps: r1(fps) }).score : null;
  return {
    ok: true, status: 'ok', gpu, cpu, sys, base: base.source, baseFps: base.fps,
    fps: r1(fps), low: r1(low), high: r1(high), tier: tierOf(fps).key, confidence, score, flags, measured, equiv,
    parts: { brandFps: r1(brandFps), gpuTerm, cpuTerm, vramFactor, ramFactor, osFactor },
  };
}

// ---------- rank of every card, for one build and mode ----------

// Ranks lab-hardware.js's cards (or full hardware-db.js catalog when pc.fullCatalog is true) on the reference CPU (or pc.cpu).
// Cards whose brand has no reports on the build are not ranked: they come back in `untested`, because a number there would be a guess.
export function rankGpus(entry, id, mode, pc = {}, db = null) {
  const base = baseline(entry, mode);
  if (!base) return null;
  const ranked = [], untested = [];
  pc = { ...pc, os: pc.os || LAB_PLATFORMS[id] || 'Windows 11' }; // a Linux-only build is ranked on Linux
  let list = pc.fullCatalog && db ? db.allGpus : (db ? db.labGpus : GPUS);
  if (pc.includeGpu && !(pc.fullCatalog && db)) {
    const extra = typeof pc.includeGpu === 'string' ? (db ? db.findGpu(pc.includeGpu) : findGpu(pc.includeGpu)) : pc.includeGpu;
    if (extra && !list.some((g) => g.name === extra.name)) list = [...list, extra];
  }
  for (const g of list) {
    const e = estimate(entry, id, mode, { ...pc, gpu: g }, db);
    if (e.ok) {
      ranked.push({
        gpu: g.name, vendor: g.vendor, vram: g.vram, index: g.index,
        fps: e.fps, low: e.low, high: e.high, tier: e.tier, confidence: e.confidence,
        flags: e.flags.map((f) => f.k),
        testedCatalog: Boolean(g.testedCatalog ?? true),
        g3dMark: g.g3dMark ?? null,
        ...(e.measured ? { measured: e.measured } : {}),
      });
    } else untested.push({ gpu: g.name, vendor: g.vendor, vram: g.vram, index: g.index, status: e.status });
  }
  if (!ranked.length) return null; // a baseline but no brand with reports: nothing to rank
  ranked.sort((a, b) => b.fps - a.fps || b.vram - a.vram || b.index - a.index || a.gpu.localeCompare(b.gpu));
  // Equal fps share a rank (1224 style), so two cards a rounding apart aren't ordered by accident.
  ranked.forEach((r, i) => { r.rank = i && r.fps === ranked[i - 1].fps ? ranked[i - 1].rank : i + 1; r.percentile = Math.round((1 - (r.rank - 1) / ranked.length) * 100); });
  return { id, mode, source: base.source, baseFps: r1(base.fps), vramNeed: base.vramNeed, ramNeed: base.ramNeed, total: ranked.length, ranked, untested };
}

// All builds on one PC, best first: the "which build should I run" table.
export function compareBuilds(community, pc, db = null) {
  const rows = [];
  for (const [id, entry] of Object.entries(community.builds)) {
    for (const mode of ['off', 'on']) {
      const e = estimate(entry, id, mode, pc, db);
      rows.push({ id, name: entry.name, mode, ...e, gpu: e.gpu?.name, cpu: e.cpu?.name, testers: entry.modes?.[mode]?.testers ?? 0 });
    }
  }
  const ok = rows.filter((r) => r.ok).sort((a, b) => b.fps - a.fps);
  return { ok, blocked: rows.filter((r) => !r.ok && r.status !== 'nodata'), nodata: rows.filter((r) => r.status === 'nodata') };
}


// The headline of the Run It page: the build that fits this PC best, per ray-tracing mode.
// "Fits best" = the most fps among builds that are compatible (the PC's card brand has reports on it, and it runs on
// the PC's system). A build only takes the headline on solid ground: a measured base and medium or high confidence.
// A provisional build that would beat it by more than `altGain` is shown beside it as "may be better, not enough tests".
// Returns { off, on }, each { best, runnerUps[], gain, solid, alt } or null when nothing is compatible in that mode.
export function bestBuilds(community, pc, { altGain = 0.15, runnerUps = 2 } = {}, db = null) {
  const { ok } = compareBuilds(community, pc, db);
  const out = {};
  for (const mode of ['off', 'on']) {
    const rows = ok.filter((r) => r.mode === mode);
    if (!rows.length) { out[mode] = null; continue; }
    const solid = rows.filter((r) => r.base === 'measured' && r.confidence !== 'low');
    const pool = solid.length ? solid : rows;
    const best = pool[0];
    const rest = pool.slice(1);
    const alt = solid.length ? rows.find((r) => r.base !== 'measured' && r.fps > best.fps * (1 + altGain)) || null : null;
    out[mode] = { best, runnerUps: rest.slice(0, runnerUps), gain: rest.length ? best.fps / rest[0].fps - 1 : null, solid: solid.length > 0, alt, compatible: rows.length };
  }
  return out;
}

// Direct head-to-head comparison between two GPUs on one build and mode.
export function compareTwoGpus(entry, id, mode, gpuAName, gpuBName, pc = {}, db = null) {
  const a = estimate(entry, id, mode, { ...pc, gpu: gpuAName }, db);
  const b = estimate(entry, id, mode, { ...pc, gpu: gpuBName }, db);
  const ok = Boolean(a.ok && b.ok);
  const fpsDeltaPct = ok && b.fps > 0 ? Math.round(((a.fps / b.fps) - 1) * 100) : null;
  const markDeltaPct = (a.gpu?.g3dMark && b.gpu?.g3dMark) ? Math.round(((a.gpu.g3dMark / b.gpu.g3dMark) - 1) * 100) : null;
  return { a, b, ok, fpsDeltaPct, markDeltaPct };
}

// Where one card sits in a ranking, with the cards just around it.
export function placeIn(ranking, gpuName, around = 3) {
  const i = ranking.ranked.findIndex((r) => r.gpu === gpuName);
  if (i < 0) return null;
  return { ...ranking.ranked[i], of: ranking.total, above: ranking.ranked.slice(Math.max(0, i - around), i), below: ranking.ranked.slice(i + 1, i + 1 + around) };
}

// The nearest card that is at least `gain` times faster on this build: "what would get me there".
// Prefers the same brand (a driver and a build that already work), then the smallest step.
export function upgradeStep(ranking, gpuName, gain = 1.25) {
  const me = ranking.ranked.find((r) => r.gpu === gpuName);
  if (!me) return null;
  const better = ranking.ranked.filter((r) => r.fps >= me.fps * gain).sort((a, b) => a.fps - b.fps);
  return better.find((r) => r.vendor === me.vendor) || better[0] || null;
}

// Phase 2: measured per-card medians (fps put on the reference PC, n reports), blended into the model. `measured`
// is { [gpuName]: { n, fps } } for the build and mode. A card with few reports stays on the model; a card with
// many follows its reports. Same shrinkage as the engine's learned card corrections.
export function blendMeasured(ranking, measured) {
  if (!measured) return ranking;
  const k = RUNIT.measuredCardStrength;
  const ranked = ranking.ranked.map((r) => {
    const m = measured[r.gpu];
    if (!m || !(m.fps > 0) || r.measured) return r;
    const w = m.n / (m.n + k);
    const fps = r1(Math.exp(w * Math.log(m.fps) + (1 - w) * Math.log(r.fps)));
    return { ...r, fps, tier: tierOf(fps).key, measured: m.n, confidence: m.n >= 15 ? 'high' : r.confidence };
  }).sort((a, b) => b.fps - a.fps || b.vram - a.vram || a.gpu.localeCompare(b.gpu));
  ranked.forEach((r, i) => { r.rank = i && r.fps === ranked[i - 1].fps ? ranked[i - 1].rank : i + 1; r.percentile = Math.round((1 - (r.rank - 1) / ranked.length) * 100); });
  return { ...ranking, ranked };
}

export { GPUS, CPUS, findGpu, findCpu };
