// PortWatch fps estimator page (fps/): the visitor's specs in, every build's expected frame rate out, drawn from
// the Lab's real reports (GET /api/lab/samples) by assets/js/fps-estimate.js, with how accurate each estimate has
// been on real testers. Specs live in the address bar's #hash (never sent to a server) and in localStorage.
import { GPUS, CPUS, guessGpu } from './lab-hardware.js';
import { labNotice, LAB_PLATFORMS, labSystemMark, osFamily } from './lab-engine.js';
import { readSamples, fitHardware, machine, estimate, backtest, confidence, pooled } from './fps-estimate.js';

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const form = $('#spec');
const out = $('#out');
const RAMS = [8, 12, 16, 24, 32, 48, 64, 96, 128];
const MIN_REPORTS = 10; // reports from the game world in this RT mode before a build gets an estimate at all
const STORE = 'pw-fps-spec';
const RULE = 'Every report was played at a 4K output rendered at 1440p and upscaled (DLSS or FSR on Quality, XeSS on Ultra Quality, or the game\'s own upscaler at 67%), with no frame generation of any kind. Your own settings may differ.';

const ICON = {
  users: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="3.2"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/><path d="M16 4.8a3.2 3.2 0 0 1 0 6.4M18.5 14.4c1.6.9 2.5 3 2.5 5.6"/></svg>',
  card: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="6" width="19" height="11" rx="2"/><circle cx="9" cy="11.5" r="2.6"/><circle cx="16" cy="11.5" r="2.6"/><path d="M5 17v2.5M9 17v2.5"/></svg>',
  shield: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 5 6v5.5c0 4.3 3 7.8 7 9.5 4-1.7 7-5.2 7-9.5V6Z"/><path d="m9 12 2 2 4-4"/></svg>',
  warn: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 2 20h20Z"/><path d="M12 10v4.5M12 17.5v.1"/></svg>',
  doc: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h8l4 4v14H6Z"/><path d="M14 3v4h4M9 12h6M9 16h6"/></svg>',
  clock: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  screen: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="4" width="19" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></svg>',
  chart: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/></svg>',
  flask: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M9.5 3h5M10.5 3v6.1L5 18.2A1.9 1.9 0 0 0 6.6 21h10.8a1.9 1.9 0 0 0 1.6-2.8L13.5 9.1V3"/></svg>',
  chev: '<svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>',
};

