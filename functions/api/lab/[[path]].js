// PortWatch Lab API, a Cloudflare Pages Function: every /api/lab/* request lands here.
// pages.yml's `wrangler pages deploy` compiles ./functions with the site, like functions/api/live.js.
//
// Fluxer has no slash commands, buttons or forms for bots yet (docs.fluxer.com, checked 2026-11-29), so
// testers fill in a proper form on portwatch-vi.xyz/lab/ instead, after "Log in with Fluxer" (OAuth2 with
// PKCE, scope identify). The bot only links here. Everything is stored in Cloudflare D1 (binding LAB_DB),
// not in the site's Supabase, which is already at its free-plan limits.
//
// Settings (Cloudflare dashboard → the Pages project → Settings → Variables and secrets):
//   FLUXER_CLIENT_ID, FLUXER_CLIENT_SECRET   the Fluxer application (redirect URI https://portwatch-vi.xyz/api/lab/callback)
//   FLUXER_BOT_TOKEN                         the same application's bot, in the server with Manage Roles
//   FLUXER_GUILD_ID                          the PortWatch Lab server
//   LAB_ROLES                                JSON from fluxer/setup-server.ps1: {"tester":"…","trusted":"…","veteran":"…","lead":"…"}
//   LAB_EVIDENCE_CHANNEL                     the #evidence channel id
//   LAB_SESSION_SECRET                       any long random string
//   LAB_ADMIN_TOKEN                          another long random string, shared with the bot and the GitHub Action
//   optional: FLUXER_API (default https://fluxer.com/api/v1), FLUXER_AUTHORIZE_URL, LAB_INVITE_URL,
//             LAB_WEBHOOK_NOMINATIONS, LAB_WEBHOOK_TESTING, LAB_WEBHOOK_STAFF (webhook URLs for those channels)
import { checkReport, reportPoints, levelFor, nextLevelGap, LEVELS, POINTS, SETTINGS_RULE } from '../../../assets/js/lab-engine.js';
import { findGpu, findCpu } from '../../../assets/js/lab-hardware.js';

const DAY = 864e5;
const ENDORSEMENTS_NEEDED = 5; // Trusted Testers count 1, Veterans and Lab Leads 2
const LIMITS = { report: [20, DAY], nominate: [3, DAY], endorse: [30, DAY], rig: [10, DAY] };

// ---------- small helpers ----------

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
});
const fail = (status, error, extra = {}) => json({ error, ...extra }, status);
const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64uText = (s) => b64u(enc.encode(s));
const unb64uText = (s) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)));
const randomToken = (n = 32) => b64u(crypto.getRandomValues(new Uint8Array(n)));

