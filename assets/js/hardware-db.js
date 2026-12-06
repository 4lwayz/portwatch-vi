// Updatable PassMark GPU/CPU benchmark database calibrator.
// Merges data/gpus.json and data/cpus.json onto the curated Lab anchors in lab-hardware.js
// without modifying lab-hardware.js (which is imported by Cloudflare Pages Functions).
import { GPUS as LAB_GPUS, CPUS as LAB_CPUS, parseDxDiag as baseParseDxDiag } from './lab-hardware.js';

export const JUNK_GPU_RE = /\b(usb|displaylink|idd|spacedesk|indirect|virtual|mirror|remote|basic render|barco|matrox|aspeed|hyper-v|vmware|parallels|qxl|virtio|citrix|parsec|sunlogin|oray|todesk|gameviewer|superdisplay|duet)\b/i;

const PCI_GPU_MAP = {
  // AMD RDNA 2 / RDNA 3 / RDNA 4 / Polaris / RDNA 1
  '73ff': 'RX 6600', '73ef': 'RX 6650 XT', '73df': 'RX 6700 XT', '73bf': 'RX 6800 XT',
  '73af': 'RX 6900 XT', '744c': 'RX 7900 XTX', '747e': 'RX 7800 XT', '7480': 'RX 7600',
  '7550': 'RX 9070 XT', '67df': 'RX 580', '731f': 'RX 5700 XT', '7340': 'RX 5500 XT',
  // NVIDIA Pascal / Turing / Ampere / Ada / Blackwell
  '1c03': 'GTX 1060 6GB', '1c02': 'GTX 1060 3GB', '1b80': 'GTX 1080', '1b06': 'GTX 1080 Ti',
  '1b81': 'GTX 1070', '1c82': 'GTX 1050 Ti', '1f82': 'GTX 1650', '21c4': 'GTX 1660 Super',
  '2182': 'GTX 1660 Ti', '2184': 'GTX 1660', '1f08': 'RTX 2060', '1f06': 'RTX 2060 Super',
  '1e84': 'RTX 2070 Super', '1e07': 'RTX 2080 Ti', '2503': 'RTX 3060 12GB', '2504': 'RTX 3060 12GB',
  '2544': 'RTX 3060 12GB', '2489': 'RTX 3060 Ti', '2484': 'RTX 3070', '2488': 'RTX 3070',
  '2482': 'RTX 3070 Ti', '2206': 'RTX 3080', '2216': 'RTX 3080', '2208': 'RTX 3080 Ti',
  '2204': 'RTX 3090', '2507': 'RTX 3050', '2882': 'RTX 4060', '2803': 'RTX 4060 Ti 8GB',
  '2805': 'RTX 4060 Ti 16GB', '2786': 'RTX 4070', '2783': 'RTX 4070 Super', '2782': 'RTX 4070 Ti',
  '2705': 'RTX 4070 Ti Super', '2704': 'RTX 4080', '2702': 'RTX 4080 Super', '2684': 'RTX 4090',
  '2f04': 'RTX 5070', '2c05': 'RTX 5070 Ti', '2c02': 'RTX 5080', '2b85': 'RTX 5090',
  // Intel Arc
  '56a0': 'Arc A770', '56a1': 'Arc A750', '56a5': 'Arc A380', 'e20b': 'Arc B580', 'e20c': 'Arc B570',
};

const KNOWN_VRAM = {
  'gtx 970': 4, 'gtx 980': 4, 'gtx 980 ti': 6, 'gtx 960': 4, 'gtx 1070 ti': 8,
  'rx 590': 8, 'rx 570': 8, 'rx 480': 8, 'rx 470': 4, 'rx 6400': 4,
  'rx vega 64': 8, 'rx vega 56': 8, 'vii': 16, 'titan rtx': 24, 'titan v': 12, 'titan x': 12,
};
const VRAM_STEPS = [2, 3, 4, 6, 8, 10, 12, 16, 20, 24, 32, 48];