// ---------- number words ----------
const fpsText = (v) => (v == null ? '–' : v < 10 ? (Math.round(v * 10) / 10).toFixed(1) : String(Math.round(v)));
const pct = (v) => `${Math.round((v || 0) * 100)}%`;
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString('en')} ${n === 1 ? one : many}`;
const ago = (at) => {
  const m = Math.max(0, Math.round((Date.now() - at) / 60e3));
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
};
const CONF_WORD = { high: 'High confidence', medium: 'Medium confidence', low: 'Low confidence' };

// ---------- the form ----------
const vendorGroups = ['NVIDIA', 'AMD', 'Intel'].map((v) => `<optgroup label="${v}">${GPUS.filter((g) => g.vendor === v).map((g) => `<option>${esc(g.name)}</option>`).join('')}</optgroup>`).join('');
form.gpu.innerHTML = `<option value="">Pick your card</option>${vendorGroups}`;
const cpuGroup = (label, test) => `<optgroup label="${label}">${CPUS.filter((c) => test(c.name)).map((c) => c.name).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).map((n) => `<option>${esc(n)}</option>`).join('')}</optgroup>`;
form.cpu.innerHTML = `<option value="">Not sure</option>${cpuGroup('AMD', (n) => /^(Ryzen|Threadripper)/.test(n))}${cpuGroup('Intel', (n) => /^(Core|Xeon|Celeron)/.test(n))}`;
form.ram.innerHTML = `<option value="">Not sure</option>${RAMS.map((r) => `<option value="${r}">${r} GB</option>`).join('')}`;

function detectGpu() {
  try {
    const gl = document.createElement('canvas').getContext('webgl');
    if (!gl) return null;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    return guessGpu(String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)))?.name || null;
  } catch { return null; }
}
const detectOs = () => (/Linux/i.test(navigator.userAgent) && !/Android/i.test(navigator.userAgent) ? 'Linux' : 'Windows');

function readForm() {
  return { gpu: form.gpu.value, cpu: form.cpu.value, ram: form.ram.value, os: form.os.value, rt: form.rt.value, proof: form.proof.checked };
}
function fillForm(spec) {
  const pick = (sel, v) => { if (v != null && [...sel.options].some((o) => (o.value || o.text) === String(v))) sel.value = String(v); };
  pick(form.gpu, spec.gpu); pick(form.cpu, spec.cpu); pick(form.ram, spec.ram);
  if (spec.os === 'Windows' || spec.os === 'Linux') form.os.value = spec.os;
  if (spec.rt === 'on' || spec.rt === 'off') form.rt.value = spec.rt;
  if (spec.proof != null) form.proof.checked = spec.proof === true || spec.proof === '1';
}
// The #hash: the specs, plus `build` when a build card's "Estimate my fps" pill sent you here (that build goes in
// the big card at the top, and its row opens). Only the keys present: a pill link carries just build and RT mode,
// and the specs saved on this browser fill in the rest.
function fromHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  const spec = {};
  for (const k of ['gpu', 'cpu', 'ram', 'os', 'rt', 'proof']) if (p.has(k)) spec[k] = p.get(k);
  const build = /^[a-z0-9-]{1,40}$/.test(p.get('build') || '') ? p.get('build') : null;
  return { spec, build, any: [...p.keys()].length > 0 };
}
let focus = null; // the build a pill sent you to, or null for the best on your PC
function saveSpec(spec) {
  const p = new URLSearchParams();
  if (focus) p.set('build', focus);
  for (const k of ['gpu', 'cpu', 'ram', 'os', 'rt']) if (spec[k]) p.set(k, spec[k]);
  if (spec.proof) p.set('proof', '1');
  history.replaceState(null, '', `${location.pathname}${location.search}#${p}`);
  try { localStorage.setItem(STORE, JSON.stringify(spec)); } catch { /* private mode */ }
}

// ---------- data ----------
let data = null, hw = null, rigs = [];

async function load() {
  const res = await fetch('../api/lab/samples', { credentials: 'same-origin' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const payload = await res.json();
  data = readSamples(payload);
  hw = fitHardware(data.builds);
}
// Signed in to the Lab: the PCs saved there, one click each. Signed out (or the Lab is down): nothing shows.
async function loadRigs() {
  try {
    const me = await fetch('../api/lab/me', { credentials: 'same-origin' }).then((r) => (r.ok ? r.json() : null));
    rigs = me?.signedIn ? (me.rigs || []).filter((r) => r.gpu) : [];
  } catch { rigs = []; }
  drawRigs();
}
function rigSpec(r) { return { gpu: r.gpu, cpu: r.cpu || '', ram: r.ram ? String(r.ram) : '', os: osFamily(r.os) || 'Windows' }; }
function drawRigs() {
  const box = $('#my-pcs');
  if (!rigs.length) { box.hidden = true; return; }
  const cur = readForm();
  box.hidden = false;
  box.innerHTML = `<span>Your Lab PCs</span>${rigs.map((r, i) => {
    const s = rigSpec(r);
    const on = s.gpu === cur.gpu && s.cpu === cur.cpu && s.ram === cur.ram && s.os === cur.os;
    return `<button type="button" class="pc-chip" data-rig="${i}" aria-pressed="${on}" title="${esc([r.gpu, r.cpu, r.ram ? `${r.ram} GB RAM` : '', r.os].filter(Boolean).join(', '))}">${ICON.screen}${esc(r.label || r.gpu)}</button>`;
  }).join('')}`;
}
$('#my-pcs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-rig]');
  if (!b) return;
  fillForm(rigSpec(rigs[Number(b.dataset.rig)]));
  $('#gpu-detected').hidden = true;
  changed();
});