async function hmac(secret, text) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
}
function sameText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function seal(env, obj) { const body = b64uText(JSON.stringify(obj)); return `${body}.${await hmac(env.LAB_SESSION_SECRET, body)}`; }
async function unseal(env, token) {
  if (!token || !env.LAB_SESSION_SECRET) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig || !sameText(sig, await hmac(env.LAB_SESSION_SECRET, body))) return null;
  try { const v = JSON.parse(unb64uText(body)); return v.exp > Date.now() ? v : null; } catch { return null; }
}
const cookie = (req, name) => (req.headers.get('Cookie') || '').split(/;\s*/).map((c) => c.split('=')).find(([k]) => k === name)?.slice(1).join('=') || null;
const setCookie = (name, value, maxAge) => `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;

const api = (env) => (env.FLUXER_API || 'https://fluxer.com/api/v1').replace(/\/$/, '');
async function fluxer(env, path, init = {}) {
  const res = await fetch(`${api(env)}${path}`, {
    ...init,
    headers: { Authorization: `Bot ${env.FLUXER_BOT_TOKEN}`, 'Content-Type': 'application/json', 'User-Agent': 'PortWatchLab (portwatch-vi.xyz, 1.0)', ...(init.headers || {}) },
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 204) return { ok: true, status: 204, body: null };
  let body = null;
  try { body = await res.json(); } catch { /* empty */ }
  return { ok: res.ok, status: res.status, body };
}
async function webhook(url, content) {
  if (!url) return;
  try { await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: content.slice(0, 1900), allowed_mentions: { parse: [] } }), signal: AbortSignal.timeout(5000) }); } catch { /* the post is a courtesy */ }
}

async function limited(env, what, who) {
  const [max, windowMs] = LIMITS[what];
  const key = `${what}:${who}`;
  const now = Date.now();
  const row = await env.LAB_DB.prepare('SELECT n, reset_at FROM rate WHERE key = ?').bind(key).first();
  if (!row || row.reset_at < now) { await env.LAB_DB.prepare('INSERT OR REPLACE INTO rate (key, n, reset_at) VALUES (?, 1, ?)').bind(key, now + windowMs).run(); return false; }
  if (row.n >= max) return true;
  await env.LAB_DB.prepare('UPDATE rate SET n = n + 1 WHERE key = ?').bind(key).run();
  return false;
}

// Writes from a page must come from the Lab itself, as JSON: that stops other sites posting with the tester's cookie.
function badOrigin(req, env) {
  const want = env.LAB_ORIGIN || new URL(req.url).origin;
  return req.headers.get('Origin') !== want || !(req.headers.get('Content-Type') || '').includes('application/json');
}
const isAdmin = (req, env) => Boolean(env.LAB_ADMIN_TOKEN) && sameText(req.headers.get('Authorization') || '', `Bearer ${env.LAB_ADMIN_TOKEN}`);

// ---------- users, stats and roles ----------

async function statsFor(env, user) {
  const r = await env.LAB_DB.prepare(`SELECT COUNT(*) AS reports, COUNT(DISTINCT build_id) AS builds, SUM(CASE WHEN evidence >= 1 THEN 1 ELSE 0 END) AS evidence
    FROM reports WHERE user_id = ? AND flagged = 0`).bind(user.id).first();
  const rigs = await env.LAB_DB.prepare('SELECT COUNT(*) AS n FROM rigs WHERE user_id = ?').bind(user.id).first();
  return {
    specs: (rigs?.n || 0) > 0, builds: r?.builds || 0, reports: r?.reports || 0, evidence: r?.evidence || 0,
    days: user.joined_at ? (Date.now() - user.joined_at) / DAY : 0, reliability: user.reliability ?? 1, points: user.points || 0,
  };
}

// Recomputes a tester's level; when it changes, queues the Fluxer role change and tries it straight away.
async function relevel(env, userId, ctx) {
  const user = await env.LAB_DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
  if (!user) return null;
  const stats = await statsFor(env, user);
  const level = user.untrusted ? Math.min(1, levelFor(stats).level) : levelFor(stats).level;
  if (level !== user.level) {
    await env.LAB_DB.batch([
      env.LAB_DB.prepare('UPDATE users SET level = ?, updated_at = ? WHERE id = ?').bind(level, Date.now(), userId),
      env.LAB_DB.prepare('INSERT OR REPLACE INTO role_queue (user_id, level, at) VALUES (?, ?, ?)').bind(userId, level, Date.now()),
    ]);
    if (ctx) ctx.waitUntil(syncRoles(env, 4));
  }
  return { level, stats };
}

// Sends queued role changes to Fluxer: a tester holds every level role up to their own, so channel
// permissions only ever name the lowest level that may use a channel.
async function syncRoles(env, max = 8) {
  let roles;
  try { roles = JSON.parse(env.LAB_ROLES || '{}'); } catch { return { done: 0, error: 'LAB_ROLES is not valid JSON' }; }
  const queue = await env.LAB_DB.prepare('SELECT user_id, level FROM role_queue ORDER BY at LIMIT ?').bind(max).all();
  let done = 0;
  for (const { user_id: uid, level } of queue.results || []) {
    let ok = true;
    for (const L of LEVELS.slice(1)) {
      const roleId = roles[L.key];
      if (!roleId) continue;
      const res = await fluxer(env, `/guilds/${env.FLUXER_GUILD_ID}/members/${uid}/roles/${roleId}`, { method: L.level <= level ? 'PUT' : 'DELETE' });
      if (res.status === 429) return { done, waiting: true };
      if (!res.ok && res.status !== 404) ok = false;
    }
    if (ok) { await env.LAB_DB.prepare('DELETE FROM role_queue WHERE user_id = ? AND level = ?').bind(uid, level).run(); done++; }
  }
  return { done };
}

async function currentUser(req, env) {
  const s = await unseal(env, cookie(req, 'pwlab'));
  if (!s) return null;
  return env.LAB_DB.prepare('SELECT * FROM users WHERE id = ?').bind(s.u).first();
}

// ---------- routes ----------

async function login(req, env) {
  const url = new URL(req.url);
  const state = randomToken(16), verifier = randomToken(48);
  const challenge = b64u(await crypto.subtle.digest('SHA-256', enc.encode(verifier)));
  const next = (url.searchParams.get('next') || '/lab/').startsWith('/lab/') ? url.searchParams.get('next') || '/lab/' : '/lab/';
  const auth = new URL(env.FLUXER_AUTHORIZE_URL || `${api(env)}/oauth2/authorize`);
  Object.entries({ response_type: 'code', client_id: env.FLUXER_CLIENT_ID, redirect_uri: `${url.origin}/api/lab/callback`, scope: 'identify', state, code_challenge: challenge, code_challenge_method: 'S256' })
    .forEach(([k, v]) => auth.searchParams.set(k, v));
  return new Response(null, { status: 302, headers: { Location: auth.toString(), 'Set-Cookie': setCookie('pwlab_oauth', await seal(env, { state, verifier, next, exp: Date.now() + 10 * 60e3 }), 600) } });
}

async function callback(req, env) {
  const url = new URL(req.url);
  const saved = await unseal(env, cookie(req, 'pwlab_oauth'));
  const back = (msg) => new Response(null, { status: 302, headers: { Location: `/lab/#error=${encodeURIComponent(msg)}`, 'Set-Cookie': setCookie('pwlab_oauth', '', 0) } });
  if (!saved || !sameText(url.searchParams.get('state') || '', saved.state)) return back('Your sign-in expired. Try again.');
  const tok = await fetch(`${api(env)}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: url.searchParams.get('code') || '', redirect_uri: `${url.origin}/api/lab/callback`, code_verifier: saved.verifier, client_id: env.FLUXER_CLIENT_ID, client_secret: env.FLUXER_CLIENT_SECRET }),
  }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!tok?.access_token) return back('Fluxer did not accept the sign-in. Try again.');
  const me = await fetch(`${api(env)}/oauth2/userinfo`, { headers: { Authorization: `Bearer ${tok.access_token}` } }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const uid = String(me?.id || me?.sub || '');
  if (!/^\d{5,30}$/.test(uid)) return back('Could not read your Fluxer account.');
  // Only members of the Lab server can test. Their join date sets how much their first reports count.
  const member = await fluxer(env, `/guilds/${env.FLUXER_GUILD_ID}/members/${uid}`);
  if (!member.ok) return back(`Join the PortWatch Lab server on Fluxer first${env.LAB_INVITE_URL ? `: ${env.LAB_INVITE_URL}` : ''}.`);
  const joined = Date.parse(member.body?.joined_at) || Date.now();
  const name = String(me.global_name || me.username || me.preferred_username || 'Tester').slice(0, 40);
  const now = Date.now();
  await env.LAB_DB.prepare(`INSERT INTO users (id, name, joined_at, first_seen, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, joined_at = MIN(COALESCE(users.joined_at, excluded.joined_at), excluded.joined_at), updated_at = excluded.updated_at`).bind(uid, name, joined, now, now).run();
  const session = await seal(env, { u: uid, exp: now + 30 * DAY });
  const headers = new Headers({ Location: saved.next || '/lab/' });
  headers.append('Set-Cookie', setCookie('pwlab', session, 30 * 86400));
  headers.append('Set-Cookie', setCookie('pwlab_oauth', '', 0));
  return new Response(null, { status: 302, headers });
}

async function me(req, env) {
  const user = await currentUser(req, env);
  if (!user) return json({ signedIn: false });
  const rigs = await env.LAB_DB.prepare('SELECT id, label, gpu, gpu_vram, cpu, ram, os FROM rigs WHERE user_id = ? ORDER BY id').bind(user.id).all();
  const reports = await env.LAB_DB.prepare(`SELECT r.id, r.build_id, b.name AS build_name, r.at, r.evidence, r.points, r.bonus, r.flagged FROM reports r JOIN builds b ON b.id = r.build_id
    WHERE r.user_id = ? ORDER BY r.at DESC LIMIT 50`).bind(user.id).all();
  const stats = await statsFor(env, user);
  return json({
    signedIn: true,
    user: { id: user.id, name: user.name, points: user.points, level: LEVELS[user.level], joinedAt: user.joined_at },
    next: nextLevelGap(stats), stats: { ...stats, reliability: undefined },
    rigs: rigs.results || [], reports: reports.results || [], rule: SETTINGS_RULE,
  });
}

async function saveRig(req, env, user, ctx) {
  const b = await req.json().catch(() => ({}));
  if (b.delete) {
    const used = await env.LAB_DB.prepare('SELECT COUNT(*) AS n FROM reports WHERE rig_id = ?').bind(b.delete).first();
    if (used?.n) return fail(400, 'This PC has reports, so it stays. Add a new one instead.');
    await env.LAB_DB.prepare('DELETE FROM rigs WHERE id = ? AND user_id = ?').bind(b.delete, user.id).run();
    return json({ ok: true });
  }
  const gpu = findGpu(b.gpu), cpu = findCpu(b.cpu);
  if (!gpu) return fail(400, 'Pick your graphics card from the list.');
  if (!cpu) return fail(400, 'Pick your processor from the list.');
  const ram = Number(b.ram);
  if (![8, 12, 16, 24, 32, 48, 64, 96, 128].includes(ram)) return fail(400, 'Pick how much RAM your PC has.');
  const label = String(b.label || 'My PC').trim().slice(0, 30) || 'My PC';
  const count = await env.LAB_DB.prepare('SELECT COUNT(*) AS n FROM rigs WHERE user_id = ?').bind(user.id).first();
  const existing = await env.LAB_DB.prepare('SELECT id FROM rigs WHERE user_id = ? AND label = ?').bind(user.id, label).first();
  if (!existing && (count?.n || 0) >= 3) return fail(400, 'You can add up to 3 PCs.');
  if (await limited(env, 'rig', user.id)) return fail(429, 'Too many changes today. Try again tomorrow.');
  // A PC that already has reports keeps its specs: changing them would rewrite old reports. Add a new one instead.
  if (existing) {
    const used = await env.LAB_DB.prepare('SELECT COUNT(*) AS n FROM reports WHERE rig_id = ?').bind(existing.id).first();
    if (used?.n) return fail(400, 'This PC already has reports, so its specs are locked. Add it again under a new name if you upgraded.');
  }
  await env.LAB_DB.prepare(`INSERT INTO rigs (user_id, label, gpu, gpu_vram, cpu, ram, os, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, label) DO UPDATE SET gpu = excluded.gpu, gpu_vram = excluded.gpu_vram, cpu = excluded.cpu, ram = excluded.ram, os = excluded.os`)
    .bind(user.id, label, gpu.name, gpu.vram, cpu.name, ram, ['Windows 11', 'Windows 10', 'Linux'].includes(b.os) ? b.os : 'Other', Date.now()).run();
  // With ctx, a level change (saving a first PC makes a Tester) sends the Fluxer role straight away
  // instead of waiting for the bot's or the scoring run's pass over the queue.
  return json({ ok: true, level: (await relevel(env, user.id, ctx))?.level });
}

async function builds(req, env) {
  const rows = await env.LAB_DB.prepare(`SELECT b.id, b.name, b.repo, b.effort_id, b.status, b.created_at, b.testing_at,
      (SELECT COUNT(*) FROM endorsements e WHERE e.build_id = b.id) AS endorsements,
      (SELECT COUNT(DISTINCT r.user_id) FROM reports r WHERE r.build_id = b.id) AS testers
    FROM builds b WHERE b.status IN ('nominated', 'testing', 'held') ORDER BY b.status = 'testing' DESC, b.created_at DESC LIMIT 200`).all();
  return json({ builds: rows.results || [], endorsementsNeeded: ENDORSEMENTS_NEEDED }, 200, { 'Cache-Control': 'public, max-age=60' });
}

// Checks a screenshot posted in #evidence: the tester's own message, with an image at 2560×1440, posted
// while the build was being tested, and not used for another report.
async function checkScreenshot(env, link, user, build, key) {
  const ids = String(link || '').match(/(\d{5,30})\/(\d{5,30})\/?(?:[?#].*)?$/);
  if (!ids) return { ok: false, why: 'That doesn\'t look like a link to a Fluxer message. In #evidence, use "Copy message link".' };
  const [, channelId, messageId] = ids;
  if (channelId !== env.LAB_EVIDENCE_CHANNEL) return { ok: false, why: 'The screenshot must be posted in #evidence.' };
  const used = await env.LAB_DB.prepare('SELECT report_key FROM evidence_used WHERE message_id = ?').bind(messageId).first();
  if (used && used.report_key !== key) return { ok: false, why: 'That screenshot already backs another report.' };
  const msg = await fluxer(env, `/channels/${channelId}/messages/${messageId}`);
  if (!msg.ok) return { ok: false, why: 'Could not find that message. Is it still in #evidence?' };
  if (String(msg.body?.author?.id) !== user.id) return { ok: false, why: 'That screenshot was posted by someone else.' };
  const img = (msg.body?.attachments || []).find((a) => /^image\//.test(a.content_type || '') || /\.(png|jpe?g|webp)$/i.test(a.filename || ''));
  if (!img) return { ok: false, why: 'That message has no screenshot attached.' };
  if (img.width && img.height && !(img.width === 2560 && img.height === 1440)) return { ok: false, why: `The screenshot is ${img.width}×${img.height}. Take it in the game at 2560×1440.` };
  const at = Date.parse(msg.body?.timestamp || '') || 0;
  if (build.testing_at && at && at < build.testing_at - DAY) return { ok: false, why: 'That screenshot is older than this build\'s testing round.' };
  return { ok: true, messageId };
}

async function submitReport(req, env, user, ctx) {
  const b = await req.json().catch(() => null);
  if (!b) return fail(400, 'Could not read the report.');
  const build = await env.LAB_DB.prepare("SELECT * FROM builds WHERE id = ? AND status = 'testing'").bind(String(b.build || '')).first();
  if (!build) return fail(400, 'That build is not open for testing.');
  const rig = await env.LAB_DB.prepare('SELECT * FROM rigs WHERE id = ? AND user_id = ?').bind(Number(b.rig), user.id).first();
  if (!rig) return fail(400, 'Pick one of your PCs, or add your specs first.');
  if (await limited(env, 'report', user.id)) return fail(429, 'That\'s 20 reports today. Come back tomorrow.');
  const n = (v) => (v === '' || v == null ? null : Number(v));
  const report = {
    user: user.id, build: build.id, at: Date.now(), buildCreatedAt: build.created_at, exeName: build.exe_name,
    rig: { gpu: rig.gpu, gpuVram: rig.gpu_vram, cpu: rig.cpu, ram: rig.ram },
    native1440: b.native1440 === true, upscaler: b.upscaler || 'none', frameGen: b.frameGen || 'none', rt: b.rt === 'on' || b.rt === 'off' ? b.rt : null,
    reached: String(b.reached || ''), minutes: n(b.minutes), crashes: n(b.crashes),
    fps: { avg: n(b.fps?.avg), low: n(b.fps?.low), max: n(b.fps?.max) },
    vramUsed: n(b.vramUsed), vramOut: b.vramOut === true, ramUsed: n(b.ramUsed), ramOut: b.ramOut === true,
    picture: n(b.picture), features: Object.fromEntries(Object.entries(b.features || {}).filter(([, v]) => [0, 0.5, 1].includes(v)).slice(0, 20)),
    version: String(b.version || '').slice(0, 60), note: String(b.note || '').slice(0, 500),
    log: b.log && typeof b.log === 'object' ? { avg: n(b.log.avg), low1: n(b.log.low1), frames: n(b.log.frames), seconds: n(b.log.seconds), cov: n(b.log.cov), generated: n(b.log.generated), app: String(b.log.app || '').slice(0, 80) } : null,
  };
  const check = checkReport(report);
  if (!check.ok) return fail(400, 'This report can\'t be accepted.', { issues: check.issues });
  // Evidence: a frame-time log (read in the browser) and/or a screenshot in #evidence the API checks itself.
  let evidence = 0, shot = null, warnings = check.issues.filter((i) => !i.hard).map((i) => i.t);
  if (report.log && report.log.frames >= 300 && report.log.seconds >= 60) evidence = 2;
  if (b.screenshot) {
    shot = await checkScreenshot(env, b.screenshot, user, build, `${user.id}|${build.id}|${report.rt}`);
    if (shot.ok) evidence = Math.max(evidence, 1); else warnings.push(`Screenshot not counted: ${shot.why}`);
  }
  const before = await env.LAB_DB.prepare('SELECT COUNT(*) AS n FROM reports WHERE build_id = ?').bind(build.id).first();
  const pioneer = (before?.n || 0) < 10;
  const points = reportPoints({ evidence, pioneer });
  const old = await env.LAB_DB.prepare('SELECT id, points, bonus, at FROM reports WHERE user_id = ? AND build_id = ? AND rig_id = ? AND rt = ?').bind(user.id, build.id, rig.id, report.rt).first();
  const stmts = [
    env.LAB_DB.prepare(`INSERT INTO reports (user_id, build_id, rig_id, rt, version, at, data, evidence, points) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, build_id, rig_id, rt) DO UPDATE SET version = excluded.version, at = excluded.at, data = excluded.data, evidence = excluded.evidence, points = excluded.points, bonus = 0, flagged = 0`)
      .bind(user.id, build.id, rig.id, report.rt, report.version, report.at, JSON.stringify(report), evidence, points),
    // A replaced report gives back its old points first, so resubmitting doesn't farm points.
    env.LAB_DB.prepare('UPDATE users SET points = points - ? + ?, updated_at = ? WHERE id = ?').bind(old ? old.points + old.bonus : 0, points, Date.now(), user.id),
  ];
  if (shot?.ok) stmts.push(env.LAB_DB.prepare('INSERT OR REPLACE INTO evidence_used (message_id, report_key) VALUES (?, ?)').bind(shot.messageId, `${user.id}|${build.id}|${report.rt}`));
  await env.LAB_DB.batch(stmts);
  const lv = await relevel(env, user.id, ctx);
  return json({ ok: true, points, evidence, warnings, level: LEVELS[lv?.level ?? 0], replaced: Boolean(old) });
}

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

async function nominate(req, env, user, ctx) {
  if (user.level < 2) return fail(403, 'Nominating needs the Trusted Tester level: test 3 builds first.');
  const b = await req.json().catch(() => ({}));
  const repo = String(b.repo || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$|\/$/g, '');
  if (!/^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/.test(repo)) return fail(400, 'Give the build\'s public GitHub repository, like owner/name. No download links.');
  const name = String(b.name || repo.split('/')[1]).trim().slice(0, 40);
  const reason = String(b.reason || '').trim().slice(0, 500);
  if (reason.length < 20) return fail(400, 'Say in a sentence or two why it deserves testing.');
  if (await limited(env, 'nominate', user.id)) return fail(429, 'That\'s 3 nominations today.');
  const dupe = await env.LAB_DB.prepare('SELECT id, status FROM builds WHERE lower(repo) = lower(?)').bind(repo).first();
  if (dupe) return fail(400, `Already ${dupe.status === 'rejected' ? 'turned down' : 'on the list'} as "${dupe.id}".`);
  // PortWatch's own lists: tracked efforts go straight to testing; copies, spam and download lures are refused.
  let tracker = null;
  try { tracker = await env.ASSETS.fetch(new Request(new URL('/data/tracker.json', req.url))).then((r) => r.json()); } catch { /* checked again by the owner */ }
  const lower = repo.toLowerCase();
  const effort = tracker?.efforts?.find((e) => typeof e.repo === 'string' && e.repo.toLowerCase() === lower && !e.nuked);
  const banned = tracker && ((tracker.ignored || []).some((i) => String(i.repo).toLowerCase() === lower)
    || (tracker.flagged || []).some((g) => (g.members || []).some((m) => String(m).toLowerCase() === lower)));
  if (banned) return fail(400, 'PortWatch has already ruled this repository out (a copy, spam or a download lure).');
  const gh = await fetch(`https://api.github.com/repos/${repo}`, { headers: { 'User-Agent': 'PortWatchLab', Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(6000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!gh || gh.private || gh.archived || gh.size < 50) return fail(400, 'That repository isn\'t public, is archived, or has almost no code.');
  const id = effort?.id || slug(name) || slug(repo);
  const now = Date.now();
  await env.LAB_DB.prepare(`INSERT INTO builds (id, name, repo, effort_id, exe_name, status, nominated_by, reason, created_at, testing_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, effort?.name || name, gh.full_name, effort?.id || null, String(b.exeName || '').slice(0, 60) || null, effort ? 'testing' : 'nominated', user.id, reason, now, effort ? now : null).run();
  ctx.waitUntil(webhook(effort ? env.LAB_WEBHOOK_TESTING : env.LAB_WEBHOOK_NOMINATIONS, effort
    ? `🧪 **${effort.name}** is open for testing (already on PortWatch). Report at <https://portwatch-vi.xyz/lab/#report/${id}>`
    : `📥 New nomination: **${name}** (github.com/${gh.full_name}) by ${user.name}. ${reason}\nTrusted Testers can endorse it at <https://portwatch-vi.xyz/lab/#builds>. It opens for testing at ${ENDORSEMENTS_NEEDED} endorsement points.`));
  return json({ ok: true, id, status: effort ? 'testing' : 'nominated' });
}