export function normGpu(s) {
  return String(s || '').toLowerCase()
    .replace(/\(mobile\)|mobile|max-q/g, ' laptop ')
    .replace(/\b(nvidia|geforce|amd|radeon|intel\(r\)|intel|\(tm\)|\(r\)|graphics|gpu|adapter|series|generation|workstation|edition)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normCpu(s) {
  return String(s || '').toLowerCase()
    .replace(/@.*$/g, '')
    .replace(/\b(nvidia|geforce|amd|radeon|intel\(r\)|intel|\(tm\)|\(r\)|graphics|processor|\d+-core|cpu)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function classifyGpuVendor(name) {
  if (JUNK_GPU_RE.test(name)) return null;
  if (/\b(geforce|rtx|gtx|gt\s?\d|quadro|tesla|titan|nvs|nvidia|grid\s+rtx|l40|l20|a100|h100|t4\b|a10\b|a16\b|a30\b|a40\b)/i.test(name)) return 'NVIDIA';
  if (/\b(radeon|radeont|rx\s?\d|vega|firepro|fury|hd\s?\d{4}|r[579]\s?\d|amd|ati\b)/i.test(name)) return 'AMD';
  if (/\b(arc\b|iris|uhd|hd graphics|intel|xe\b)/i.test(name)) return 'Intel';
  return null;
}

export const isLaptopGpu = (name) => /\b(laptop|mobile|max-q)\b|\b\d{3,4}m\b/i.test(name);

export function cpuKind(name) {
  if (/x3d\b/i.test(name)) return 'x3d';
  if (/\b(xeon|epyc|threadripper|opteron)\b/i.test(name)) return 'server';
  if (/\b\d{3,5}(hx|hs|h|u|p|hq|mq|m|y|g[147])\b/i.test(name) || /\b(max\+|ai\s?\d)\b/i.test(name)) return 'laptop';
  return 'desktop';
}

function snapVram(val) {
  return VRAM_STEPS.reduce((a, b) => (Math.abs(b - val) < Math.abs(a - val) ? b : a));
}

export function inferGpuVram(name, vendor, laptop, nearestAnchors) {
  const mGb = name.match(/\b(\d{1,3})\s*gb\b/i) || name.match(/-(\d{1,2})q\b/i);
  if (mGb) {
    const val = Number(mGb[1]);
    if (val >= 1 && val <= 128) return { vram: val, vramEstimated: false };
  }
  if (/\b(iris|uhd|hd graphics|radeon\s+\d{3}m|vega\s+\d{1,2}\b|radeon\s+graphics)\b/i.test(name)) {
    return { vram: 2, vramEstimated: true };
  }
  const nk = normGpu(name);
  if (KNOWN_VRAM[nk] != null) return { vram: KNOWN_VRAM[nk], vramEstimated: false };
  const sample = (nearestAnchors || []).slice(0, 3).map((a) => a.vram).sort((a, b) => a - b);
  const med = sample.length ? sample[Math.floor(sample.length / 2)] : (laptop ? 6 : 8);
  return { vram: snapVram(med), vramEstimated: true };
}

function interpolateGpu(mark, vendor, laptop, anchors) {
  let pool = anchors.filter((a) => a.vendor === vendor && a.laptop === laptop);
  if (pool.length < 3) pool = anchors.filter((a) => a.vendor === vendor);
  if (pool.length < 2) pool = anchors;
  const sorted = pool.slice().sort((a, b) => a.g3dMark - b.g3dMark);
  const near = pool
    .map((a) => ({ a, d: Math.abs(Math.log(mark / a.g3dMark)) }))
    .sort((x, y) => x.d - y.d)
    .slice(0, 4);

  let index;
  if (mark <= sorted[0].g3dMark) {
    const a = sorted[0], b = sorted[1];
    const slope = Math.min(1.4, Math.max(0.6, Math.log(b.index / a.index) / Math.log(b.g3dMark / a.g3dMark || 1.01)));
    index = Math.max(1, Math.round(a.index * (mark / a.g3dMark) ** slope));
  } else if (mark >= sorted[sorted.length - 1].g3dMark) {
    const a = sorted[sorted.length - 2], b = sorted[sorted.length - 1];
    const slope = Math.min(1.8, Math.max(0.6, Math.log(b.index / a.index) / Math.log(b.g3dMark / a.g3dMark || 1.01)));
    index = Math.round(b.index * (mark / b.g3dMark) ** slope);
  } else {
    let wSum = 0, logIdx = 0;
    for (const { a, d } of near) {
      const w = 1 / (d + 0.03) ** 2;
      wSum += w;
      logIdx += w * (Math.log(a.index) + 1.15 * Math.log(mark / a.g3dMark));
    }
    index = Math.max(1, Math.round(Math.exp(logIdx / wSum)));
  }
  return { index, near: near.map((x) => x.a), nearPairs: near };
}

function interpolateCpu(mark, kind, anchors) {
  let pool = anchors.filter((a) => a.kind === kind);
  if (pool.length < 2) pool = anchors.filter((a) => a.kind === 'desktop');
  if (!pool.length) pool = anchors;
  const near = pool
    .map((a) => ({ a, d: Math.abs(Math.log(mark / a.cpuMark)) }))
    .sort((x, y) => x.d - y.d)
    .slice(0, 4);
  const slope = kind === 'server' ? 0.35 : 0.55;
  let wSum = 0, logIdx = 0;
  for (const { a, d } of near) {
    const w = 1 / (d + 0.04) ** 2;
    wSum += w;
    logIdx += w * (Math.log(a.index) + slope * Math.log(mark / a.cpuMark));
  }
  const index = Math.min(145, Math.max(4, Math.round(Math.exp(logIdx / wSum))));
  return { index, ref: near[0].a };
}

function guessFromList(list, text, normFn, penalizeLaptop = false) {
  const t = ` ${normFn(text)} `;
  const textIsLaptop = /\b(laptop|mobile|max-q)\b/i.test(text);
  let best = null, bestScore = 0;
  for (const item of list) {
    const full = normFn(item.name);
    if (!full || full.length < 4) continue;
    const base = full.replace(/ \d+gb$/, '');
    let score = t.includes(` ${full} `) ? full.length + 0.5 : (base.length >= 4 && t.includes(` ${base} `)) ? base.length : 0;
    if (!score) continue;
    if (penalizeLaptop && !textIsLaptop && isLaptopGpu(item.name)) score -= 6;
    if (item.testedCatalog) score += 0.25;
    if (score > bestScore) { best = item; bestScore = score; }
  }
  return best;
}

export function buildHardwareDb({ gpusJson = null, cpusJson = null } = {}) {
  const gMap = new Map();
  for (const item of gpusJson?.items || []) {
    if (!(item.g3d_mark > 0)) continue;
    const k = normGpu(item.name);
    if (k && !gMap.has(k)) gMap.set(k, item);
  }
  const cMap = new Map();
  for (const item of cpusJson?.items || []) {
    if (!(item.cpu_mark > 0)) continue;
    const k = normCpu(item.name);
    if (k && !cMap.has(k)) cMap.set(k, item);
  }

  const labGpus = LAB_GPUS.map((g) => {
    const k = normGpu(g.name), k2 = k.replace(/ \d+gb$/, '');
    const m = gMap.get(k) || gMap.get(k2) || null;
    return {
      ...g,
      g3dMark: m?.g3d_mark ?? null,
      pmRank: m?.rank ?? null,
      testedCatalog: true,
      estimatedFromDb: false,
      vramEstimated: false,
      laptop: isLaptopGpu(g.name),
    };
  });

  const gpuAnchors = labGpus.filter((g) => g.g3dMark > 0);
  const labGpuKeys = new Set();
  for (const g of labGpus) {
    const k = normGpu(g.name);
    labGpuKeys.add(k);
    labGpuKeys.add(k.replace(/ \d+gb$/, ''));
  }

  const extraGpus = [];
  const seenExtraGpus = new Set();
  if (gpuAnchors.length >= 2) {
    for (const item of gpusJson?.items || []) {
      if (!(item.g3d_mark > 0)) continue;
      const vendor = classifyGpuVendor(item.name);
      if (!vendor) continue;
      const k = normGpu(item.name);
      if (!k || labGpuKeys.has(k) || seenExtraGpus.has(k)) continue;
      seenExtraGpus.add(k);
      const laptop = isLaptopGpu(item.name);
      const { index, near, nearPairs } = interpolateGpu(item.g3d_mark, vendor, laptop, gpuAnchors);
      const { vram, vramEstimated } = inferGpuVram(item.name, vendor, laptop, near);
      const ref = nearPairs.slice().sort((x, y) => (
        (x.d + 0.35 * Math.abs(Math.log(Math.max(2, vram) / Math.max(2, x.a.vram))))
        - (y.d + 0.35 * Math.abs(Math.log(Math.max(2, vram) / Math.max(2, y.a.vram))))
      ))[0].a;
      extraGpus.push({
        name: item.name.trim(),
        vendor,
        vram,
        vramEstimated,
        index,
        g3dMark: item.g3d_mark,
        pmRank: item.rank ?? null,
        testedCatalog: false,
        estimatedFromDb: true,
        laptop,
        anchorGpu: ref.name,
        anchorMark: ref.g3dMark,
        anchorIndex: ref.index,
        markDeltaPct: Math.round(((item.g3d_mark / ref.g3dMark) - 1) * 100),
      });
    }
  }

  const labCpus = LAB_CPUS.map((c) => {
    const m = cMap.get(normCpu(c.name)) || null;
    return {
      ...c,
      cpuMark: m?.cpu_mark ?? null,
      pmRank: m?.rank ?? null,
      kind: cpuKind(c.name),
      testedCatalog: true,
      estimatedFromDb: false,
    };
  });

  const cpuAnchors = labCpus.filter((c) => c.cpuMark > 0);
  const labCpuKeys = new Set(labCpus.map((c) => normCpu(c.name)));
  const extraCpus = [];
  const seenExtraCpus = new Set();
  if (cpuAnchors.length >= 2) {
    for (const item of cpusJson?.items || []) {
      if (!(item.cpu_mark > 0)) continue;
      const k = normCpu(item.name);
      if (!k || labCpuKeys.has(k) || seenExtraCpus.has(k)) continue;
      seenExtraCpus.add(k);
      const kind = cpuKind(item.name);
      const { index, ref } = interpolateCpu(item.cpu_mark, kind, cpuAnchors);
      extraCpus.push({
        name: item.name.trim(),
        index,
        cpuMark: item.cpu_mark,
        pmRank: item.rank ?? null,
        kind,
        testedCatalog: false,
        estimatedFromDb: true,
        anchorCpu: ref.name,
        anchorMark: ref.cpuMark,
        anchorIndex: ref.index,
        markDeltaPct: Math.round(((item.cpu_mark / ref.cpuMark) - 1) * 100),
      });
    }
  }

  const allGpus = [...labGpus, ...extraGpus];
  const allCpus = [...labCpus, ...extraCpus];

  const gpuByKey = new Map();
  for (const g of allGpus) {
    const k = normGpu(g.name);
    if (!gpuByKey.has(k)) gpuByKey.set(k, g);
    const exactLow = g.name.toLowerCase().trim();
    if (!gpuByKey.has(exactLow)) gpuByKey.set(exactLow, g);
  }
  const cpuByKey = new Map();
  for (const c of allCpus) {
    const k = normCpu(c.name);
    if (!cpuByKey.has(k)) cpuByKey.set(k, c);
    const exactLow = c.name.toLowerCase().trim();
    if (!cpuByKey.has(exactLow)) cpuByKey.set(exactLow, c);
  }

  const findGpu = (name) => {
    if (!name) return null;
    const raw = String(name).toLowerCase().trim();
    return gpuByKey.get(raw) || gpuByKey.get(normGpu(name)) || null;
  };
  const findCpu = (name) => {
    if (!name) return null;
    const raw = String(name).toLowerCase().trim();
    return cpuByKey.get(raw) || cpuByKey.get(normCpu(name)) || null;
  };

  const guessGpu = (text) => {
    const labHit = guessFromList(labGpus, text, normGpu, true);
    if (labHit) return labHit;
    const mHex = String(text || '').match(/0x0*([0-9a-f]{4})\b/i);
    if (mHex) {
      const mapped = PCI_GPU_MAP[mHex[1].toLowerCase()];
      if (mapped) return findGpu(mapped);
    }
    return guessFromList(extraGpus, text, normGpu, true);
  };
  const guessCpu = (text) => guessFromList(labCpus, text, normCpu, false) || guessFromList(extraCpus, text, normCpu, false);

  const parseDxDiag = (text) => {
    const info = baseParseDxDiag(text);
    if (!info.gpu && info.gpuText) info.gpu = guessGpu(info.gpuText)?.name || null;
    if (!info.cpu && info.cpuText) info.cpu = guessCpu(info.cpuText)?.name || null;
    return info;
  };

  const labGpusSorted = labGpus.slice().sort((a, b) => b.index - a.index);
  const labCpusSorted = labCpus.slice().sort((a, b) => b.index - a.index);

  function searchList(list, defaultSorted, query, normFn, limit = 80) {
    const q = normFn(query);
    if (!q) return defaultSorted.slice(0, limit);
    const tokens = q.split(' ').filter(Boolean);
    const hits = [];
    for (const item of list) {
      const hay = normFn(item.name);
      if (!tokens.every((tok) => hay.includes(tok))) continue;
      let score = item.testedCatalog ? 200 : 0;
      if (hay === q) score += 500;
      else if (hay.startsWith(q)) score += 100;
      score += item.index / 1000;
      hits.push({ item, score });
    }
    hits.sort((a, b) => b.score - a.score || b.item.index - a.item.index);
    return hits.slice(0, limit).map((x) => x.item);
  }

  return {
    labGpus,
    labCpus,
    allGpus,
    allCpus,
    counts: {
      labGpus: labGpus.length,
      allGpus: allGpus.length,
      labCpus: labCpus.length,
      allCpus: allCpus.length,
    },
    findGpu,
    findCpu,
    guessGpu,
    guessCpu,
    parseDxDiag,
    searchGpus: (query = '', limit = 80) => searchList(allGpus, labGpusSorted, query, normGpu, limit),
    searchCpus: (query = '', limit = 80) => searchList(allCpus, labCpusSorted, query, normCpu, limit),
  };
}