// ---------- drawing ----------
const chip = (icon, html, title, cls = '') => `<span class="chip ${cls}" title="${esc(title)}">${icon}${html}</span>`;
const meter = (label, v, title, { target = null, digits = pct(v), bar = true } = {}) => `<div class="meter${bar ? '' : ' no-bar'}" title="${esc(title)}"><span>${label}</span><span class="m-track"><i style="width:${Math.round(Math.min(1, Math.max(0, v)) * 100)}%"></i>${target != null ? `<u style="left:${target * 100}%"></u>` : ''}</span><b>${digits}</b></div>`;
const confHtml = (c, title) => (c ? `<span class="conf ${c}" title="${esc(title)}"><span class="bars"><i></i><i></i><i></i></span>${CONF_WORD[c].split(' ')[0]}</span>` : '');

function basisChips() {
  const rows = data.builds.reduce((s, b) => s + b.modes.off.length + b.modes.on.length, 0);
  const withData = data.builds.filter((b) => b.modes.off.length + b.modes.on.length > 0).length;
  $('#basis-chips').innerHTML = [
    chip(ICON.doc, `<b>${rows.toLocaleString('en')}</b>&nbsp;real reports`, 'Each Lab tester\'s latest report on each build and ray-tracing mode, from the last 30 days. Reports from testers staff marked untrusted, and copies of other reports, are left out, as in the Lab\'s scores.'),
    chip(ICON.flask, `<b>${withData}</b>&nbsp;builds`, 'Builds open for testing in the PortWatch Lab.'),
    chip(ICON.clock, `Last ${data.days} days`, 'Reports older than this are left out: builds change fast.'),
    chip(ICON.screen, '1440p → 4K, no frame gen', RULE),
    `<span class="chip live" title="The reports are read again every 10 minutes.">Updated ${ago(data.at)}</span>`,
  ].join('');
}

function confTitle(c, est, test) {
  const miss = test?.enough ? `On ${plural(test.n, 'real tester')} ${test.scope === 'near' ? 'with PCs like yours' : 'most like you'}, it has typically been within ${pct(test.miss)}.` : 'Too few testers to measure how accurate it is.';
  const basis = est.basis === 'near' ? `${plural(est.close, 'tester')} with PCs like yours.` : est.basis === 'brand' ? 'Few testers with PCs like yours: scaled from other cards of your brand.' : 'Nobody with your card brand has tested it yet: scaled from other brands.';
  return `${CONF_WORD[c]}. ${basis} ${miss}`;
}

function track(e, max, rough) {
  const x = (v) => `${(Math.min(v, max) / max) * 100}%`;
  return `<div class="track${rough ? ' is-rough' : ''}" aria-hidden="true">
    <span class="base"></span>${max > 30 ? `<span class="grid30" style="left:${x(30)}"></span>` : ''}
    <span class="band" style="left:${x(e.lo)};width:calc(${x(e.hi)} - ${x(e.lo)})"></span>
    <span class="iqr" style="left:${x(e.p25)};width:calc(${x(e.p75)} - ${x(e.p25)})"></span>
    <span class="mid" style="left:${x(e.fps)}"></span>${e.hi > max ? '<span class="clip">›</span>' : ''}
  </div>`;
}

const stepFor = (top) => (top <= 40 ? 10 : top <= 80 ? 20 : 30);
function axis(max) {
  const step = stepFor(max);
  const ticks = [];
  for (let v = 0; v <= max; v += step) ticks.push(v);
  if (!ticks.includes(30) && max > 30) ticks.push(30);
  ticks.sort((p, q) => p - q);
  return `<div class="axis bcols" aria-hidden="true"><span></span><div class="ticks">${ticks.map((v) => `<span class="${v === 30 ? 't30' : ''}" style="left:${(v / max) * 100}%">${v}${v === max ? ' fps' : ''}</span>`).join('')}</div><span></span><span></span><span></span></div>`;
}