async function endorse(req, env, user, ctx) {
  if (user.level < 2) return fail(403, 'Endorsing needs the Trusted Tester level.');
  const b = await req.json().catch(() => ({}));
  const build = await env.LAB_DB.prepare("SELECT * FROM builds WHERE id = ? AND status = 'nominated'").bind(String(b.build || '')).first();
  if (!build) return fail(400, 'That build isn\'t waiting for endorsements.');
  if (build.nominated_by === user.id) return fail(400, 'You can\'t endorse your own nomination.');
  if (await limited(env, 'endorse', user.id)) return fail(429, 'Too many endorsements today.');
  await env.LAB_DB.prepare('INSERT OR IGNORE INTO endorsements (build_id, user_id, at) VALUES (?, ?, ?)').bind(build.id, user.id, Date.now()).run();
  const sum = await env.LAB_DB.prepare('SELECT COALESCE(SUM(CASE WHEN u.level >= 3 THEN 2 ELSE 1 END), 0) AS pts FROM endorsements e JOIN users u ON u.id = e.user_id WHERE e.build_id = ? AND u.untrusted = 0').bind(build.id).first();
  let status = 'nominated';
  if ((sum?.pts || 0) >= ENDORSEMENTS_NEEDED) {
    status = 'testing';
    await env.LAB_DB.prepare("UPDATE builds SET status = 'testing', testing_at = ? WHERE id = ?").bind(Date.now(), build.id).run();
    ctx.waitUntil(webhook(env.LAB_WEBHOOK_TESTING, `🧪 **${build.name}** is open for testing. Remember: 1440p native, no upscaling, no frame generation. Report at <https://portwatch-vi.xyz/lab/#report/${build.id}>`));
  }
  return json({ ok: true, points: sum?.pts || 0, needed: ENDORSEMENTS_NEEDED, status });
}

