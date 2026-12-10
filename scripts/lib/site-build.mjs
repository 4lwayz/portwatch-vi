// Builds the crawlable parts of the site at deploy time from data/tracker.json and data/mods.json: one page
// per news article, a news archive, an RSS feed, one page per listed mod (mods/<id>), the sitemap, robots.txt
// and the IndexNow key file.
// Pure functions with no Node or DOM APIs, so the same code can be checked in a browser;
// scripts/build-site.mjs does the file I/O in GitHub Actions and on the VPS.

import { esc, NEWS_ID_RE, articlePath, coverHtml, newsTime, byNewest, noticesHtml } from '../../assets/js/news-shared.js';
import { mdBlock } from '../../assets/js/mods-md.js';
import { modCategory, modCats, modVerdict } from '../../assets/js/mods-shared.js';

export const SITE_URL = 'https://portwatch-vi.xyz/';
const SITE_NAME = 'PortWatch VI';
const SOCIAL_IMAGE = `${SITE_URL}assets/img/social-miami.jpg`;
// IndexNow lets Bing, Yandex and others know a URL changed, without an account. The key is public by
// design: it's served as <key>.txt so the search engines can check the ping came from this site.
export const INDEXNOW_KEY = '0ab068a65fdde3463a6633b508a2fae0';