function row(r, max) {
  const { b, e, test, conf, notice } = r;
  const me = r.me;
  const chips = [];
  if (e.basis === 'near') chips.push(chip(ICON.users, `<b>${e.close}</b>`, `${plural(e.close, 'tester')} with a PC like yours (${plural(e.reports, 'report')} count, the closest most).`));
  else chips.push(chip(ICON.users, `<b>${e.close}</b>`, `Only ${plural(e.close, 'tester')} with a PC like yours, too few on their own: ${e.basis === 'brand' ? `this is scaled from ${plural(e.reports, 'report')} on other cards of your brand` : 'nobody with your card brand has tested it yet, so this is scaled from other brands'}, the closest counting most.`, 'warn'));
  if (e.exact) chips.push(chip(ICON.card, `<b>${e.exact}</b>`, `${plural(e.exact, 'tester')} with your exact card, the ${me.g.name}.`));
  if (e.proof) chips.push(chip(ICON.shield, `<b>${e.proof}</b>`, `${plural(e.proof, 'report')} from PCs like yours backed by proof: a 4K screenshot with an fps overlay, a frame-time log the Lab checked, or a staff check.`));
  if (e.inWorld != null && e.inWorld < 0.5) chips.push(chip(ICON.warn, `${pct(e.inWorld)} in-game`, `Only ${pct(e.inWorld)} of testers with PCs like yours got into the game world. The frame rate is from those who did.`, 'warn'));
  if (notice) chips.push(chip(ICON.warn, 'Known issue', notice, 'warn'));
  const low = e.low != null ? `<small title="The 1% low: the slowest 1% of frames, from testers like you.">1% low ${fpsText(e.low)}</small>` : '';
  return `<details class="brow" data-build="${esc(b.id)}">
    <summary class="bcols">
      <span class="bname"><b title="${esc(b.name)}">${esc(b.name)}</b><span class="chips">${chips.join('')}</span></span>
      ${track(e, max, e.basis !== 'near')}
      <span class="bfps" title="${esc(`Expected ${fpsText(e.fps)} fps. 8 in 10 testers like you got ${fpsText(e.lo)} to ${fpsText(e.hi)} fps, half got ${fpsText(e.p25)} to ${fpsText(e.p75)}.`)}"><b>${fpsText(e.fps)}</b><span>fps</span>${low}</span>
      ${confHtml(conf, confTitle(conf, e, test))}
      ${ICON.chev}
    </summary>
    <div class="rbody"></div>
  </details>`;
}

// The reports behind one estimate, one dot each, on the same fps scale as the list.
function dotChart(e, max) {
  const W = 640, pad = 14, r = 4.5, gap = 2 * r + 1.5, maxLanes = 7;
  const x = (v) => pad + (Math.min(v, max) / max) * (W - 2 * pad);
  const dots = e.dots.slice(0, 400).sort((a, b) => a.fps - b.fps);
  const lanes = []; // per lane offset: last x used
  const order = [0]; for (let i = 1; i <= maxLanes; i++) order.push(i, -i);
  let used = 0;
  const placed = dots.map((d) => {
    const px = x(d.fps);
    let lane = order.find((l) => !(l in lanes) || px - lanes[l] >= gap);
    if (lane == null) lane = order.reduce((best, l) => (lanes[l] < lanes[best] ? l : best), 0);
    lanes[lane] = px;
    used = Math.max(used, Math.abs(lane));
    return { d, px, lane };
  });
  const mid = (used + 1) * gap;
  const H = mid * 2 + 20;
  const ticks = [];
  for (let v = 0; v <= max; v += stepFor(max)) ticks.push(v);
  const title = (d) => `${[d.gpu, d.cpu, d.ram ? `${d.ram} GB` : null, d.os].filter(Boolean).join(', ')}: ${fpsText(d.raw)} fps${Math.abs(d.fps - d.raw) >= 0.1 ? ` (${fpsText(d.fps)} on your parts)` : ''}${d.proof ? ', with proof' : ''}`;
  return `<svg class="dots" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(`${e.dots.length} reports, from ${fpsText(Math.min(...e.dots.map((d) => d.fps)))} to ${fpsText(Math.max(...e.dots.map((d) => d.fps)))} fps`)}">
    <rect class="band" x="${x(e.lo)}" y="2" width="${Math.max(0, x(e.hi) - x(e.lo))}" height="${H - 22}" rx="6"/>
    ${max > 30 ? `<line class="g30" x1="${x(30)}" x2="${x(30)}" y1="0" y2="${H - 18}"/>` : ''}
    ${placed.map(({ d, px, lane }) => `<circle class="d${d.exact ? ' exact' : ''}${d.proof ? ' proof' : ''}" cx="${px.toFixed(1)}" cy="${(mid + lane * gap).toFixed(1)}" r="${r}" opacity="${(0.3 + 0.7 * d.w).toFixed(2)}"><title>${esc(title(d))}</title></circle>`).join('')}
    <line class="mid-line" x1="${x(e.fps)}" x2="${x(e.fps)}" y1="0" y2="${H - 18}"/>
    ${ticks.map((v) => `<text class="ax${v === 30 ? ' t30' : ''}" x="${x(v)}" y="${H - 4}" text-anchor="middle">${v}</text>`).join('')}
  </svg>`;
}