async function publicUser(env, id) {
  const u = await env.LAB_DB.prepare('SELECT id, name, points, level FROM users WHERE id = ?').bind(id).first();
  if (!u) return fail(404, 'No Lab profile yet.');
  const r = await env.LAB_DB.prepare('SELECT COUNT(*) AS reports, COUNT(DISTINCT build_id) AS builds FROM reports WHERE user_id = ? AND flagged = 0').bind(id).first();
  return json({ name: u.name, points: u.points, level: LEVELS[u.level], reports: r?.reports || 0, builds: r?.builds || 0 }, 200, { 'Cache-Control': 'public, max-age=60' });
}

// ---------- admin (the GitHub Action, the bot and the owner) ----------

async function adminExport(req, env) {
  const url = new URL(req.url);
  const since = Date.now() - 30 * DAY;
  const after = Number(url.searchParams.get('after') || 0);
  const page = await env.LAB_DB.prepare('SELECT id, user_id, build_id, at, data, evidence FROM reports WHERE at >= ? AND id > ? ORDER BY id LIMIT 2000').bind(since, after).all();
  const reports = (page.results || []).map((r) => ({ ...JSON.parse(r.data), id: r.id, user: r.user_id, build: r.build_id, at: r.at, evidence: r.evidence }));
  const out = { reports, next: reports.length === 2000 ? reports[reports.length - 1].id : null };
  if (!after) {
    const users = await env.LAB_DB.prepare('SELECT id, joined_at, reliability, untrusted, staff FROM users WHERE id IN (SELECT DISTINCT user_id FROM reports WHERE at >= ?)').bind(since).all();
    out.users = Object.fromEntries((users.results || []).map((u) => [u.id, { joinedAt: u.joined_at, reliability: u.reliability, untrusted: Boolean(u.untrusted), staff: Boolean(u.staff) }]));
    const b = await env.LAB_DB.prepare('SELECT id, name, repo, effort_id, status, testing_at FROM builds').all();
    out.builds = b.results || [];
  }
  return json(out);
}