// Cloudflare Pages answers /x.html with a 308 to /x, so links that leave the site (canonical, sitemap,
// RSS, IndexNow) use the address without .html. The files themselves are still written as .html.
const articleUrl = (n) => `${SITE_URL}${articlePath(n).replace(/\.html$/, '')}`;
const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
const httpsOnly = (u) => (/^https:\/\/[^\s"'<>]+$/.test(u || '') ? u : null);
const fmtDay = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
// Static pages can't know the reader's time zone, so a post's time is shown in UTC ("25 November 2026, 11:02 UTC").
const fmtWhen = (n) => {
  const at = newsTime(n);
  if (!at) return fmtDay(n.date);
  const d = new Date(at);
  const hm = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  return `${fmtDay(at.slice(0, 10))}, ${hm} UTC`;
};
const whenTag = (n) => `<time datetime="${esc(newsTime(n) || n.date)}">${esc(fmtWhen(n))}</time>`;
const jsonLd = (o) => JSON.stringify(o, null, 1).replace(/</g, '\\u003c');
const isoTime = (s) => { const t = Date.parse(s || ''); return Number.isFinite(t) ? new Date(t).toISOString() : null; };

/** News entries that get a page: valid slug id, date and title; newest first; duplicate ids dropped. */
export function publishableNews(data) {
  const seen = new Set();
  return (data.news || [])
    .filter((n) => n && NEWS_ID_RE.test(n.id || '') && isDay(n.date) && n.title && !seen.has(n.id) && seen.add(n.id))
    .sort(byNewest);
}

const BRAND = `<svg class="brand-mark" viewBox="0 0 32 32" aria-hidden="true">
          <defs><linearGradient id="bm" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7a5cff"/><stop offset=".55" stop-color="#ff2e7e"/><stop offset="1" stop-color="#ff8a3d"/></linearGradient></defs>
          <circle cx="16" cy="16" r="12" fill="none" stroke="#eceef3" stroke-width="5"/>
          <circle cx="16" cy="16" r="12" fill="none" stroke="url(#bm)" stroke-width="5" stroke-linecap="round" stroke-dasharray="52 76" transform="rotate(-90 16 16)"/>
        </svg>`;

// Article pages live in news/ and mod pages in mods/, so every site link is relative to the parent folder.
function shell({ title, description, canonical, ogType = 'website', image, imageIsSocial, head = '', main, track, section = 'news' }) {
  const cur = (s) => (s === section ? ' class="is-current"' : '');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)}</title>
  <meta name="description" content="${esc(description)}">
  <link rel="canonical" href="${esc(canonical)}">
  <meta name="robots" content="max-image-preview:large">
  <meta property="og:site_name" content="${SITE_NAME}">
  <meta property="og:type" content="${ogType}">
  <meta property="og:url" content="${esc(canonical)}">
  <meta property="og:title" content="${esc(title)}">
  <meta property="og:description" content="${esc(description)}">
  <meta property="og:image" content="${esc(image)}">${imageIsSocial ? `
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">` : ''}
  <meta name="twitter:card" content="summary_large_image">
  <meta name="theme-color" content="#ffffff">
  <link rel="icon" href="../assets/img/favicon.svg" type="image/svg+xml">
  <link rel="alternate" type="application/rss+xml" title="PortWatch VI news" href="${SITE_URL}news/feed.xml">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Inter+Tight:wght@600;700;800;900&display=swap" rel="stylesheet" media="print" onload="this.media='all'">
  <noscript><link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Inter+Tight:wght@600;700;800;900&display=swap" rel="stylesheet"></noscript>
  <link rel="stylesheet" href="../assets/css/style.css">
  <script src="../assets/js/theme.js"></script>${head}
</head>
<body class="page-news${section === 'mods' ? ' page-mod' : ''}">
  <header class="nav is-scrolled">
    <div class="wrap nav-inner">
      <a class="brand" href="../" aria-label="PortWatch VI home">
        ${BRAND}
        <span>PortWatch<b>VI</b></span>
      </a>
      <nav class="nav-links" aria-label="Sections">
        <a href="../#race">Race</a>
        <a href="../mods/"${cur('mods')}>Mods</a>
        <a href="../news/"${cur('news')}>News</a>
        <a href="../#method">Scoring</a>
      </nav>
    </div>
  </header>

  <main class="wrap page">
${main}
  </main>

  <footer class="footer">
    <div class="wrap footer-inner">
      <div>
        <a class="brand brand-sm" href="../"><span>PortWatch<b>VI</b></span></a>
        <p>Fan-made tracker. Not affiliated with or endorsed by Rockstar Games, Take-Two or Microsoft. Grand Theft Auto and related marks belong to their owners. No game files, keys or executables are hosted or linked here.</p>
      </div>
      <div class="footer-meta">
        <p><a href="../">Does GTA VI run on PC yet? See the live tracker.</a></p>
        <p><a href="../news/feed.xml">News RSS feed</a></p>
      </div>
    </div>
  </footer>
  <script type="module">
    import { trackView } from '../assets/js/backend.js';
    trackView(${JSON.stringify(track)});
  </script>
</body>
</html>
`;
}

// Cover art sits under the photo, so a photo that fails to load (hotlink blocked, gone) shows the cover instead.
function media(n, cls = '') {
  const img = httpsOnly(n.image?.url);
  return `<div class="story-media page-media ${cls}">${coverHtml(n.category)}${img ? `<img src="${esc(img)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}<span class="story-cat">${esc(n.category)}</span></div>`;
}

const card = (n, small) => `
      <a class="story ${small ? 'is-small' : ''}" href="${esc(n.id)}.html">
        ${media(n)}
        <div class="story-body">
          ${whenTag(n)}
          <h3>${esc(n.title)}</h3>
          <p>${esc(n.dek)}</p>
        </div>
      </a>`;

function sourceItem(s) {
  const label = `${esc(s.outlet)}${s.title ? `: ${esc(s.title)}` : ''}`;
  if (/^#[\w-]+$/.test(s.url || '')) return `<li><a href="../${esc(s.url)}">${label}</a></li>`;
  const url = httpsOnly(s.url);
  return url ? `<li><a href="${esc(url)}" target="_blank" rel="noopener">${label}</a></li>` : `<li>${label}</li>`;
}

function articlePage(n, others) {
  const url = articleUrl(n);
  const img = httpsOnly(n.image?.url);
  const modified = isDay(n.updatedAt) ? n.updatedAt : newsTime(n) || n.date;
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'NewsArticle',
    headline: String(n.title).slice(0, 110),
    description: n.dek || undefined,
    datePublished: newsTime(n) || n.date,
    dateModified: modified,
    image: [img || SOCIAL_IMAGE],
    articleSection: n.category || undefined,
    mainEntityOfPage: url,
    author: { '@type': 'Organization', name: SITE_NAME, url: SITE_URL },
    publisher: { '@type': 'Organization', name: SITE_NAME, url: SITE_URL },
    citation: (n.sources || []).map((s) => httpsOnly(s.url)).filter(Boolean),
    isPartOf: { '@type': 'WebSite', name: SITE_NAME, url: SITE_URL },
  };
  const credit = n.image?.credit && img
    ? `Image: ${httpsOnly(n.image.link) ? `<a href="${esc(httpsOnly(n.image.link))}" target="_blank" rel="noopener">${esc(n.image.credit)}</a>` : esc(n.image.credit)}. `
    : '';
  const byline = n.by === 'claude' ? 'Written automatically by Claude from the linked sources.'
    : n.by === 'report' ? 'Reported by PortWatch; not yet confirmed by a public source.'
    : n.by === 'announcement' ? 'An announcement from PortWatch about the site itself.'
    : 'Written by PortWatch from the linked sources.';
  const more = others.slice(0, 6);
  const main = `    <nav class="crumbs" aria-label="Breadcrumb"><a href="../">PortWatch VI</a><span aria-hidden="true">/</span><a href="./">News</a></nav>
    <article class="reader reader-page">
      ${media(n)}
      <div class="reader-inner">
        <p class="meta">${esc(n.category)} · ${whenTag(n)}</p>
        <h1>${esc(n.title)}</h1>
        ${n.dek ? `<p class="dek">${esc(n.dek)}</p>` : ''}
        <div class="article">
          ${(n.body || []).map((p, i) => `<p>${esc(p)}</p>${i === 0 ? noticesHtml(n) : ''}`).join('\n          ')}
        </div>
        <div class="sources">
          <h2>${n.by === 'announcement' ? 'Links' : 'Sources'}</h2>
          <ul>${(n.sources || []).map(sourceItem).join('')}</ul>
          <p class="fine">${credit}${byline}</p>
        </div>
      </div>
    </article>
${more.length ? `    <section class="more-news" aria-labelledby="more-title">
      <h2 class="mini-title" id="more-title">More news</h2>
      <div class="news-list">${more.map((o) => card(o, true)).join('')}
      </div>
      <p><a class="more-link" href="./">All news</a> <a class="more-link" href="../">Live tracker</a></p>
    </section>` : ''}`;
  return shell({
    title: `${n.title} · ${SITE_NAME}`,
    description: n.dek || n.title,
    canonical: url,
    ogType: 'article',
    image: img || SOCIAL_IMAGE,
    imageIsSocial: !img,
    head: `
  <meta property="article:published_time" content="${esc(newsTime(n) || n.date)}">
  <meta property="article:modified_time" content="${modified}">
  <meta property="article:section" content="${esc(n.category)}">
  <script type="application/ld+json">${jsonLd(ld)}</script>`,
    main,
    track: `/news/${n.id}`,
  });
}

function archivePage(news) {
  const url = `${SITE_URL}news/`;
  const description = 'Every PortWatch VI story about the leaked GTA VI build and PC ports: takedowns, legal news, scams and real port milestones, with links to the original reporting.';
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: 'PortWatch VI news',
    description,
    url,
    isPartOf: { '@type': 'WebSite', name: SITE_NAME, url: SITE_URL },
    mainEntity: { '@type': 'ItemList', itemListElement: news.map((n, i) => ({ '@type': 'ListItem', position: i + 1, url: articleUrl(n) })) },
  };
  const main = `    <nav class="crumbs" aria-label="Breadcrumb"><a href="../">PortWatch VI</a><span aria-hidden="true">/</span><span>News</span></nav>
    <div class="section-head">
      <div>
        <p class="kicker">What's happening</p>
        <h1 class="page-title">GTA VI on PC: the news</h1>
        <p class="sub">The moves that matter around the leak: takedowns, confirmed leaks, legal news and scams. Short summaries in our own words, with links to the original reporting.</p>
      </div>
      <a class="more-link" href="feed.xml">RSS feed</a>
    </div>
    <div class="archive">${news.map((n) => card(n, false)).join('') || '\n      <p class="empty">No stories yet.</p>'}
    </div>`;
  return shell({
    title: `GTA VI on PC news: leaks, takedowns and port progress · ${SITE_NAME}`,
    description,
    canonical: url,
    image: SOCIAL_IMAGE,
    imageIsSocial: true,
    head: `
  <script type="application/ld+json">${jsonLd(ld)}</script>`,
    main,
    track: '/news',
  });
}