function tile(label, value, title, { bar = null, bad = false } = {}) {
  return `<div class="tile${bad ? ' bad' : ''}" title="${esc(title)}"><span>${label}</span><b>${value}</b>${bar != null ? `<span class="m-track"><i style="width:${Math.round(bar * 100)}%"></i></span>` : ''}</div>`;
}

function rowBody(r, max) {
  const { b, e, test, notice } = r;
  const tiles = [
    tile('1% low', e.low != null ? `${fpsText(e.low)}<small>fps</small>` : '–', 'The slowest 1% of frames: how bad the stutters get, from testers like you.'),
    e.inWorld != null ? tile('Got into the game', pct(e.inWorld), `${pct(e.inWorld)} of ${plural(e.tried, 'tester')} like you reached the game world. The rest stopped at a black screen, the logos or the menu.`, { bar: e.inWorld, bad: e.inWorld < 0.5 }) : '',
    tile('Ran out of video memory', pct(e.vramOut), `${pct(e.vramOut)} of testers like you said the game ran out of video memory.`, { bar: e.vramOut, bad: e.vramOut >= 0.25 }),
    tile('30 fps or more', pct(e.at30), `${pct(e.at30)} of testers like you averaged 30 fps or more, after moving their numbers to your parts.`, { bar: e.at30 }),
  ];
  const acc = test?.enough
    ? `<h3>How accurate for this build <small>${test.scope === 'near' ? `${plural(test.n, 'tester')} with PCs like yours, each hidden and estimated from the rest` : `the ${plural(test.n, 'tester')} most like you, each hidden and estimated from the rest`}</small></h3>
      <div class="meters">
        ${meter('Typical miss', 0, `Half of the hidden testers were within ${pct(test.miss)} of the estimate, half further.`, { digits: `±${pct(test.miss)}`, bar: false })}
        ${meter('Within 20%', test.within20, `${pct(test.within20)} of the estimates were within 20% of what the tester really got.`)}
        ${meter('Inside the likely range', test.inRange, `The real result was inside the likely range for ${pct(test.inRange)} of hidden testers. The range aims to hold 8 in 10 (the line).`, { target: 0.8 })}
        ${Math.abs(test.lean) >= 0.08 ? `<p class="basis-note">Estimates here have leaned ${test.lean > 0 ? 'high' : 'low'}, by about ${pct(Math.abs(test.lean))}.</p>` : ''}
      </div>`
    : '<h3>How accurate for this build <small>too few testers to measure it yet</small></h3>';
  return `${notice ? `<p class="lab-notice">${esc(notice)}</p>` : ''}
    <h3>The reports behind it <small>each dot is one tester's latest report, moved to your parts</small></h3>
    ${dotChart(e, max)}
    <div class="dot-legend"><span><i class="exact"></i>Your exact card</span><span><i></i>Similar PC (fainter = less alike)</span><span><i class="proof"></i>With proof</span></div>
    <div class="tiles">${tiles.join('')}</div>
    ${acc}
    <div class="rlinks">
      <a class="btn" href="../lab/#stats/${esc(b.id)}">${ICON.chart}All its stats</a>
      <a class="btn" href="../lab/#report/${esc(b.id)}">${ICON.flask}Report a test</a>
    </div>`;
}