// Takes one chunk of the aggregation run's results (at most 40 testers, to stay inside D1's per-request query limit).
async function adminApply(req, env) {
  const b = await req.json().catch(() => ({}));
  const entries = Object.entries(b.users || {}).slice(0, 40);
  const stmts = [];
  for (const [id, u] of entries) {
    stmts.push(env.LAB_DB.prepare('UPDATE users SET reliability = ?, updated_at = ? WHERE id = ?').bind(Math.max(0.05, Math.min(1.5, Number(u.reliability) || 1)), Date.now(), id));
    for (const rid of (u.accurate || []).slice(0, 50)) stmts.push(env.LAB_DB.prepare('UPDATE users SET points = points + ? WHERE id = ? AND EXISTS (SELECT 1 FROM reports WHERE id = ? AND user_id = ? AND bonus = 0 AND flagged = 0)').bind(POINTS.accurate, id, rid, id), env.LAB_DB.prepare('UPDATE reports SET bonus = ? WHERE id = ? AND user_id = ? AND bonus = 0 AND flagged = 0').bind(POINTS.accurate, rid, id));
    for (const rid of (u.flagged || []).slice(0, 50)) stmts.push(env.LAB_DB.prepare('UPDATE users SET points = points - (SELECT points + bonus FROM reports WHERE id = ? AND user_id = ? AND flagged = 0) WHERE id = ? AND EXISTS (SELECT 1 FROM reports WHERE id = ? AND user_id = ? AND flagged = 0)').bind(rid, id, id, rid, id), env.LAB_DB.prepare('UPDATE reports SET flagged = 1, points = 0, bonus = 0 WHERE id = ? AND user_id = ?').bind(rid, id));
  }
  for (let i = 0; i < stmts.length; i += 90) await env.LAB_DB.batch(stmts.slice(i, i + 90));
  for (const [id] of entries) await relevel(env, id);
  return json({ ok: true, users: entries.length });
}

