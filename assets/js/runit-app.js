// PortWatch Lab · Run It (lab/runit.html): client-side performance calculator.
// Reads data/community.json, data/gpus.json, data/cpus.json, data/hardware-tests.json
// and uses runit-engine.js + hardware-db.js; no third-party JS.
import { buildHardwareDb } from './hardware-db.js';
import {
  estimate, rankGpus, compareBuilds, bestBuilds, placeIn, upgradeStep,
  blendMeasured, baseline, compareTwoGpus, TIERS, tierOf,
} from './runit-engine.js';
import { initI18n, t, locale } from './i18n.js';

const STORAGE_KEY = 'pw-runit-pc';
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const vcls = (v) => 'gpu-' + String(v || '').toLowerCase();
const tierVar = (key) => `var(--tier-${key})`;
const fmtPct = (n) => `${n >= 0 ? '+' : ''}${n}%`;

function formatUpdatedAgo(isoStr) {
  const ts = Number.isFinite(Number(isoStr)) ? Number(isoStr) : Date.parse(isoStr);
  if (!Number.isFinite(ts)) return '';
  const m = Math.max(0, Math.round((Date.now() - ts) / 60e3));
  const rtf = typeof Intl !== 'undefined' && Intl.RelativeTimeFormat
    ? new Intl.RelativeTimeFormat(locale(), { numeric: 'auto' })
    : null;
  if (m < 1) return rtf ? rtf.format(0, 'minute') : 'just now';
  if (m < 60) return rtf ? rtf.format(-m, 'minute') : `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return rtf ? rtf.format(-h, 'hour') : `${h} h ago`;
  const d = Math.round(h / 24);
  return rtf ? rtf.format(-d, 'day') : `${d} d ago`;
}

function loadSavedPc() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}
function savePc(pc) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(pc)); } catch {}
}

function showFlash(msg, bad = false) {
  const el = $('#flash');
  el.textContent = msg;
  el.classList.toggle('danger', bad);
  el.classList.remove('hidden');
}

async function detectBrowserGpu(db) {
  const candidates = [];
  const tryWebgl = (type, opts) => {
    try {
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext(type, opts);
      if (!gl) return;
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      const raw = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      if (raw) candidates.push(String(raw));
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    } catch {}
  };
  tryWebgl('webgl2', { powerPreference: 'high-performance' });
  tryWebgl('webgl', { powerPreference: 'high-performance' });
  tryWebgl('webgl2');
  tryWebgl('webgl');

  for (const raw of candidates) {
    if (/,\s*or similar\b/i.test(raw)) return { kind: 'masked', raw, gpu: null };
    if (/swiftshader|llvmpipe|softpipe|microsoft basic render|^webkit webgl$|^mozilla$/i.test(raw)) continue;
    const gpu = db.guessGpu(raw);
    if (gpu) return { kind: 'ok', raw, gpu };
  }

  // WebGPU fallback (when available in Chromium/Edge/modern browsers)
  if (typeof navigator !== 'undefined' && navigator.gpu?.requestAdapter) {
    try {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      const info = adapter?.info || (adapter?.requestAdapterInfo ? await adapter.requestAdapterInfo() : null);
      const rawGpu = [info?.vendor, info?.architecture, info?.description, info?.device].filter(Boolean).join(' ').trim();
      if (rawGpu) {
        candidates.push(rawGpu);
        const gpu = db.guessGpu(rawGpu);
        if (gpu) return { kind: 'ok', raw: rawGpu, gpu };
      }
    } catch {}
  }

  const first = candidates[0] || '';
  if (!first || /swiftshader|llvmpipe|softpipe|microsoft basic render|^webkit webgl$|^mozilla$/i.test(first)) {
    return { kind: 'blocked', raw: first || 'WebGL', gpu: null };
  }
  return { kind: 'unmatched', raw: first, gpu: null };
}

function statusMessage(res) {
  if (res.status === 'untested') return t('runit.status.untested', { vendor: res.vendor || res.gpu?.vendor || '' });
  if (res.status === 'os') return t('runit.status.os');
  if (res.status === 'nodata') return `${t('runit.status.nodata')} <a href="./#report">${esc(t('runit.navReport'))}</a>`;
  return t('runit.status.unknown');
}

function dialSvg(fps) {
  const max = 40, p = Math.min(1, fps / max), R = 100, C = Math.PI * R;
  const stops = TIERS.slice().reverse();
  const segs = stops.map((tr, i) => {
    const a = tr.min / max, b = (stops[i + 1]?.min ?? max) / max;
    return `<circle cx="120" cy="120" r="${R}" fill="none" stroke="${tr.color}" stroke-width="16" stroke-dasharray="${(b - a) * C} ${C}" stroke-dashoffset="${-a * C}" transform="rotate(180 120 120)" opacity=".28"/>`;
  }).join('');
  const tr = tierOf(fps);
  return `<svg viewBox="0 0 240 140" role="img" aria-label="${fps.toFixed(1)} fps">${segs}
    <circle cx="120" cy="120" r="${R}" fill="none" stroke="${tr.color}" stroke-width="16" stroke-linecap="round" stroke-dasharray="${p * C} ${C * 2}" transform="rotate(180 120 120)"/></svg>
    <div class="num"><b>${fps.toFixed(1)}</b><span>fps</span></div>`;
}

function sharePng({ buildName, modeName, pc, est, place }) {
  const dark = document.documentElement.dataset.theme === 'dark'
    || (document.documentElement.dataset.theme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
  const bg = dark ? '#12131c' : '#ffffff';
  const page = dark ? '#0b0c12' : '#f6f7fb';
  const ink = dark ? '#eceef3' : '#0d0e14';
  const muted = dark ? '#9da2b3' : '#626778';
  const line = dark ? '#262838' : '#e6e8ef';
  const tier = tierOf(est.fps);

  const canvas = document.createElement('canvas');
  canvas.width = 1200;
  canvas.height = 630;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = page;
  ctx.fillRect(0, 0, 1200, 630);
  ctx.fillStyle = bg;
  ctx.strokeStyle = line;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(40, 40, 1120, 550, 24);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = ink;
  ctx.font = '800 28px system-ui, -apple-system, sans-serif';
  ctx.fillText('PortWatch Lab · Run It', 84, 102);

  ctx.fillStyle = muted;
  ctx.font = '600 22px system-ui, -apple-system, sans-serif';
  ctx.fillText(`${pc.gpu} · ${pc.cpu} · ${pc.ram} GB · ${pc.os}`, 84, 144);

  ctx.fillStyle = ink;
  ctx.font = '800 46px system-ui, -apple-system, sans-serif';
  ctx.fillText(`${buildName} (${modeName})`, 84, 224);

  const cx = 210, cy = 415, r = 105;
  ctx.lineWidth = 20;
  ctx.strokeStyle = line;
  ctx.beginPath();
  ctx.arc(cx, cy, r, Math.PI, 0);
  ctx.stroke();
  ctx.strokeStyle = tier.color;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.arc(cx, cy, r, Math.PI, Math.PI + Math.PI * Math.min(1, est.fps / 40));
  ctx.stroke();

  ctx.fillStyle = ink;
  ctx.textAlign = 'center';
  ctx.font = '800 64px system-ui, -apple-system, sans-serif';
  ctx.fillText(est.fps.toFixed(1), cx, cy - 8);
  ctx.fillStyle = muted;
  ctx.font = '600 20px system-ui, -apple-system, sans-serif';
  ctx.fillText('fps (1440p → 4K)', cx, cy + 26);

  ctx.textAlign = 'left';
  ctx.fillStyle = tier.color;
  ctx.font = '800 36px system-ui, -apple-system, sans-serif';
  ctx.fillText(t(`runit.tier.${est.tier}`), 380, 345);

  ctx.fillStyle = muted;
  ctx.font = '600 24px system-ui, -apple-system, sans-serif';
  ctx.fillText(`${est.low}–${est.high} fps · ${t(`runit.conf.${est.confidence}`)}`, 380, 392);
  if (place) {
    ctx.fillText(`#${place.rank} / ${place.of} · Lab ${est.score ?? '–'}`, 380, 434);
  }
  ctx.fillStyle = muted;
  ctx.font = '500 18px system-ui, -apple-system, sans-serif';
  ctx.fillText('portwatch-vi.xyz/lab/runit.html', 84, 550);

  canvas.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `runit-${buildName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${est.gpu.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }, 'image/png');
}

function mountCombo({ input, list, searchFn, formatSub, formatTag, onPick }) {
  let items = [];
  let active = -1;
  let committed = input.value;

  const close = () => {
    list.classList.add('hidden');
    input.setAttribute('aria-expanded', 'false');
    active = -1;
  };

  const renderList = (query) => {
    items = searchFn(query, 60);
    if (!items.length) {
      list.innerHTML = `<div class="ri-combo-empty">—</div>`;
    } else {
      list.innerHTML = items.map((item, i) => `
        <div class="ri-combo-opt${i === active ? ' is-active' : ''}" role="option" data-idx="${i}">
          <span><b>${esc(item.name)}</b> <small class="muted">${esc(formatSub(item))}</small></span>
          <span class="ri-combo-tag">${esc(formatTag(item))}</span>
        </div>`).join('');
    }
    list.classList.remove('hidden');
    input.setAttribute('aria-expanded', 'true');
  };

  const pick = (item) => {
    if (!item) return;
    committed = item.name;
    input.value = item.name;
    close();
    onPick(item);
  };

  input.addEventListener('focus', () => {
    committed = input.value;
    input.select();
    active = -1;
    renderList('');
  });
  input.addEventListener('input', () => {
    active = 0;
    renderList(input.value);
  });
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      if (list.classList.contains('hidden')) renderList('');
      if (items.length) { active = (active + 1) % items.length; renderList(input.value === committed ? '' : input.value); }
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      if (items.length) { active = (active - 1 + items.length) % items.length; renderList(input.value === committed ? '' : input.value); }
    } else if (ev.key === 'Enter') {
      if (!list.classList.contains('hidden') && items.length) {
        ev.preventDefault();
        pick(items[Math.max(0, active)]);
      }
    } else if (ev.key === 'Escape') {
      input.value = committed;
      close();
    }
  });
  list.addEventListener('mousedown', (ev) => {
    const opt = ev.target.closest('[data-idx]');
    if (!opt) return;
    ev.preventDefault();
    pick(items[+opt.dataset.idx]);
  });
  input.addEventListener('blur', () => {
    setTimeout(() => {
      if (document.activeElement !== input) {
        input.value = committed;
        close();
      }
    }, 120);
  });

  return {
    setValue(name) { committed = name; input.value = name; },
  };
}

function summariseUserHardware(hwTests, liveHw, community, pc, activeBuildId, activeMode, db) {
  const gpuTarget = db.findGpu(pc.gpu)?.name || pc.gpu;
  const cpuTarget = db.findCpu(pc.cpu)?.name || pc.cpu;
  const gpuObj = db.findGpu(pc.gpu);

  const indivGpu = [];
  const indivCpu = [];

  if (liveHw?.gpuReports?.length) {
    for (const r of liveHw.gpuReports) indivGpu.push({ kind: 'individual', ...r });
  } else {
    for (const [id, b] of Object.entries(hwTests?.builds || {})) {
      for (const r of b.recent || []) {
        if ((db.findGpu(r.gpu)?.name || r.gpu) === gpuTarget) {
          indivGpu.push({ kind: 'individual', buildId: id, buildName: b.name || id, ...r });
        }
      }
    }
  }

  if (liveHw?.cpuReports?.length) {
    for (const r of liveHw.cpuReports) indivCpu.push({ kind: 'individual', ...r });
  } else {
    for (const [id, b] of Object.entries(hwTests?.builds || {})) {
      for (const r of b.recent || []) {
        if ((db.findCpu(r.cpu)?.name || r.cpu) === cpuTarget) {
          indivCpu.push({ kind: 'individual', buildId: id, buildName: b.name || id, ...r });
        }
      }
    }
  }

  indivGpu.sort((a, b) => b.at - a.at);
  indivCpu.sort((a, b) => b.at - a.at);

  const gpuIndivFpsCount = new Map();
  for (const r of indivGpu) {
    if (r.fps > 0) {
      const key = `${r.buildId}~${r.rt || 'off'}`;
      gpuIndivFpsCount.set(key, (gpuIndivFpsCount.get(key) || 0) + 1);
    }
  }
  const cpuIndivFpsCount = new Map();
  for (const r of indivCpu) {
    if (r.fps > 0) {
      const key = `${r.buildId}~${r.rt || 'off'}`;
      cpuIndivFpsCount.set(key, (cpuIndivFpsCount.get(key) || 0) + 1);
    }
  }

  const gpuByBuild = [];
  const gpuAgg = [];
  const cpuAgg = [];

  for (const [id, b] of Object.entries(hwTests?.builds || {})) {
    const bName = b.name || community.builds[id]?.name || id;
    for (const m of ['off', 'on']) {
      for (const c of b.modes?.[m]?.byCard || []) {
        if ((db.findGpu(c.card)?.name || c.card) === gpuTarget) {
          const est = community.builds[id] ? estimate(community.builds[id], id, m, pc, db) : null;
          gpuByBuild.push({ id, name: bName, mode: m, n: c.n, median: c.median, estFps: est?.ok ? est.fps : null });
          const extra = Math.max(0, c.n - (gpuIndivFpsCount.get(`${id}~${m}`) || 0));
          if (extra > 0) {
            gpuAgg.push({
              kind: extra === 1 ? 'single-agg' : 'group-agg',
              buildId: id,
              buildName: bName,
              rt: m,
              count: extra,
              fps: c.median,
            });
          }
        }
      }
      for (const c of b.modes?.[m]?.byCpu || []) {
        if ((db.findCpu(c.cpu)?.name || c.cpu) === cpuTarget) {
          const extra = Math.max(0, c.n - (cpuIndivFpsCount.get(`${id}~${m}`) || 0));
          if (extra > 0) {
            cpuAgg.push({
              kind: 'cpu-agg',
              buildId: id,
              buildName: bName,
              rt: m,
              count: extra,
              fps: c.median,
            });
          }
        }
      }
    }
  }

  gpuByBuild.sort((a, b) => b.n - a.n || b.median - a.median);
  gpuAgg.sort((a, b) => b.count - a.count || b.fps - a.fps);
  cpuAgg.sort((a, b) => b.count - a.count || b.fps - a.fps);

  const gpuItems = [...indivGpu, ...gpuAgg];
  const cpuItems = [...indivCpu, ...cpuAgg];
  const totalGpuTests = gpuItems.reduce((s, x) => s + (x.kind === 'group-agg' ? x.count : 1), 0);
  const totalCpuTests = cpuItems.reduce((s, x) => s + (x.kind === 'cpu-agg' ? x.count : 1), 0);
  const uniqueGpuBuilds = new Set(gpuItems.map((x) => x.buildId)).size;

  const activeBuild = hwTests?.builds?.[activeBuildId];
  const activeModeData = activeBuild?.modes?.[activeMode];
  const vramTierStat = gpuObj
    ? (activeModeData?.vramByCap || []).find((x) => x.gb === gpuObj.vram) || null
    : null;
  const ramTierStat = (activeModeData?.ramByCap || []).find((x) => x.gb === Number(pc.ram)) || null;

  return {
    gpuByBuild,
    gpuItems,
    cpuItems,
    totalGpuTests,
    totalCpuTests,
    uniqueGpuBuilds,
    vramTierStat,
    ramTierStat,
  };
}

async function main() {
  await initI18n();
  let community, gpusJson, cpusJson, hwTests;
  try {
    const [cRes, gJson, pJson, hJson] = await Promise.all([
      fetch('../data/community.json', { cache: 'no-cache' }),
      fetch('../data/gpus.json', { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetch('../data/cpus.json', { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetch('../data/hardware-tests.json', { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    if (!cRes.ok) throw new Error(`HTTP ${cRes.status}`);
    community = await cRes.json();
    gpusJson = gJson;
    cpusJson = pJson;
    hwTests = hJson || { builds: {} };
  } catch (err) {
    showFlash(`Could not load community.json: ${err.message}`, true);
    return;
  }

  const db = buildHardwareDb({ gpusJson, cpusJson });
  const liveStatsFetched = new Set();
  const liveHwCache = new Map();

  const rankedBuildIds = Object.entries(community.builds)
    .filter(([, e]) => baseline(e, 'off') || baseline(e, 'on'))
    .sort((a, b) => (b[1].lab?.score ?? 0) - (a[1].lab?.score ?? 0))
    .map(([id]) => id);

  const q = new URLSearchParams(location.search);
  const saved = loadSavedPc();
  const state = {
    gpu: (q.get('gpu') && db.findGpu(q.get('gpu'))?.name) || (saved?.gpu && db.findGpu(saved.gpu)?.name) || 'RTX 3060 12GB',
    cpu: (q.get('cpu') && db.findCpu(q.get('cpu'))?.name) || (saved?.cpu && db.findCpu(saved.cpu)?.name) || 'Ryzen 5 5600',
    ram: +(q.get('ram') || saved?.ram || 16),
    os: q.get('os') || saved?.os || 'Windows 11',
    vramOverride: q.get('vram') ? +q.get('vram') : (saved?.vramOverride || null),
    mode: q.get('mode') === 'on' ? 'on' : 'off',
    build: q.get('build') && community.builds[q.get('build')] ? q.get('build') : null,
    vendorFilter: 'ALL',
    fullCatalog: false,
    cmpGpuB: 'RTX 4070',
    modalTab: 'gpu',
  };

  $('#ri-lede').innerHTML = esc(t('runit.lede', { n: community.totals.testers.toLocaleString(locale()) }))
    .replace(community.totals.testers.toLocaleString(locale()), `<b id="tot-testers">${community.totals.testers.toLocaleString(locale())}</b>`);
  $('#ri-db-count').textContent = t('runit.dbCount', {
    gpus: db.counts.allGpus.toLocaleString(locale()),
    cpus: db.counts.allCpus.toLocaleString(locale()),
  });

  const fGpu = $('#f-gpu'), fCpu = $('#f-cpu'), fRam = $('#f-ram'), fOs = $('#f-os'), fBuild = $('#f-build'), fVram = $('#f-vram');
  fGpu.placeholder = t('runit.searchGpuPh');
  fCpu.placeholder = t('runit.searchCpuPh');

  const gpuCombo = mountCombo({
    input: fGpu,
    list: $('#list-gpu'),
    searchFn: (query, limit) => db.searchGpus(query, limit),
    formatSub: (g) => `${g.vram} GB${g.g3dMark ? ` · ${g.g3dMark.toLocaleString(locale())} pts` : ''}`,
    formatTag: (g) => (g.testedCatalog ? 'Lab' : t('runit.tagDb')),
    onPick: (g) => { state.gpu = g.name; state.vramOverride = null; syncForm(); render(); },
  });
  const cpuCombo = mountCombo({
    input: fCpu,
    list: $('#list-cpu'),
    searchFn: (query, limit) => db.searchCpus(query, limit),
    formatSub: (c) => (c.cpuMark ? `${c.cpuMark.toLocaleString(locale())} pts` : `idx ${c.index}`),
    formatTag: (c) => (c.testedCatalog ? 'Lab' : t('runit.tagDb')),
    onPick: (c) => { state.cpu = c.name; syncForm(); render(); },
  });

  for (const id of rankedBuildIds) {
    const b = community.builds[id];
    fBuild.add(new Option(`${b.name} (${b.lab?.score ?? 0}%)`, id));
  }

  fetch('../api/lab/me', { credentials: 'same-origin' })
    .then((r) => (r.ok && (r.headers.get('content-type') || '').includes('json') ? r.json() : null))
    .then((me) => {
      const rigs = me?.rigs || [];
      if (!rigs.length) return;
      const sel = $('#f-saved');
      sel.innerHTML = `<option value="">${esc(t('runit.savedPc'))}</option>` + rigs.map((r, i) => `<option value="${i}">${esc(r.label)}: ${esc(r.gpu)}</option>`).join('');
      sel.classList.remove('hidden');
      sel.onchange = () => {
        const r = rigs[+sel.value];
        if (!r) return;
        if (db.findGpu(r.gpu)) state.gpu = db.findGpu(r.gpu).name;
        if (db.findCpu(r.cpu)) state.cpu = db.findCpu(r.cpu).name;
        state.ram = Number(r.ram) || state.ram;
        state.os = r.os || state.os;
        state.vramOverride = null;
        syncForm();
        render();
      };
    })
    .catch(() => {});

  const modal = $('#hw-modal');
  modal.addEventListener('click', (ev) => { if (ev.target === modal) modal.close(); });

  function currentPc() {
    return {
      gpu: state.gpu, cpu: state.cpu, ram: state.ram, os: state.os,
      ...(state.vramOverride ? { vramOverride: state.vramOverride } : {}),
    };
  }

  function maybeFetchLiveBuildStats(buildId) {
    if (!buildId || liveStatsFetched.has(buildId)) return;
    liveStatsFetched.add(buildId);
    fetch(`../api/lab/stats/${encodeURIComponent(buildId)}`, { credentials: 'same-origin' })
      .then((r) => (r.ok && (r.headers.get('content-type') || '').includes('json') ? r.json() : null))
      .then((d) => {
        if (!d?.modes) return;
        const packMode = (m) => ({
          reports: m?.reports ?? 0,
          hours: m?.hours ?? 0,
          crashesPerHour: m?.crashes?.perHour ?? null,
          fps: { n: m?.fps?.n ?? 0, median: m?.fps?.median ?? null, p25: m?.fps?.p25 ?? null, p75: m?.fps?.p75 ?? null, low: m?.fps?.low ?? null },
          byCard: m?.fps?.byCard || [],
          byCpu: m?.fps?.byCpu || [],
          vramByCap: m?.vram?.byCap || [],
          ramByCap: m?.ram?.byCap || [],
        });
        hwTests.builds[buildId] = {
          name: d.build?.name || community.builds[buildId]?.name || buildId,
          totals: d.totals || { testers: 0, reports: 0 },
          modes: { off: packMode(d.modes?.off), on: packMode(d.modes?.on) },
          sameCards: d.sameCards || [],
          recent: d.recent || [],
        };
        renderHwSummary();
        if (modal.open) renderModal();
      })
      .catch(() => {});
  }

  function maybeFetchLiveHardware(gpuName, cpuName) {
    const key = `${gpuName}||${cpuName}`;
    if (liveHwCache.has(key)) return;
    liveHwCache.set(key, null);
    fetch(`../api/lab/hardware?gpu=${encodeURIComponent(gpuName)}&cpu=${encodeURIComponent(cpuName)}`, { credentials: 'same-origin' })
      .then((r) => (r.ok && (r.headers.get('content-type') || '').includes('json') ? r.json() : null))
      .then((d) => {
        if (!d || (!Array.isArray(d.gpuReports) && !Array.isArray(d.cpuReports))) return;
        liveHwCache.set(key, d);
        renderHwSummary();
        if (modal.open) renderModal();
      })
      .catch(() => {});
  }

  function renderHwSummary() {
    const pc = currentPc();
    const liveHw = liveHwCache.get(`${pc.gpu}||${pc.cpu}`) || null;
    const hw = summariseUserHardware(hwTests, liveHw, community, pc, state.build, state.mode, db);
    const gpuLine = hw.totalGpuTests > 0
      ? t('runit.hwGpuTested', { gpu: pc.gpu, n: hw.totalGpuTests, builds: hw.uniqueGpuBuilds })
      : t('runit.hwGpuUntested', { gpu: pc.gpu });
    const cpuLine = hw.totalCpuTests > 0
      ? t('runit.hwCpuTested', { cpu: pc.cpu, n: hw.totalCpuTests })
      : t('runit.hwCpuUntested', { cpu: pc.cpu });

    $('#hw-summary').innerHTML = `
      <div class="ri-hw-bar">
        <div class="ri-hw-bar-info">
          <div class="eyebrow" style="margin:0">${esc(t('runit.hwBarTitle'))}</div>
          <div class="ri-hw-bar-lines">
            <span>${esc(gpuLine)}</span>
            <span>${esc(cpuLine)}</span>
          </div>
        </div>
        <button class="btn" id="btn-hw-more" type="button">${esc(t('runit.hwSeeMore'))}</button>
      </div>`;
    $('#btn-hw-more').onclick = openHwModal;
  }

  function renderModal() {
    const pc = currentPc();
    const gpuObj = db.findGpu(pc.gpu);
    const cpuObj = db.findCpu(pc.cpu);
    const liveHw = liveHwCache.get(`${pc.gpu}||${pc.cpu}`) || null;
    const hw = summariseUserHardware(hwTests, liveHw, community, pc, state.build, state.mode, db);
    const entry = community.builds[state.build];
    const modeLabel = (m) => (m === 'on' ? t('runit.rtOn') : t('runit.rtOff'));
    const stepLabel = (k) => t(`runit.step.${k || 'none'}`);
    const effVram = state.vramOverride || gpuObj?.vram || '–';

    const gpuRowHtml = (r) => {
      if (r.kind === 'group-agg') {
        return `<tr class="ri-agg-row" data-modal-build="${esc(r.buildId)}" data-modal-mode="${r.rt}" style="cursor:pointer">
          <td data-label="${esc(t('runit.colBuild'))}"><b>${esc(r.buildName)}</b></td>
          <td data-label="${esc(t('runit.colRt'))}">${esc(modeLabel(r.rt))}</td>
          <td colspan="2" class="muted">${esc(t('runit.modalAggMany', { n: r.count, fps: r.fps }))}</td>
          <td class="num" data-label="fps"><b>${r.fps}</b></td>
          <td class="num" data-label="${esc(t('runit.colWhen'))}">–</td>
        </tr>`;
      }
      if (r.kind === 'single-agg') {
        return `<tr class="ri-agg-row" data-modal-build="${esc(r.buildId)}" data-modal-mode="${r.rt}" style="cursor:pointer">
          <td data-label="${esc(t('runit.colBuild'))}"><b>${esc(r.buildName)}</b></td>
          <td data-label="${esc(t('runit.colRt'))}">${esc(modeLabel(r.rt))}</td>
          <td data-label="${esc(t('runit.colCpu'))}" class="muted">${esc(t('runit.modalAggOne'))}</td>
          <td data-label="${esc(t('runit.colReached'))}">${esc(stepLabel('playable'))}</td>
          <td class="num" data-label="fps"><b>${r.fps}</b></td>
          <td class="num" data-label="${esc(t('runit.colWhen'))}">–</td>
        </tr>`;
      }
      return `<tr data-modal-build="${esc(r.buildId)}" data-modal-mode="${r.rt}" style="cursor:pointer">
        <td data-label="${esc(t('runit.colBuild'))}"><b>${esc(r.buildName)}</b></td>
        <td data-label="${esc(t('runit.colRt'))}">${esc(modeLabel(r.rt))}</td>
        <td data-label="${esc(t('runit.colCpu'))}">${esc(r.cpu || '–')}${(db.findCpu(r.cpu)?.name || r.cpu) === (cpuObj?.name || pc.cpu) ? ' <span class="ri-badge-match">✓</span>' : ''}</td>
        <td data-label="${esc(t('runit.colReached'))}">${esc(stepLabel(r.reached))}</td>
        <td class="num" data-label="fps">${r.fps != null ? `<b>${r.fps}</b>${r.low != null ? ` <small class="muted">(${r.low})</small>` : ''}` : '–'}</td>
        <td class="num" data-label="${esc(t('runit.colWhen'))}">${esc(formatUpdatedAgo(r.at))}</td>
      </tr>`;
    };

    const cpuRowHtml = (r) => {
      if (r.kind === 'cpu-agg') {
        return `<tr class="ri-agg-row" data-modal-build="${esc(r.buildId)}" data-modal-mode="${r.rt}" style="cursor:pointer">
          <td data-label="${esc(t('runit.colBuild'))}"><b>${esc(r.buildName)}</b></td>
          <td data-label="${esc(t('runit.colRt'))}">${esc(modeLabel(r.rt))}</td>
          <td colspan="2" class="muted">${esc(t('runit.modalCpuAggMany', { n: r.count, fps: r.fps }))}</td>
          <td class="num" data-label="fps"><b>${r.fps}</b></td>
          <td class="num" data-label="${esc(t('runit.colWhen'))}">–</td>
        </tr>`;
      }
      const rGpuObj = db.findGpu(r.gpu);
      return `<tr data-modal-build="${esc(r.buildId)}" data-modal-mode="${r.rt}" style="cursor:pointer">
        <td data-label="${esc(t('runit.colBuild'))}"><b>${esc(r.buildName)}</b></td>
        <td data-label="${esc(t('runit.colRt'))}">${esc(modeLabel(r.rt))}</td>
        <td data-label="${esc(t('runit.gpu'))}"><b class="${vcls(rGpuObj?.vendor)}">${esc(r.gpu || '–')}</b>${(rGpuObj?.name || r.gpu) === (gpuObj?.name || pc.gpu) ? ' <span class="ri-badge-match">✓</span>' : ''}</td>
        <td data-label="${esc(t('runit.colReached'))}">${esc(stepLabel(r.reached))}</td>
        <td class="num" data-label="fps">${r.fps != null ? `<b>${r.fps}</b>${r.low != null ? ` <small class="muted">(${r.low})</small>` : ''}` : '–'}</td>
        <td class="num" data-label="${esc(t('runit.colWhen'))}">${esc(formatUpdatedAgo(r.at))}</td>
      </tr>`;
    };

    modal.innerHTML = `
      <header class="ls-head">
        <div>
          <p class="ls-kicker">${esc(pc.gpu)} · ${esc(pc.cpu)}</p>
          <h2 id="hwm-title">${esc(t('runit.modalTitle'))}</h2>
        </div>
        <button type="button" class="ls-close" id="hwm-close" aria-label="${esc(t('runit.modalClose'))}">×</button>
      </header>
      <div class="ri-modal-body">
        <div class="ri-modal-sec" style="margin-top:0">
          <h3>${esc(t('runit.modalSpecs'))}</h3>
          <div class="ri-spec-grid">
            <div class="ri-spec-card">
              <h3><span class="${vcls(gpuObj?.vendor)}">${esc(pc.gpu)}</span><span class="pill">${esc(gpuObj?.testedCatalog ? t('runit.modalSourceLab') : t('runit.modalSourceDb'))}</span></h3>
              <dl class="ri-spec-dl">
                <dt>${esc(t('runit.modalSpecVendor'))}</dt><dd>${esc(gpuObj?.vendor || '–')}</dd>
                <dt>${esc(t('runit.modalSpecVram'))}</dt><dd>${effVram} GB</dd>
                <dt>${esc(t('runit.modalSpecG3d'))}</dt><dd>${gpuObj?.g3dMark ? gpuObj.g3dMark.toLocaleString(locale()) : '–'}</dd>
                <dt>${esc(t('runit.modalSpecLabIdx'))}</dt><dd>${gpuObj?.index ?? '–'}</dd>
              </dl>
            </div>
            <div class="ri-spec-card">
              <h3><span>${esc(pc.cpu)}</span><span class="pill">${esc(cpuObj?.testedCatalog ? t('runit.modalSourceLab') : t('runit.modalSourceDb'))}</span></h3>
              <dl class="ri-spec-dl">
                <dt>${esc(t('runit.modalSpecCpuMark'))}</dt><dd>${cpuObj?.cpuMark ? cpuObj.cpuMark.toLocaleString(locale()) : '–'}</dd>
                <dt>${esc(t('runit.modalSpecLabIdx'))}</dt><dd>${cpuObj?.index ?? '–'}</dd>
                <dt>${esc(t('runit.ram'))}</dt><dd>${pc.ram} GB</dd>
                <dt>${esc(t('runit.os'))}</dt><dd>${esc(pc.os)}</dd>
              </dl>
            </div>
          </div>
          <div class="small muted">
            <b>${esc(t('runit.modalMemTitle', { build: entry?.name || state.build, rt: modeLabel(state.mode) }))}:</b>
            ${hw.vramTierStat ? esc(t('runit.modalMemVram', { gb: hw.vramTierStat.gb, reports: hw.vramTierStat.reports, out: hw.vramTierStat.out, med: hw.vramTierStat.median ?? '–' })) : ''}
            ${hw.vramTierStat && hw.ramTierStat ? ' · ' : ''}
            ${hw.ramTierStat ? esc(t('runit.modalMemRam', { gb: hw.ramTierStat.gb, reports: hw.ramTierStat.reports, out: hw.ramTierStat.out, med: hw.ramTierStat.median ?? '–' })) : ''}
            ${!hw.vramTierStat && !hw.ramTierStat ? esc(t('runit.modalMemNone')) : ''}
          </div>
        </div>

        <div class="ri-modal-sec">
          <h3>${esc(t('runit.modalGpuListTitle', { gpu: pc.gpu, n: hw.totalGpuTests, builds: hw.uniqueGpuBuilds }))}</h3>
          ${hw.gpuItems.length ? `
            <div class="ri-scroll-box">
              <table class="ri-table-cards">
                <thead><tr><th>${esc(t('runit.colBuild'))}</th><th>${esc(t('runit.colRt'))}</th><th>${esc(t('runit.colCpu'))}</th><th>${esc(t('runit.colReached'))}</th><th class="num">fps</th><th class="num">${esc(t('runit.colWhen'))}</th></tr></thead>
                <tbody>${hw.gpuItems.map(gpuRowHtml).join('')}</tbody>
              </table>
            </div>` : `<p class="small muted">${esc(t('runit.modalGpuEmpty', { gpu: pc.gpu }))}</p>`}
        </div>

        <div class="ri-modal-sec">
          <h3>${esc(t('runit.modalCpuListTitle', { cpu: pc.cpu, n: hw.totalCpuTests }))}</h3>
          ${hw.cpuItems.length ? `
            <div class="ri-scroll-box">
              <table class="ri-table-cards">
                <thead><tr><th>${esc(t('runit.colBuild'))}</th><th>${esc(t('runit.colRt'))}</th><th>${esc(t('runit.gpu'))}</th><th>${esc(t('runit.colReached'))}</th><th class="num">fps</th><th class="num">${esc(t('runit.colWhen'))}</th></tr></thead>
                <tbody>${hw.cpuItems.map(cpuRowHtml).join('')}</tbody>
              </table>
            </div>` : `<p class="small muted">${esc(t('runit.modalCpuEmpty', { cpu: pc.cpu }))}</p>`}
        </div>
      </div>`;

    $('#hwm-close').onclick = () => modal.close();
    for (const tr of modal.querySelectorAll('tr[data-modal-build]')) {
      tr.onclick = () => {
        state.build = tr.dataset.modalBuild;
        state.mode = tr.dataset.modalMode;
        modal.close();
        syncForm();
        render();
        $('#s-result').scrollIntoView({ behavior: 'smooth' });
      };
    }
  }

  function openHwModal() {
    renderModal();
    if (!modal.open) modal.showModal();
  }

  function syncForm() {
    gpuCombo.setValue(state.gpu);
    cpuCombo.setValue(state.cpu);
    fRam.value = String(state.ram);
    fOs.value = state.os;
    const gpuObj = db.findGpu(state.gpu);
    $('#vram-wrap').classList.toggle('hidden', !gpuObj?.vramEstimated);
    fVram.value = state.vramOverride ? String(state.vramOverride) : '';
    for (const btn of $('#rt-seg').querySelectorAll('button')) {
      btn.classList.toggle('on', btn.dataset.mode === state.mode);
    }
  }

  function syncUrl() {
    const params = new URLSearchParams({
      gpu: state.gpu, cpu: state.cpu, ram: String(state.ram), os: state.os,
      mode: state.mode, ...(state.build ? { build: state.build } : {}),
      ...(state.vramOverride ? { vram: String(state.vramOverride) } : {}),
    });
    history.replaceState(null, '', `?${params}`);
  }

  function render() {
    const pc = currentPc();
    savePc(pc);
    const best = bestBuilds(community, pc, {}, db);
    if (!state.build || !community.builds[state.build]) {
      state.build = best[state.mode]?.best.id || best.off?.best.id || rankedBuildIds[0];
    }
    fBuild.value = state.build;
    syncUrl();
    maybeFetchLiveBuildStats(state.build);
    maybeFetchLiveHardware(pc.gpu, pc.cpu);

    const confText = (c) => t(`runit.conf.${c}`);
    const confDot = (c) => ({ high: '#16a36a', medium: '#b7a21f', low: '#e5484d' }[c]);
    const modeLabel = (m) => (m === 'on' ? t('runit.rtOn') : t('runit.rtOff'));
    const gpuObj = db.findGpu(pc.gpu);

    renderHwSummary();
    const liveHw = liveHwCache.get(`${pc.gpu}||${pc.cpu}`) || null;
    const hw = summariseUserHardware(hwTests, liveHw, community, pc, state.build, state.mode, db);

    // ---- Screen 2: Best compatible build
    const bestCard = (m) => {
      const b = best[m], label = m === 'on' ? t('runit.rtOn') : t('runit.rtOff');
      const crown = m === 'on' ? t('runit.bestBestOn') : t('runit.bestBestOff');
      if (!b) {
        return `<div class="best off"><span class="crown">${esc(crown)}</span>
          <h2 style="font-size:20px;margin-top:10px">${esc(t('runit.bestNone'))}</h2>
          <p class="muted small">${esc(t('runit.bestNoneWhy', { vendor: gpuObj?.vendor || '' }))}</p></div>`;
      }
      const tr = tierOf(b.best.fps), top = b.best, scale = Math.max(30, top.fps * 1.05);
      return `<div class="best${m === state.mode ? '' : ' off'}"><span class="crown">${esc(crown)}</span>
        <div class="small muted" style="margin-top:6px">${esc(t('runit.rt'))}: ${esc(label)} · ${esc(t('runit.compatBuilds', { n: b.compatible }))}</div>
        <h2>${esc(top.name)}</h2>
        <div class="small muted"><span class="chip"><span class="conf" style="background:${confDot(top.confidence)}"></span>${esc(confText(top.confidence))}</span> ${esc(t('runit.testersCount', { n: top.testers }))}${b.solid ? '' : ` · <b>${esc(t('runit.bestProvisional'))}</b>`}</div>
        <div class="big"><b style="color:${tierVar(tr.key)}">${top.fps.toFixed(1)}</b><span>fps · ${esc(t(`runit.tier.${tr.key}`))}</span></div>
        <div class="meter"><i style="width:${Math.min(100, (top.fps / scale) * 100)}%;background:${tr.color};opacity:.9"></i><u style="left:${(30 / scale) * 100}%"></u></div>
        <div class="small muted" style="display:flex;justify-content:space-between"><span>${top.low}–${top.high} fps</span><span>30 fps</span></div>
        ${b.gain != null ? `<div style="margin-top:10px;font-weight:700;color:var(--tier-target)">${esc(b.gain >= 0.02 ? t('runit.bestGain', { pct: Math.round(b.gain * 100) }) : t('runit.bestTie'))}</div>` : ''}
        ${b.runnerUps.length ? `<div style="margin-top:10px">${b.runnerUps.map((r, i) => `<div class="runner"><span class="muted">${i + 2}.</span><span><b>${esc(r.name)}</b> <span class="muted small">${esc(confText(r.confidence))}</span><span class="t"><i style="width:${(r.fps / top.fps) * 100}%;background:${tierOf(r.fps).color}"></i></span></span><b style="text-align:right">${r.fps.toFixed(1)}</b></div>`).join('')}</div>` : ''}
        ${b.alt ? `<div class="alt">${esc(t('runit.bestAlt', { name: b.alt.name, fps: b.alt.fps.toFixed(1) }))}</div>` : ''}
        <div style="margin-top:12px"><button class="btn" type="button" data-pick-build="${esc(top.id)}" data-pick-mode="${m}">${esc(t('runit.bestDetails'))}</button></div></div>`;
    };
    $('#best').innerHTML = `<div class="small muted" style="margin:-2px 0 14px"><b class="${vcls(gpuObj?.vendor)}">${esc(pc.gpu)}</b> · ${esc(pc.cpu)} · ${pc.ram} GB · ${esc(pc.os)}</div><div class="bestgrid">${bestCard('off')}${bestCard('on')}</div>`;
    for (const btn of $('#best').querySelectorAll('[data-pick-build]')) {
      btn.onclick = () => {
        state.build = btn.dataset.pickBuild;
        state.mode = btn.dataset.pickMode;
        syncForm();
        render();
        $('#s-result').scrollIntoView({ behavior: 'smooth' });
      };
    }

    // ---- Screen 3: Verdict for selected build & mode
    const entry = community.builds[state.build];
    const est = estimate(entry, state.build, state.mode, pc, db);
    const rawRanking = rankGpus(
      entry,
      state.build,
      state.mode,
      { cpu: 'Ryzen 7 7700X', ram: 32, os: pc.os, fullCatalog: state.fullCatalog, includeGpu: pc.gpu, ...(state.vramOverride ? { vramOverride: state.vramOverride } : {}) },
      db,
    );
    const measuredCards = entry.modes?.[state.mode]?.byCard;
    const ranking = rawRanking ? blendMeasured(rawRanking, measuredCards) : null;
    const place = ranking ? placeIn(ranking, pc.gpu, 3) : null;

    if (!est.ok) {
      $('#verdict').innerHTML = `<h2>${esc(entry.name)} <span class="pill">${esc(modeLabel(state.mode))}</span></h2>
        <div class="flag warn">${statusMessage(est)}</div>`;
    } else {
      const tr = tierOf(est.fps), pin = Math.min(99, (est.fps / 40) * 100);
      const flagHtml = (f) => {
        if (f.k === 'db-gpu') {
          const vramMismatch = Math.sign(f.markDeltaPct) !== Math.sign(f.fpsDeltaPct) && f.markDeltaPct !== 0 && f.fpsDeltaPct !== 0;
          const key = vramMismatch && f.vramDiff ? 'runit.flag.dbGpuVram' : 'runit.flag.dbGpu';
          return `<div class="flag">${esc(t(key, {
            ref: f.ref,
            markDelta: fmtPct(f.markDeltaPct),
            fpsDelta: fmtPct(f.fpsDeltaPct),
            vram: f.vram,
            refVram: f.refVram ?? '',
          }))}</div>`;
        }
        if (f.k === 'db-cpu') {
          return `<div class="flag">${esc(t('runit.flag.dbCpu', {
            ref: f.ref,
            markDelta: fmtPct(f.markDeltaPct),
            fpsDelta: fmtPct(f.fpsDeltaPct),
          }))}</div>`;
        }
        const cls = f.k === 'vram-headroom' ? 'ok' : 'warn';
        const keyMap = {
          vram: ['runit.flag.vram', { gpu: pc.gpu, have: f.have, need: f.need }],
          'vram-cache': ['runit.flag.vramCache', { gpu: pc.gpu, have: f.have, need: f.need }],
          ram: ['runit.flag.ram', { have: f.have, need: f.need }],
          cpu: ['runit.flag.cpu', { cpu: f.cpu }],
          'vram-headroom': ['runit.flag.headroom', {}],
          provisional: ['runit.flag.provisional', {}],
          'thin-brand': ['runit.flag.thin', { reports: f.reports }],
        }[f.k];
        return keyMap ? `<div class="flag ${cls}">${esc(t(keyMap[0], keyMap[1]))}</div>` : '';
      };
      const cardMeas = est.measured ? ` · <span class="pill">${esc(t('runit.measured', { n: est.measured }))}</span>` : '';
      const peerNote = (!est.measured && !est.gpu.estimatedFromDb && est.equiv?.gpu)
        ? `<div class="small muted" style="margin-top:8px">${esc(t('runit.peerNote', { ref: est.equiv.gpu.refGpu, fpsDelta: fmtPct(est.equiv.gpu.fpsDeltaPct) }))}</div>`
        : '';
      const baseSource = est.base === 'measured' ? t('runit.baseMeasured') : t('runit.baseProvisional');

      $('#verdict').innerHTML = `
        <div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:14px">
          <div><h2 style="margin:0">${esc(entry.name)} <span class="pill">${esc(t('runit.rt'))}: ${esc(modeLabel(state.mode))}</span>${cardMeas}</h2>
          <div class="small muted"><span class="${vcls(est.gpu.vendor)}"><b>${esc(est.gpu.name)}</b></span> · ${esc(est.cpu.name)} · ${pc.ram} GB · ${esc(pc.os)}</div></div>
          <span class="chip"><span class="conf" style="background:${confDot(est.confidence)}"></span>${esc(confText(est.confidence))}</span>
        </div>
        <div class="verdict">
          <div class="dial">${dialSvg(est.fps)}</div>
          <div>
            <div style="font:800 26px var(--display);color:${tierVar(tr.key)}">${esc(t(`runit.tier.${tr.key}`))}</div>
            <p class="muted" style="margin:4px 0 0"><b>${est.low}–${est.high} fps</b> · 1440p → 4K</p>
            <div class="tierbar">${TIERS.slice().reverse().map((x) => `<i style="background:${x.color};flex:${(TIERS[TIERS.indexOf(x) - 1]?.min ?? 40) - x.min}"></i>`).join('')}<span class="pin" style="left:${pin}%"></span></div>
            <div class="ticks"><span>0</span><span>5</span><span>10</span><span>15</span><span>20</span><span>30</span><span>40+</span></div>
          </div>
        </div>
        <div class="stats">
          ${place ? `<div class="stat"><b>#${place.rank}<small class="muted" style="font:600 14px var(--body)"> / ${place.of}</small></b><span>${esc(t('runit.statRank'))}</span></div>
          <div class="stat"><b>${esc(t('runit.statTop', { pct: 100 - place.percentile + 1 }))}</b><span>${esc(t('runit.statPercentile'))}</span></div>` : ''}
          <div class="stat"><b>${est.score ?? '–'}</b><span>${esc(t('runit.statLabScore', { buildScore: entry.modes?.[state.mode]?.score ?? '–' }))}</span></div>
          <div class="stat"><b>${Math.round((est.fps / 30) * 100)}%</b><span>${esc(t('runit.statTarget'))}</span></div>
        </div>
        ${est.flags.map(flagHtml).join('')}
        ${peerNote}
        <div class="ri-actions" style="margin-top:14px">
          <button class="btn" id="btn-verdict-tests" type="button">${esc(t('runit.hwSeeReal', { n: hw.totalGpuTests }))}</button>
          <button class="btn" id="btn-share" type="button">${esc(t('runit.share'))}</button>
          <a class="btn" href="./#report/${encodeURIComponent(state.build)}">${esc(t('runit.testedDiff'))}</a>
        </div>
        <div class="small muted" style="margin-top:12px">${esc(t('runit.baseLine', { fps: est.baseFps.toFixed(1), source: baseSource, ref: community.reference || 'RTX 4070 / Ryzen 7 7700X', testers: entry.modes?.[state.mode]?.testers ?? 0 }))}</div>`;

      $('#btn-verdict-tests').onclick = openHwModal;
      $('#btn-share').onclick = () => sharePng({ buildName: entry.name, modeName: modeLabel(state.mode), pc, est, place });
    }

    // ---- Screen 4: Internal GPU rank + head-to-head comparator
    if (!ranking) {
      $('#rankcard').innerHTML = `<p class="muted">${esc(t('runit.status.nodata'))}</p>`;
    } else {
      const filtered = state.vendorFilter === 'ALL'
        ? ranking.ranked
        : ranking.ranked.filter((r) => r.vendor === state.vendorFilter);
      const maxBar = Math.max(1, ...filtered.map((r) => r.high));
      const rowHtml = (r, me) => `<div class="rk${me ? ' me' : ''}"><span class="n">#${r.rank}</span><span><b class="${vcls(r.vendor)}">${esc(r.gpu)}</b> <small>${r.vram} GB</small>${r.measured ? ` <span class="pill">${esc(t('runit.measured', { n: r.measured }))}</span>` : (!r.testedCatalog ? ` <span class="pill">${esc(t('runit.tagDb'))}</span>` : '')}</span><span class="t"><i style="width:${(r.fps / maxBar) * 100}%;background:${tierOf(r.fps).color}"></i><u style="left:${(r.low / maxBar) * 100}%;width:${((r.high - r.low) / maxBar) * 100}%;background:${tierOf(r.fps).color}"></u></span><span class="v">${r.fps.toFixed(1)}</span></div>`;

      let listHtml = '';
      if (state.vendorFilter === 'ALL' && place) {
        const top = ranking.ranked.slice(0, 5);
        const bottom = ranking.ranked.slice(-3);
        const mid = [...place.above, place, ...place.below].filter((x) => !top.some((y) => y.gpu === x.gpu) && !bottom.some((y) => y.gpu === x.gpu));
        const gapCount = Math.max(0, (mid[0]?.rank ?? 6) - 6);
        listHtml = top.map((r) => rowHtml(r, r.gpu === pc.gpu)).join('')
          + (gapCount > 0 ? `<div class="gap">· · · ${gapCount} · · ·</div>` : '')
          + mid.map((r) => rowHtml(r, r.gpu === pc.gpu)).join('')
          + (mid.length ? '<div class="gap">· · ·</div>' : '')
          + bottom.filter((r) => !top.some((y) => y.gpu === r.gpu) && !mid.some((y) => y.gpu === r.gpu)).map((r) => rowHtml(r, r.gpu === pc.gpu)).join('');
      } else {
        listHtml = filtered.slice(0, 20).map((r) => rowHtml(r, r.gpu === pc.gpu)).join('');
      }

      const up = place ? upgradeStep(ranking, pc.gpu, 1.5) : null;
      const cmp2 = compareTwoGpus(entry, state.build, state.mode, pc.gpu, state.cmpGpuB, pc, db);
      let cmpText = '';
      if (cmp2.ok) {
        if (Math.abs(cmp2.fpsDeltaPct) < 2) {
          cmpText = t('runit.cmpCardTie', { a: cmp2.a.gpu.name, fpsA: cmp2.a.fps.toFixed(1), b: cmp2.b.gpu.name, fpsB: cmp2.b.fps.toFixed(1) });
        } else {
          cmpText = t('runit.cmpCardVerdict', {
            a: cmp2.a.gpu.name, fpsA: cmp2.a.fps.toFixed(1),
            b: cmp2.b.gpu.name, fpsB: cmp2.b.fps.toFixed(1),
            fpsDelta: fmtPct(cmp2.fpsDeltaPct),
            markDelta: cmp2.markDeltaPct != null ? fmtPct(cmp2.markDeltaPct) : '–',
          });
        }
      } else {
        cmpText = statusMessage(cmp2.a.ok ? cmp2.b : cmp2.a);
      }

      $('#rankcard').innerHTML = `
        <div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:12px">
          <div><h2 style="margin:0">${esc(entry.name)} · ${esc(modeLabel(state.mode))}</h2><div class="small muted">${esc(t('runit.rankSub', { total: ranking.total, untested: ranking.untested.length, fps: ranking.baseFps }))}</div></div>
          <div class="ri-actions">
            <div class="ri-seg" id="scope-seg">
              <button type="button" data-scope="lab" class="${!state.fullCatalog ? 'on' : ''}">${esc(t('runit.scopeLab', { n: db.counts.labGpus }))}</button>
              <button type="button" data-scope="all" class="${state.fullCatalog ? 'on' : ''}">${esc(t('runit.scopeAll', { n: db.counts.allGpus.toLocaleString(locale()) }))}</button>
            </div>
            <div class="ri-seg" id="vf-seg">${['ALL', 'NVIDIA', 'AMD', 'Intel'].map((v) => `<button type="button" data-vf="${v}" class="${state.vendorFilter === v ? 'on' : ''}">${v === 'ALL' ? esc(t('runit.filterAll')) : v}</button>`).join('')}</div>
          </div>
        </div>
        ${listHtml}
        ${up && place ? `<div class="flag ok" style="margin-top:12px">${esc(t('runit.next', { gpu: up.gpu, fps: up.fps, mult: (up.fps / place.fps).toFixed(1) }))}</div>` : ''}
        <div class="ri-cmp-box">
          <div class="ri-cmp-head">
            <b>${esc(t('runit.cmpCardTitle'))}</b>
            <div class="ri-combo">
              <input id="cmp-gpu-b" type="text" autocomplete="off" value="${esc(state.cmpGpuB)}" placeholder="${esc(t('runit.cmpCardPh'))}" role="combobox" aria-expanded="false" aria-controls="cmp-list-b">
              <div class="ri-combo-list hidden" id="cmp-list-b" role="listbox"></div>
            </div>
          </div>
          <div class="flag${cmp2.ok && cmp2.fpsDeltaPct >= 0 ? ' ok' : ''}" id="cmp-verdict">${cmp2.ok ? esc(cmpText) : cmpText}</div>
        </div>`;

      for (const btn of $('#vf-seg').querySelectorAll('button')) {
        btn.onclick = () => { state.vendorFilter = btn.dataset.vf; render(); };
      }
      for (const btn of $('#scope-seg').querySelectorAll('button')) {
        btn.onclick = () => { state.fullCatalog = btn.dataset.scope === 'all'; render(); };
      }
      mountCombo({
        input: $('#cmp-gpu-b'),
        list: $('#cmp-list-b'),
        searchFn: (query, limit) => db.searchGpus(query, limit),
        formatSub: (g) => `${g.vram} GB${g.g3dMark ? ` · ${g.g3dMark.toLocaleString(locale())} pts` : ''}`,
        formatTag: (g) => (g.testedCatalog ? 'Lab' : t('runit.tagDb')),
        onPick: (g) => { state.cmpGpuB = g.name; render(); },
      });
    }

    // ---- Screen 5: All builds on this PC
    const cmp = compareBuilds(community, pc, db);
    const bestFps = cmp.ok[0]?.fps || 1;
    $('#cmp').innerHTML = `
      <div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:8px">
        <div><h2 style="margin:0">${esc(t('runit.compareTitle'))}</h2><div class="small muted"><b class="${vcls(gpuObj?.vendor)}">${esc(pc.gpu)}</b> · ${esc(pc.cpu)} · ${pc.ram} GB · ${esc(pc.os)}</div></div>
        <span class="chip">${esc(t('runit.cmpSummary', { ok: cmp.ok.length, blocked: cmp.blocked.length, nodata: cmp.nodata.length }))}</span>
      </div>
      <table class="ri-table-cards"><thead><tr><th>#</th><th>${esc(t('runit.colBuild'))}</th><th>${esc(t('runit.colRt'))}</th><th class="num">fps</th><th></th><th>${esc(t('runit.colTier'))}</th><th class="num">${esc(t('runit.colScore'))}</th><th>${esc(t('runit.colConf'))}</th></tr></thead><tbody>
      ${cmp.ok.map((r, i) => `<tr class="${i === 0 ? 'best-row' : ''}" data-row-build="${esc(r.id)}" data-row-mode="${r.mode}" style="cursor:pointer">
        <td data-label="#">${i + 1}</td>
        <td data-label="${esc(t('runit.colBuild'))}"><b>${esc(r.name)}</b></td>
        <td data-label="${esc(t('runit.colRt'))}">${esc(modeLabel(r.mode))}</td>
        <td class="num" data-label="fps"><b>${r.fps.toFixed(1)}</b></td>
        <td style="width:20%"><span class="bar" style="width:${(r.fps / bestFps) * 100}%;background:${tierOf(r.fps).color}"></span></td>
        <td data-label="${esc(t('runit.colTier'))}">${esc(t(`runit.tier.${r.tier}`))}</td>
        <td class="num" data-label="${esc(t('runit.colScore'))}">${r.score ?? '–'}</td>
        <td data-label="${esc(t('runit.colConf'))}"><span class="conf" style="background:${confDot(r.confidence)}"></span>${esc(confText(r.confidence))}</td>
      </tr>`).join('')}
      </tbody></table>
      ${(cmp.blocked.length || cmp.nodata.length) ? `<details class="ri-blocked"><summary>${esc(t('runit.withoutEstimate', { n: cmp.blocked.length + cmp.nodata.length }))}</summary><ul>${[...cmp.blocked, ...cmp.nodata].map((r) => `<li><b>${esc(r.name)}</b> (${esc(modeLabel(r.mode))}): ${statusMessage(r)}</li>`).join('')}</ul></details>` : ''}`;
    for (const tr of $('#cmp').querySelectorAll('tr[data-row-build]')) {
      tr.onclick = () => {
        state.build = tr.dataset.rowBuild;
        state.mode = tr.dataset.rowMode;
        syncForm();
        render();
        $('#s-result').scrollIntoView({ behavior: 'smooth' });
      };
    }

    // ---- Screen 6: Your card in each project
    const cardRows = [];
    for (const [id, en] of Object.entries(community.builds)) {
      for (const m of ['off', 'on']) {
        const r0 = rankGpus(en, id, m, { cpu: 'Ryzen 7 7700X', ram: 32, os: pc.os, includeGpu: pc.gpu, ...(state.vramOverride ? { vramOverride: state.vramOverride } : {}) }, db);
        if (!r0) continue;
        const r = blendMeasured(r0, en.modes?.[m]?.byCard);
        const p = placeIn(r, pc.gpu, 0);
        if (!p) continue;
        cardRows.push({ name: en.name, m, p, total: r.total });
      }
    }
    cardRows.sort((a, b) => a.p.rank / a.total - b.p.rank / b.total || b.p.fps - a.p.fps);
    $('#mycard').innerHTML = `<h2 style="margin-top:0">${esc(pc.gpu)}</h2>
      <table class="ri-table-cards"><thead><tr><th>${esc(t('runit.colBuild'))}</th><th>${esc(t('runit.colRt'))}</th><th class="num">${esc(t('runit.colRank'))}</th><th class="num">fps</th><th>${esc(t('runit.colPercentile'))}</th></tr></thead><tbody>
      ${cardRows.slice(0, 12).map((x) => `<tr>
        <td data-label="${esc(t('runit.colBuild'))}"><b>${esc(x.name)}</b></td>
        <td data-label="${esc(t('runit.colRt'))}">${esc(modeLabel(x.m))}</td>
        <td class="num" data-label="${esc(t('runit.colRank'))}">#${x.p.rank} / ${x.total}</td>
        <td class="num" data-label="fps">${x.p.fps.toFixed(1)}</td>
        <td data-label="${esc(t('runit.colPercentile'))}"><span class="bar" style="width:${x.p.percentile * 0.9}px;background:var(--accent)"></span> ${x.p.percentile}%</td>
      </tr>`).join('')}
      </tbody></table>`;
  }

  // Events
  $('#pc-form').onsubmit = (ev) => {
    ev.preventDefault();
    state.ram = +fRam.value;
    state.os = fOs.value;
    state.vramOverride = fVram.value ? +fVram.value : null;
    render();
  };
  for (const btn of $('#rt-seg').querySelectorAll('button')) {
    btn.onclick = () => { state.mode = btn.dataset.mode; syncForm(); render(); };
  }
  fRam.onchange = () => { state.ram = +fRam.value; render(); };
  fOs.onchange = () => { state.os = fOs.value; render(); };
  fVram.onchange = () => { state.vramOverride = fVram.value ? +fVram.value : null; render(); };
  fBuild.onchange = () => { state.build = fBuild.value; render(); };

  $('#btn-detect').onclick = async () => {
    const res = await detectBrowserGpu(db);
    const msg = $('#ri-detect-msg');
    msg.classList.remove('hidden', 'ok', 'warn');
    if (res.kind === 'ok' && res.gpu) {
      state.gpu = res.gpu.name;
      state.vramOverride = null;
      syncForm();
      render();
      msg.classList.add('ok');
      msg.textContent = t('runit.detectOk', { gpu: state.gpu, raw: res.raw });
    } else if (res.kind === 'masked') {
      msg.classList.add('warn');
      msg.textContent = t('runit.detectMasked', { raw: res.raw });
    } else {
      msg.classList.add('warn');
      msg.textContent = t('runit.detectFailRaw', { raw: res.raw });
    }
  };

  $('#f-dxdiag').onchange = async (ev) => {
    const file = ev.target.files[0];
    if (!file) return;
    const info = db.parseDxDiag(await file.text());
    const msg = $('#ri-detect-msg');
    msg.classList.remove('hidden', 'ok', 'warn');
    if (info.gpu && db.findGpu(info.gpu)) state.gpu = db.findGpu(info.gpu).name;
    if (info.cpu && db.findCpu(info.cpu)) state.cpu = db.findCpu(info.cpu).name;
    if (info.ram) state.ram = [8, 16, 32, 64].reduce((a, b) => (Math.abs(b - info.ram) < Math.abs(a - info.ram) ? b : a));
    if (info.os && ['Windows 11', 'Windows 10', 'Linux'].includes(info.os)) state.os = info.os;
    state.vramOverride = null;
    syncForm();
    render();
    msg.classList.add(info.gpu ? 'ok' : 'warn');
    msg.textContent = t('runit.dxdiagOk', { gpu: info.gpu || info.gpuText || '–' });
  };

  $('#ri-how').textContent = t('runit.how');
  $('#ri-updated').textContent = t('runit.updated', { ago: formatUpdatedAgo(community.updated) });

  syncForm();
  render();
}

main();