let current = null; // the last render's rows, for opening one

function render() {
  const spec = readForm();
  saveSpec(spec);
  drawRigs();
  if (!data) return;
  const me = machine(spec);
  if (!me.g) {
    out.innerHTML = '<div class="card empty"><b>Pick your graphics card</b><span class="muted">It matters most. Add your processor and RAM to narrow it down.</span></div>';
    return;
  }
  const mode = spec.rt;
  const rows = [], thin = [];
  for (const b of data.builds) {
    const samples = b.modes[mode];
    const world = samples.filter((s) => s.inWorld && (!spec.proof || s.proof >= 1)).length;
    const only = LAB_PLATFORMS[b.id];
    if (only && only !== spec.os) { thin.push({ b, why: `${only} only` }); continue; }
    if (world < MIN_REPORTS) { thin.push({ b, why: `${world} of ${MIN_REPORTS} reports` }); continue; }
    const e = estimate(samples, me, hw, { proofOnly: spec.proof });
    if (e.basis === 'none') { thin.push({ b, why: 'too few reports' }); continue; }
    const test = backtest(samples, me, hw, { proofOnly: spec.proof });
    const n = labNotice(b.id);
    rows.push({ b, e, test, me, conf: confidence(e, test), notice: n && (n.mode == null || n.mode === mode) ? n.text : null });
  }
  const works = (r) => (r.e.inWorld == null || r.e.inWorld >= 0.5 ? 0 : 1);
  const sort = (a, b) => works(a) - works(b) || b.e.fps - a.e.fps;
  const near = rows.filter((r) => r.e.basis === 'near').sort(sort);
  const rough = rows.filter((r) => r.e.basis !== 'near').sort(sort);
  current = [...near, ...rough];
  const best = near.find((r) => r.conf !== 'low' && works(r) === 0) || near[0] || rough[0] || null;
  const rt = mode === 'on' ? 'ray tracing on' : 'ray tracing off';
  // The build a pill sent you to: its estimate, or why there isn't one yet. A build that isn't open for testing
  // any more (not in the data) just drops the focus.
  if (focus && !data.builds.some((b) => b.id === focus)) { focus = null; saveSpec(spec); }
  const fRow = focus ? current.find((r) => r.b.id === focus) : null;
  const fThin = focus && !fRow ? thin.find((x) => x.b.id === focus) : null;
  const altChip = best && best !== fRow
    ? `<button type="button" class="alt-chip" data-unfocus title="Show the build that runs best on your PC instead">Best on your PC: <b>${esc(best.b.name)}</b> ${fpsText(best.e.fps)} fps <span aria-hidden="true">→</span></button>` : '';
  let hero;
  if (fRow) hero = estimateCard(fRow, 'On your PC', me, rt, altChip);
  else if (fThin) hero = thinCard(fThin, spec, altChip);
  else if (best) hero = estimateCard(best, 'Best on your PC', me, rt, '');
  else {
    out.innerHTML = `<div class="card empty"><b>Not enough reports yet</b><span class="muted">No build has ${MIN_REPORTS} reports ${spec.proof ? 'with proof ' : ''}with ray tracing ${mode} yet.${spec.proof ? ' Try all reports.' : ''}</span></div>${thinHtml(thin)}`;
    return;
  }
  const own = fRow?.test?.enough ? fRow.test : null;
  const acc = own ? { ...own, builds: 1 } : current.length ? pooled((near.length ? near : current).map((r) => r.test)) : null;
  const top = current.length ? Math.max(...current.map((r) => r.e.hi)) : 40;
  const step = stepFor(top);
  const max = Math.min(120, Math.max(40, Math.ceil(top / step) * step));
  out.innerHTML = `
    <div class="summary">
      ${hero}
      <div class="card acc">
        <div class="kicker">How accurate${own ? ` for ${esc(fRow.b.name)}` : ''}</div>
        ${acc ? `<div class="acc-big" title="Half of the hidden testers were within this of the estimate, half further. Individual PCs vary: drivers, settings, where in the world you play."><b>±${pct(acc.miss)}</b><span>typical miss</span></div>
        <div class="meters">
          ${meter('Within 20%', acc.within20, `${pct(acc.within20)} of the estimates were within 20% of what the tester really got.`)}
          ${meter('Inside the likely range', acc.inRange, `The real result was inside the likely range for ${pct(acc.inRange)} of hidden testers. The range aims to hold 8 in 10 (the line).`, { target: 0.8 })}
        </div>
        <div class="basis-note">Measured, not claimed: ${plural(acc.n, 'real tester')} ${own ? (own.scope === 'near' ? 'with PCs like yours' : 'most like you') : acc.near ? 'like you' : 'most like you'}${own ? ` on ${esc(fRow.b.name)}` : `, across ${plural(acc.builds, 'build')}`}, each hidden and estimated from everyone else.</div>`
    : '<div class="basis-note">Too few testers with PCs like yours to measure it yet.</div>'}
      </div>
    </div>
    ${current.length ? `<div class="list-head">
      <h2>Every build on your PC</h2>
      <div class="legend" aria-hidden="true"><span><i class="lg-dot"></i>Expected</span><span><i class="lg-band"></i>Likely range (8 in 10, half in the dark part)</span><span><i class="lg-line"></i>30 fps</span></div>
    </div>
    ${near.length ? `<div class="group">Tested on PCs like yours</div>${axis(max)}<div class="rows">${near.map((r) => row(r, max)).join('')}</div>` : ''}
    ${rough.length ? `<div class="group">Rough estimates <small>few testers with PCs like yours, so scaled from other cards</small></div>${near.length ? '' : axis(max)}<div class="rows">${rough.map((r) => row(r, max)).join('')}</div>` : ''}` : ''}
    ${thinHtml(thin)}`;
  const fill = (d) => {
    const body = d.querySelector('.rbody');
    if (d.open && !body.innerHTML) body.innerHTML = rowBody(current.find((r) => r.b.id === d.dataset.build), max);
  };
  out.querySelectorAll('details.brow').forEach((d) => d.addEventListener('toggle', () => fill(d)));
  // The focused build's row: open, outlined, its reports drawn straight away.
  const fd = fRow && out.querySelector(`details.brow[data-build="${CSS.escape(fRow.b.id)}"]`);
  if (fd) { fd.classList.add('is-focus'); fd.open = true; fill(fd); }
  if (fThin) out.querySelector(`.thin [data-build="${CSS.escape(fThin.b.id)}"]`)?.classList.add('is-focus');
  // Arriving from a pill on a phone, the specs form fills the screen: bring the answer into view once.
  if (focus && !scrolled) { scrolled = true; $('.summary', out)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
}
let scrolled = false;

// The big card at the top: one build's estimate on your PC (the best one, or the one a pill sent you to).
function estimateCard(r, kicker, me, rt, extra) {
  const { b, e } = r;
  return `<div class="card best${kicker === 'On your PC' ? ' is-focus' : ''}">
    <div class="kicker">${kicker} ${confHtml(r.conf, confTitle(r.conf, e, r.test))}</div>
    <div class="best-name"><a href="../lab/#stats/${esc(b.id)}">${esc(b.name)}</a></div>
    <div class="big-fps"><b>${fpsText(e.fps)}</b><span>fps</span><span class="range" title="8 in 10 testers like you got between these, after moving their numbers to your parts.">likely ${fpsText(e.lo)}–${fpsText(e.hi)}</span></div>
    <div class="basis-note">${e.basis === 'near' ? `From ${plural(e.close, 'tester')} with PCs like yours${e.exact ? `, ${e.exact} on your ${esc(me.g.name)}` : ''}` : 'Few testers with PCs like yours yet: scaled from other cards'}, with ${rt}.</div>
    ${e.inWorld != null && e.inWorld < 0.5 ? `<p class="lab-notice">Only ${pct(e.inWorld)} of testers with PCs like yours got into the game world. The frame rate is from those who did.</p>` : ''}
    ${r.notice ? `<p class="lab-notice">${esc(r.notice)}</p>` : ''}
    ${extra}
  </div>`;
}

// A focused build with no estimate yet: why, the other RT mode if that has one, and the way to help.
function thinCard({ b, why }, spec, extra) {
  const other = spec.rt === 'on' ? 'off' : 'on';
  const otherOk = b.modes[other].filter((s) => s.inWorld && (!spec.proof || s.proof >= 1)).length >= MIN_REPORTS && !(LAB_PLATFORMS[b.id] && LAB_PLATFORMS[b.id] !== spec.os);
  const reason = /only$/.test(why) ? `It runs on ${why.replace(/ only$/, '')} only.`
    : `Too few reports to estimate it yet${spec.proof ? ' with proof' : ''}, with ray tracing ${spec.rt} (${why}).`;
  return `<div class="card best is-focus">
    <div class="kicker">On your PC</div>
    <div class="best-name"><a href="../lab/#stats/${esc(b.id)}">${esc(b.name)}</a></div>
    <div class="big-fps none"><b>?</b><span>fps</span></div>
    <div class="basis-note">${esc(reason)}</div>
    <div class="rlinks">
      ${otherOk ? `<button type="button" class="btn" data-rt-switch="${other}">Try ray tracing ${other}</button>` : ''}
      ${spec.proof ? '<button type="button" class="btn" data-proof-off>Use all reports</button>' : ''}
      <a class="btn primary" href="../lab/#report/${esc(b.id)}">${ICON.flask}Report a test</a>
    </div>
    ${extra}
  </div>`;
}

out.addEventListener('click', (e) => {
  if (e.target.closest('[data-unfocus]')) { focus = null; changed(); return; }
  const sw = e.target.closest('[data-rt-switch]');
  if (sw) { form.rt.value = sw.dataset.rtSwitch; changed(); return; }
  if (e.target.closest('[data-proof-off]')) { form.proof.checked = false; changed(); }
});

function thinHtml(thin) {
  if (!thin.length) return '';
  return `<div class="thin"><div class="group">Not enough reports yet <small>test one in the Lab and it shows up here</small></div>
    <div class="chips">${thin.map(({ b, why }) => `<a class="chip" data-build="${esc(b.id)}" href="../lab/#report/${esc(b.id)}" title="${esc(`${b.name}: ${why}. Report a test in the Lab.`)}">${/only$/.test(why) ? labSystemMark(why.split(' ')[0]) : ICON.flask}${esc(b.name)}</a>`).join('')}</div></div>`;
}

let timer = 0;
function changed() { clearTimeout(timer); timer = setTimeout(render, 30); }
form.addEventListener('change', (e) => { if (e.target.name === 'gpu') $('#gpu-detected').hidden = true; changed(); });
form.addEventListener('submit', (e) => e.preventDefault());
// A shared link opened in a tab already on this page (saveSpec's replaceState doesn't fire this).
window.addEventListener('hashchange', () => {
  const h = fromHash();
  if (!h.any) return;
  fillForm(h.spec);
  if (h.spec.gpu) $('#gpu-detected').hidden = true;
  focus = h.build; scrolled = false;
  changed();
});

// ---------- start ----------
(function start() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(STORE) || 'null'); } catch { /* none */ }
  const h = fromHash();
  focus = h.build;
  // The specs saved on this browser first, then whatever the link says on top.
  const spec = { ...(saved || {}), ...h.spec };
  if (!spec.os) spec.os = detectOs();
  fillForm(spec);
  if (!spec.gpu) {
    const g = detectGpu();
    if (g) { fillForm({ gpu: g }); $('#gpu-detected').hidden = false; }
  }
  loadRigs();
  load().then(() => { basisChips(); render(); }).catch(() => {
    out.innerHTML = '<div class="notice danger">Couldn\'t load the Lab\'s reports just now. Try again in a minute.</div>';
  });
})();