function rssFeed(news, updated) {
  const items = news.slice(0, 30).map((n) => {
    const link = articleUrl(n);
    return `  <item>
    <title>${esc(n.title)}</title>
    <link>${link}</link>
    <guid isPermaLink="true">${link}</guid>
    <pubDate>${new Date(newsTime(n) || `${n.date}T12:00:00Z`).toUTCString()}</pubDate>
    <category>${esc(n.category)}</category>
    <description>${esc(n.dek || '')}</description>
  </item>`;
  }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
  <title>PortWatch VI news</title>
  <link>${SITE_URL}news/</link>
  <description>Takedowns, leaks, legal news, scams and real progress on running GTA VI on PC.</description>
  <language>en</language>
  <lastBuildDate>${new Date(updated || Date.now()).toUTCString()}</lastBuildDate>
  <atom:link href="${SITE_URL}news/feed.xml" rel="self" type="application/rss+xml"/>
${items}
</channel>
</rss>
`;
}

// ---------- Mod pages (mods/<id>) ----------
// One crawlable page per listed mod, from data/mods.json, so a search for a mod's name can find it here.
// The catalogue (mods/index.html) stays the place to like a mod or say whether it worked; each page links there.
// Repo text is untrusted: everything is escaped, and descriptions go through mdBlock (escapes first).
const MOD_ID_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;
const modUrl = (m) => `${SITE_URL}mods/${m.id}`;
const modDay = (m) => [m.gh?.pushedAt, m.listedAt, m.createdAt].map((s) => isoTime(s)).find(Boolean)?.slice(0, 10);
const cutAt = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length <= n ? t : `${t.slice(0, n - 1).replace(/\s+\S*$/, '')}…`; };
const modLead = (m) => m.summary || m.gh?.lead || m.gh?.description || '';
const VERDICT_WORDS = { works: 'Works', mixed: 'Mixed results', broken: "Doesn't work" };

/** Listed mods that get a page: a valid id and a repo, not gone from GitHub; duplicate ids dropped. */
export function publishableMods(modsData) {
  const seen = new Set();
  return (modsData?.mods || []).filter((m) => m && MOD_ID_RE.test(m.id || '') && m.repo && !m.hidden && !seen.has(m.id) && seen.add(m.id));
}

function modWorks(m) {
  const rows = (m.works || []).filter((w) => w && w.n > 0).sort((a, b) => b.n - a.n);
  if (!rows.length) return '<p class="muted">No tester has said yet whether it works on a port. Tried it? Say so in the catalogue.</p>';
  return `<ul class="mp-works">${rows.map((w) => {
    const v = modVerdict(w.yes, w.n);
    const word = v.early ? 'Early reports' : VERDICT_WORDS[v.kind];
    return `<li class="is-${v.early ? 'early' : v.kind}"><b>${esc(w.name || w.build)}</b><span class="mp-verdict">${esc(word)}</span><span class="mp-count">${w.yes} of ${w.n} said it worked${w.dev ? ', one is the developer\'s own word' : ''}</span></li>`;
  }).join('')}</ul>`;
}

function modPage(m, all) {
  const g = m.gh || {};
  const cats = modCats(m).map((k) => modCategory(k));
  const main = modCategory(m.category);
  const owner = String(m.repo).split('/')[0];
  const repoUrl = `https://github.com/${m.repo}`;
  const releasesUrl = `${repoUrl}/releases${g.release ? '/latest' : ''}`;
  const lead = modLead(m);
  const banner = httpsOnly(g.image);
  const description = cutAt(`${m.name}: ${lead || `a ${main.label.toLowerCase()} mod for the GTA VI PC builds`}. Which ports it works on, from PortWatch Lab testers.`, 158);
  const others = all.filter((o) => o !== m && modCats(o).includes(m.category))
    .sort((a, b) => (b.gh?.stars || 0) - (a.gh?.stars || 0)).slice(0, 6);
  const facts = [
    `by <b>${esc(owner)}</b>`,
    g.stars != null ? `${g.stars} ${g.stars === 1 ? 'star' : 'stars'} on GitHub` : '',
    g.licence ? esc(g.licence) : '',
    g.language ? esc(g.language) : '',
    g.release?.tag ? `Latest release ${esc(g.release.tag)}` : '',
    isoTime(g.pushedAt) ? `Updated ${esc(fmtDay(isoTime(g.pushedAt).slice(0, 10)))}` : '',
  ].filter(Boolean);
  const body = m.body ? mdBlock(m.body) : (g.lead && g.lead !== lead ? `<p>${esc(g.lead)}</p>` : '');
  const ld = [{
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: m.name,
    description: lead || undefined,
    url: modUrl(m),
    applicationCategory: 'GameApplication',
    applicationSubCategory: cats.map((c) => c.label).join(', '),
    operatingSystem: 'Windows',
    softwareVersion: g.release?.tag || undefined,
    license: g.licence && !/licence$/i.test(g.licence) ? g.licence : undefined,
    author: { '@type': 'Person', name: owner, url: `https://github.com/${owner}` },
    sameAs: repoUrl,
    image: banner || undefined,
    dateModified: isoTime(g.pushedAt) || undefined,
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
  }, {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: SITE_NAME, item: SITE_URL },
      { '@type': 'ListItem', position: 2, name: 'Mods', item: `${SITE_URL}mods/` },
      { '@type': 'ListItem', position: 3, name: m.name, item: modUrl(m) },
    ],
  }];
  const mainHtml = `    <nav class="crumbs" aria-label="Breadcrumb"><a href="../">PortWatch VI</a><span aria-hidden="true">/</span><a href="./">Mods</a><span aria-hidden="true">/</span><span>${esc(m.name)}</span></nav>
    <article class="mod-page">
      <header class="mp-head">
        <p class="kicker">GTA VI PC mod | ${cats.map((c) => esc(c.label)).join(' + ')}</p>
        <h1 class="page-title">${esc(m.name)}</h1>
        ${lead ? `<p class="sub">${esc(lead)}</p>` : ''}
        <p class="mp-facts">${facts.map((f) => `<span>${f}</span>`).join('<i aria-hidden="true">|</i>')}</p>
        <div class="mp-actions">
          <a class="mp-btn is-primary" href="${esc(releasesUrl)}" rel="noopener nofollow">Download on GitHub</a>
          <a class="mp-btn" href="${esc(repoUrl)}" rel="noopener nofollow">Source code</a>
          <a class="mp-btn" href="./#${encodeURIComponent(m.id)}">Like it or report a test</a>
        </div>
      </header>
      ${banner ? `<div class="mp-banner"><img src="${esc(banner)}" alt="${esc(m.name)}" fetchpriority="high" referrerpolicy="no-referrer" onerror="this.parentNode.remove()"></div>` : ''}
      <section class="mp-section" aria-labelledby="mp-works">
        <h2 id="mp-works">Works on</h2>
        ${modWorks(m)}
      </section>
      ${body ? `<section class="mp-section" aria-labelledby="mp-about">
        <h2 id="mp-about">About ${esc(m.name)}</h2>
        <div class="md-body">${body}</div>
      </section>` : ''}
      <p class="fine">Mods are made by their own developers and downloaded from their GitHub pages, not from PortWatch. They need your own copy of the game.</p>
      ${others.length ? `<section class="mp-section" aria-labelledby="mp-more">
        <h2 id="mp-more">More ${main.key === 'other' ? 'mods' : esc(main.label.toLowerCase())}</h2>
        <ul class="mp-more">${others.map((o) => `<li><a href="${encodeURIComponent(o.id)}"><b>${esc(o.name)}</b><span>${esc(cutAt(modLead(o), 90))}</span></a></li>`).join('')}</ul>
        <p><a class="more-link" href="./">Browse all mods</a></p>
      </section>` : ''}
    </article>`;
  return shell({
    title: `${m.name}: GTA VI PC mod (${main.label}) | ${SITE_NAME}`,
    description,
    canonical: modUrl(m),
    image: banner || SOCIAL_IMAGE,
    imageIsSocial: !banner,
    head: `
  <script type="application/ld+json">${jsonLd(ld)}</script>`,
    main: mainHtml,
    track: `/mods/${m.id}`,
    section: 'mods',
  });
}