// The owner's switches: open, hold, reject or retire a build, add one by hand, mark a tester untrusted,
// or mark a report as checked by staff (evidence 3).
async function adminAction(req, env) {
  const b = await req.json().catch(() => ({}));
  const now = Date.now();
  if (b.action === 'build') {
    if (!/^[a-z0-9-]{1,40}$/.test(b.id || '')) return fail(400, 'id must be a slug');
    await env.LAB_DB.prepare(`INSERT INTO builds (id, name, repo, effort_id, exe_name, status, created_at, testing_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = COALESCE(excluded.name, builds.name), repo = COALESCE(excluded.repo, builds.repo), effort_id = COALESCE(excluded.effort_id, builds.effort_id),
        exe_name = COALESCE(excluded.exe_name, builds.exe_name), status = excluded.status, testing_at = CASE WHEN excluded.status = 'testing' THEN COALESCE(builds.testing_at, excluded.testing_at) ELSE builds.testing_at END`)
      .bind(b.id, b.name || b.id, b.repo || null, b.effortId || null, b.exeName || null, b.status || 'testing', now, now).run();
    return json({ ok: true });
  }
  if (b.action === 'untrust' || b.action === 'trust') {
    await env.LAB_DB.prepare('UPDATE users SET untrusted = ?, updated_at = ? WHERE id = ?').bind(b.action === 'untrust' ? 1 : 0, now, String(b.user)).run();
    return json({ ok: true, level: (await relevel(env, String(b.user)))?.level });
  }
  if (b.action === 'verify') {
    await env.LAB_DB.prepare('UPDATE reports SET evidence = 3 WHERE id = ?').bind(Number(b.report)).run();
    return json({ ok: true });
  }
  return fail(400, 'Unknown action');
}

export async function onRequest(context) {
  const { request: req, env, params } = context;
  const path = (params.path || []).join('/');
  const method = req.method;
  if (!env.LAB_DB) return fail(503, 'The Lab is not set up yet.');
  try {
    if (path === 'login' && method === 'GET') return login(req, env);
    if (path === 'callback' && method === 'GET') return callback(req, env);
    if (path === 'logout' && method === 'POST') return json({ ok: true }, 200, { 'Set-Cookie': setCookie('pwlab', '', 0) });
    if (path === 'me' && method === 'GET') return me(req, env);
    if (path === 'builds' && method === 'GET') return builds(req, env);
    if (path.startsWith('user/') && method === 'GET') return publicUser(env, path.slice(5).replace(/\D/g, ''));
    if (path.startsWith('admin/')) {
      if (!isAdmin(req, env)) return fail(401, 'Not allowed');
      if (path === 'admin/export' && method === 'GET') return adminExport(req, env);
      if (path === 'admin/apply' && method === 'POST') return adminApply(req, env);
      if (path === 'admin/roles' && method === 'POST') return json(await syncRoles(env, 8));
      if (path === 'admin/action' && method === 'POST') return adminAction(req, env);
      return fail(404, 'Not found');
    }
    if (method === 'POST') {
      if (badOrigin(req, env)) return fail(403, 'Forms must be sent from the Lab page.');
      const user = await currentUser(req, env);
      if (!user) return fail(401, 'Sign in with Fluxer first.');
      if (path === 'rig') return saveRig(req, env, user, context);
      if (path === 'report') return submitReport(req, env, user, context);
      if (path === 'nominate') return nominate(req, env, user, context);
      if (path === 'endorse') return endorse(req, env, user, context);
    }
    return fail(404, 'Not found');
  } catch (err) {
    return fail(500, 'Something went wrong on our side.', { detail: String(err?.message || err).slice(0, 200) });
  }
}