function robotsTxt() {
  return `User-agent: *
Allow: /

Sitemap: ${SITE_URL}sitemap.xml
`;
}

function sitemap(entries) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries.map((e) => `  <url><loc>${esc(e.loc)}</loc>${e.lastmod ? `<lastmod>${esc(e.lastmod)}</lastmod>` : ''}</url>`).join('\n')}
</urlset>
`;
}

/**
 * @returns {{ files: Record<string, string>, entries: { loc: string, lastmod?: string }[] }}
 *   files: path (relative to the site folder) → content; entries: what's in the sitemap.
 */
export function buildSite(data, modsData = null) {
  const news = publishableNews(data);
  const mods = publishableMods(modsData);
  const updated = isoTime(data.updated);
  const entries = [
    { loc: SITE_URL, lastmod: updated || undefined },
    { loc: `${SITE_URL}news/`, lastmod: news[0]?.date },
    { loc: `${SITE_URL}fps/` }, // the fps estimator (fps/index.html, a static page; its data is live)
    { loc: `${SITE_URL}mods/` }, // the mods catalogue (mods/index.html; data/mods.json and the Lab API)
    ...news.map((n) => ({ loc: articleUrl(n), lastmod: isDay(n.updatedAt) ? n.updatedAt : n.date })),
    ...mods.map((m) => ({ loc: modUrl(m), lastmod: modDay(m) })),
  ];
  const files = {
    'news/index.html': archivePage(news),
    'news/feed.xml': rssFeed(news, updated),
    'sitemap.xml': sitemap(entries),
    'robots.txt': robotsTxt(),
    [`${INDEXNOW_KEY}.txt`]: INDEXNOW_KEY,
  };
  for (const n of news) files[articlePath(n)] = articlePage(n, news.filter((o) => o !== n));
  // mods/<id>.html, served at /mods/<id> (nginx tries $uri.html). mods/index.html is the catalogue itself.
  for (const m of mods) if (m.id !== 'index') files[`mods/${m.id}.html`] = modPage(m, mods);
  return { files, entries };
}

/** URLs that are new or have a different lastmod than in the previously deployed sitemap (all of them if there was none). */
export function changedUrls(previousSitemap, entries) {
  if (!previousSitemap) return entries.map((e) => e.loc);
  const prev = new Map();
  for (const m of previousSitemap.matchAll(/<url>\s*<loc>([^<]+)<\/loc>\s*(?:<lastmod>([^<]+)<\/lastmod>)?/g)) prev.set(m[1].trim(), (m[2] || '').trim());
  return entries.filter((e) => !prev.has(e.loc) || prev.get(e.loc) !== (e.lastmod || '')).map((e) => e.loc);
}

export function indexNowPayload(urls) {
  return { host: new URL(SITE_URL).host, key: INDEXNOW_KEY, keyLocation: `${SITE_URL}${INDEXNOW_KEY}.txt`, urlList: urls };
}
