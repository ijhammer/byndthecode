#!/usr/bin/env node
'use strict';
/*
 * Static build for beyondthecode.fm. Runs in GitHub Actions and as the Vercel buildCommand.
 *
 * From episodes-data.js it generates:
 *   ep/<id>.html     one page per item (full episodes indexable, YouTube Shorts/clips noindex)
 *   sitemap.xml      home, /episodes.html and full episodes only, with <lastmod>
 *   llms.txt         summary for AI crawlers
 * and rewrites the <!-- BUILD:name --> ... <!-- /BUILD:name --> blocks in index.html and
 * episodes.html so episode links are plain HTML, readable without JavaScript.
 *
 * Output must be deterministic (no dates or randomness), or the daily data commit churns.
 */
const fs   = require('fs');
const path = require('path');
const vm   = require('vm');

const ROOT   = path.join(__dirname, '..');
const EP_DIR = path.join(ROOT, 'ep');

// ── Site constants ─────────────────────────────────────────────────────────────
const SITE         = 'https://www.beyondthecode.fm';
const RSS          = 'https://anchor.fm/s/dbb6ced0/podcast/rss';
const APPLE_SHOW   = 'https://podcasts.apple.com/us/podcast/beyond-the-code/id1673598418';
const SPOTIFY_SHOW = 'https://open.spotify.com/show/7x77TlOnI7BSz4fnIkhvVs';
const YT_CHANNEL   = 'https://www.youtube.com/@byndthecode';
const SUBSTACK     = 'https://byndthecode.substack.com/';
const HLAWCO       = 'https://www.hlawco.com';
const DLTLAW       = 'https://dltlaw.io';
const CHAMBERS     = 'https://chambers.com/lawyer/yitzy-hammer-fintech-49:27620898';
const X_SHOW       = 'https://x.com/byndthecode';
const LI_SHOW      = 'https://www.linkedin.com/company/byndthecode/';
const TG_SHOW      = 'https://t.me/byndthecode';
const CHAMBERS_TXT = 'Individually ranked Band 3 in FinTech Legal (Israel) by Chambers FinTech 2027';

const HOST_ID = SITE + '/#yitzy-hammer';
const SHOW_ID = SITE + '/#podcast';
const HOST = {
  '@type': 'Person',
  '@id': HOST_ID,
  name: 'Yitzy Hammer',
  url: SITE + '/#about',
  image: SITE + '/assets/host.jpg',
  jobTitle: 'Crypto & Blockchain Lawyer',
  worksFor: { '@type': 'Organization', name: 'DLT Law', url: DLTLAW },
  award: 'Chambers FinTech 2027, Band 3 (FinTech Legal, Israel)',
  knowsAbout: ['Crypto regulation', 'Blockchain law', 'Digital assets', 'FinTech regulation', 'AI governance', 'DeFi'],
  sameAs: [
    HLAWCO, DLTLAW, SUBSTACK, CHAMBERS, YT_CHANNEL, SPOTIFY_SHOW, APPLE_SHOW,
    'https://www.linkedin.com/in/ijhammer/',
    'https://x.com/ijhammer'
  ]
};
const SERIES = {
  '@type': 'PodcastSeries',
  '@id': SHOW_ID,
  name: 'Beyond the Code',
  url: SITE + '/',
  webFeed: RSS,
  image: SITE + '/assets/podcast-cover.jpg',
  inLanguage: 'en',
  author: { '@id': HOST_ID },
  sameAs: [APPLE_SHOW, SPOTIFY_SHOW, YT_CHANNEL, SUBSTACK, X_SHOW, LI_SHOW]
};

// Curated "Popular Episodes" on the homepage, by permanent slug
const POPULAR = ['e86-ran-neuner', 'e52-tigran-gambaryan', 'e76-samuel-cardillo', 'e71-charlie-shrem', 'e1-jonathan-caras', 'e43-hester-peirce'];
// Flagship episodes for llms.txt, by permanent slug
const FLAGSHIP = ['e43-hester-peirce', 'e71-charlie-shrem', 'e86-ran-neuner', 'e52-tigran-gambaryan', 'e78-jake-chervinsky',
  'e89-yoni-assia', 'e105-reuven-rivlin', 'cs1-ari-redbord', 'e91-erin-west', 'e110-mark-karpeles',
  'bonus-andrew-mccormick', 'e73-justin-wales'];
// Old numeric URLs (/ep/<n>.html, used until Dec 2026) -> slug. Frozen: never edit or extend.
// vercel.json holds one 301 per entry.
const LEGACY = require('./legacy_ep_ids.json');

// ── Load data ──────────────────────────────────────────────────────────────────
const ctx = {};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'episodes-data.js'), 'utf8').replace(/const EPISODES/, 'var EPISODES'), ctx);
// House style: no em or en dashes in generated titles and summaries (full show notes stay verbatim)
// Spaced hyphens (' - ') count as dashes too.
const noDash = s => String(s ?? '').replace(/(\d)\s*[–—]\s*(\d)/g, '$1-$2').replace(/\s*[—–]\s*|\s+-\s+/g, ': ');
// Invisible characters from the feed (word joiner, zero-width space/joiners, BOM)
const noInvisible = s => String(s ?? '').replace(/[\u2060\u200B-\u200D\uFEFF]/g, '');
const EPISODES = ctx.EPISODES.slice().sort((a, b) => b.id - a.id)   // newest first
  .map(e => Object.assign({}, e, {
    title: noDash(noInvisible(e.title)),
    guest: noInvisible(e.guest),
    desc:  noInvisible(e.desc)
  }));

const has     = v => v && v !== '#';
const isFull  = ep => has(ep.audio);                 // in the podcast RSS feed = full episode
const FULL    = EPISODES.filter(isFull);
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
EPISODES.forEach(e => {
  // Slugs are permanent URLs, assigned once by scripts/update_episodes.py. Never invent one here.
  if (!e.slug || !SLUG_RE.test(e.slug)) throw new Error('Episode ' + e.id + ' has no valid slug: ' + JSON.stringify(e.slug));
});
const bySlug  = new Map(EPISODES.map(e => [e.slug, e]));
if (bySlug.size !== EPISODES.length) throw new Error('Duplicate slugs in episodes-data.js');

// ── Enrichments (data/episode-enrichments.json) ───────────────────────────────
// Hand-written guest bio, key takeaways and FAQ per full episode, keyed by episode code
// (E080, CS06, BB25-58...). Matched by Spotify episode id, then by code; never by page
// position or YouTube URL. Clips never get enrichments. A missing file or entry is skipped.
const ENRICH_FILE = path.join(ROOT, 'data', 'episode-enrichments.json');
const ENRICH = new Map();   // slug -> enrichment
(function loadEnrichments() {
  if (!fs.existsSync(ENRICH_FILE)) return;
  const data = JSON.parse(fs.readFileSync(ENRICH_FILE, 'utf8'));
  const spotifyId = u => (/-(e[0-9a-z]{5,9})\/?$/i.exec(String(u || '')) || [])[1];
  const bySpotify = new Map(FULL.filter(e => spotifyId(e.spotify)).map(e => [spotifyId(e.spotify).toLowerCase(), e]));
  const normCode = c => { const m = /^(E|CS)0*(\d+)$/i.exec(c || ''); return m ? m[1].toUpperCase() + m[2] : c; };
  for (const [code, en] of Object.entries(data)) {
    const sid = spotifyId(en.spotify_url);
    let ep = sid && bySpotify.get(sid.toLowerCase());
    if (!ep) {
      const byCode = FULL.filter(e => e.epLabel === normCode(en.code || code));
      if (byCode.length === 1) ep = byCode[0];
    }
    if (!ep) { console.warn('WARNING: enrichment ' + code + ' matches no full episode; skipped'); continue; }
    if (ENRICH.has(ep.slug)) { console.warn('WARNING: enrichment ' + code + ' matches ' + ep.slug + ' again; skipped'); continue; }
    ENRICH.set(ep.slug, en);
  }
})();
const CODE_LABEL = /^(E\d+|CS\d+|BB\d+(-\d+)?)$/i;
// A display_label that is not a bare code (e.g. "Token2049 Bonus Special") replaces the
// generated label and suppresses the episode number.
const customLabel = ep => {
  const en = isFull(ep) && ENRICH.get(ep.slug);
  return en && en.display_label && !CODE_LABEL.test(en.display_label.trim()) ? en.display_label.trim() : '';
};

// Episode numbers: only E<n> labels become schema episodeNumber, and only if unique
const labelCount = {};
FULL.forEach(e => { labelCount[e.epLabel] = (labelCount[e.epLabel] || 0) + 1; });
Object.entries(labelCount).filter(([l, n]) => n > 1 && /^(E|CS)\d+$/.test(l))
  .forEach(([l]) => console.warn('WARNING: duplicate episode label ' + l + ' (episodeNumber omitted)'));
function episodeNumber(ep) {
  const m = /^E(\d+)$/.exec(ep.epLabel || '');
  return (m && isFull(ep) && labelCount[ep.epLabel] === 1 && !customLabel(ep)) ? parseInt(m[1], 10) : undefined;
}

// ── Text helpers ───────────────────────────────────────────────────────────────
const ea = s => String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const et = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const MONTHS = { January:1, February:2, March:3, April:4, May:5, June:6, July:7, August:8, September:9, October:10, November:11, December:12 };
function isoDate(s) {
  const m = /^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})$/.exec(String(s || '').trim());
  if (!m || !MONTHS[m[1]]) return undefined;
  return m[3] + '-' + String(MONTHS[m[1]]).padStart(2, '0') + '-' + m[2].padStart(2, '0');
}

// Plain one-line text for meta tags: no URLs, no hashtags, no timestamps lists
function flatText(s) {
  return String(s ?? '')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/(^|\s)#\w+/g, ' ')
    .replace(/(\d)\s*[–—]\s*(\d)/g, '$1-$2')
    .replace(/\s*[—–]\s*|\s+-\s+/g, ': ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Trim at a sentence boundary if one is reasonably close, else at a word boundary, never mid-word
function trimText(s, max) {
  const t = flatText(s);
  if (t.length <= max) return t;
  const cut = t.slice(0, max + 1);
  const sentenceEnd = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '));
  if (sentenceEnd >= max * 0.55) return cut.slice(0, sentenceEnd + 1);
  const space = cut.lastIndexOf(' ', max - 1);
  return cut.slice(0, space > 0 ? space : max).replace(/[\s,;:(\-]+$/, '') + '…';
}

// Show notes: escape, turn URLs into links, keep paragraphs and line breaks
function linkify(escaped) {
  return escaped.replace(/\b(https?:\/\/[^\s<]+|www\.[^\s<]+)/g, m => {
    const trail = (m.match(/[.,;:!?)\]]+$/) || [''])[0];
    const url = trail ? m.slice(0, -trail.length) : m;
    const href = url.startsWith('www.') ? 'https://' + url : url;
    return '<a href="' + href + '" target="_blank" rel="noopener noreferrer">' + url + '</a>' + trail;
  });
}
function showNotes(desc) {
  const paras = String(desc ?? '').trim().split(/\n{2,}/).filter(Boolean);
  if (!paras.length) return '<p class="ep-description">Listen to the full conversation on your favorite platform.</p>';
  return paras.map(p => '<p class="ep-description">' + linkify(et(p)).replace(/\n/g, '<br>') + '</p>').join('\n    ');
}

// Prose from the enrichments file: house style, no em/en dashes or spaced hyphens
const proseNoDash = s => String(s ?? '').replace(/(\d)\s*[–—]\s*(\d)/g, '$1-$2').replace(/\s*[—–]\s*|\s+-\s+/g, ', ').trim();

function enrichmentHtml(ep) {
  const en = isFull(ep) && ENRICH.get(ep.slug);
  if (!en) return '';
  const out = [];
  if (en.guest_bio) {
    out.push(`<h2 class="ep-section-heading">About the Guest</h2>
    <p class="ep-description">${et(proseNoDash(en.guest_bio))}</p>`);
  }
  const takeaways = (en.key_takeaways || []).filter(Boolean);
  if (takeaways.length) {
    out.push(`<h2 class="ep-section-heading">Key Takeaways</h2>
    <ul class="ep-takeaways">
      ${takeaways.map(t => '<li>' + et(proseNoDash(t)) + '</li>').join('\n      ')}
    </ul>`);
  }
  const faq = (en.faq_highlights || []).filter(f => f && f.q && f.a);
  if (faq.length) {
    out.push(`<h2 class="ep-section-heading">FAQ</h2>
    <div class="ep-faq">
      ${faq.map(f => '<div class="ep-faq-item"><h3 class="ep-faq-q">' + et(proseNoDash(f.q)) + '</h3><p class="ep-faq-a">' + et(proseNoDash(f.a)) + '</p></div>').join('\n      ')}
    </div>`);
  }
  return out.length ? '\n    ' + out.join('\n    ') : '';
}

function faqJsonLd(ep, url) {
  const en = isFull(ep) && ENRICH.get(ep.slug);
  const faq = en ? (en.faq_highlights || []).filter(f => f && f.q && f.a) : [];
  if (!faq.length) return '';
  return '\n' + jsonLd({
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    '@id': url + '#faq',
    url,
    about: { '@id': url + '#episode' },
    mainEntity: faq.map(f => ({
      '@type': 'Question',
      name: proseNoDash(f.q),
      acceptedAnswer: { '@type': 'Answer', text: proseNoDash(f.a) }
    }))
  });
}

function fmtLabel(ep) {
  if (!isFull(ep)) return 'Clip';
  if (customLabel(ep)) return noDash(customLabel(ep));
  const l = ep.epLabel || '';
  if (/^E\d+$/.test(l))  return 'Episode ' + l.slice(1);
  if (/^CS\d+$/.test(l)) return 'Consensus Special ' + l.slice(2);
  if (/^BB\d+$/.test(l)) return 'Live at Building Blocks 20' + l.slice(2);
  return 'Bonus Episode';
}

// Card heading: the episode title, prefixed with the guest only if the title does not name them
function cardTitle(ep) {
  const title = ep.title || ep.guest;
  const last = String(ep.guest || '').split(/\s+/).pop();
  if (!ep.guest || ep.guest === 'Guest' || !last || title.toLowerCase().includes(last.toLowerCase())) return title;
  return ep.guest + ': ' + title;
}

function guestPeople(ep) {
  if (!isFull(ep) || !ep.guest || ep.guest === 'Guest') return [];
  return ep.guest.split(/\s+(?:&|and)\s+/).map(n => n.trim()).filter(Boolean)
    .map(name => ({ '@type': 'Person', name }));
}

// MIME type of the RSS enclosure, read from the audio file extension (the feed serves .mp3 and .m4a)
function audioType(url) {
  const ext = (/\.([a-z0-9]+)(?:$|[?#])/i.exec(decodeURIComponent(String(url))) || [])[1] || '';
  return { m4a: 'audio/x-m4a', mp4: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg' }[ext.toLowerCase()] || 'audio/mpeg';
}

const epPath = ep => '/ep/' + ep.slug;
const epUrl  = ep => SITE + epPath(ep);
const links  = ep => ({
  apple:   has(ep.apple)   ? ep.apple   : APPLE_SHOW,
  spotify: has(ep.spotify) ? ep.spotify : SPOTIFY_SHOW,
  youtube: has(ep.youtube) ? ep.youtube : YT_CHANNEL
});
const jsonLd = obj => '<script type="application/ld+json">' + JSON.stringify(obj).replace(/</g, '\\u003c') + '</script>';

const THUMB_FIX = "onerror=\"if(!this.src.includes('hqdefault'))this.src=this.src.replace('maxresdefault','hqdefault')\" onload=\"if(this.naturalWidth&&this.naturalWidth<300&&!this.src.includes('hqdefault'))this.src=this.src.replace('maxresdefault','hqdefault')\"";

// ── Shared HTML ────────────────────────────────────────────────────────────────
const EXT = 'target="_blank" rel="noopener"';
function footerHtml() {
  return `<footer>
  <a href="/" class="footer-logo"><img src="/assets/btc logo.png" alt="Beyond the Code" width="140" height="28"></a>
  <ul class="footer-links">
    <li><a href="/episodes.html">Episodes</a></li>
    <li><a href="/#subscribe">Subscribe</a></li>
    <li><a href="/#about">About</a></li>
    <li><a href="${SUBSTACK}" ${EXT}>Newsletter</a></li>
    <li><a href="${APPLE_SHOW}" ${EXT}>Apple Podcasts</a></li>
    <li><a href="${SPOTIFY_SHOW}" ${EXT}>Spotify</a></li>
    <li><a href="${YT_CHANNEL}" ${EXT}>YouTube</a></li>
    <li><a href="${X_SHOW}" ${EXT}>X</a></li>
    <li><a href="${LI_SHOW}" ${EXT}>LinkedIn</a></li>
    <li><a href="${HLAWCO}" ${EXT}>Hammer &amp; Co.</a></li>
    <li><a href="${DLTLAW}" ${EXT}>DLT Law</a></li>
  </ul>
  <p class="footer-copy">&copy; 2026 Beyond the Code. All rights reserved.</p>
</footer>`;
}

// ── Episode pages ──────────────────────────────────────────────────────────────
const episodeTemplate = fs.readFileSync(path.join(ROOT, 'episode.html'), 'utf8');
const CSS = (episodeTemplate.match(/<style>([\s\S]*?)<\/style>/) || [, ''])[1].trim() + `
.ep-description a { color:var(--accent); text-decoration:none; word-break:break-word; }
.ep-description a:hover { text-decoration:underline; }
.footer-links { flex-wrap:wrap; }
.ep-takeaways { list-style:none; margin:0 0 56px; padding:0; }
.ep-takeaways li { position:relative; padding:0 0 0 22px; margin-bottom:14px; font-size:16px; font-weight:500; line-height:1.75; color:rgba(255,255,255,0.7); }
.ep-takeaways li::before { content:''; position:absolute; left:0; top:11px; width:8px; height:8px; background:var(--accent); }
.ep-faq { margin-bottom:56px; }
.ep-faq-item { padding:20px 0; border-bottom:1px solid rgba(255,255,255,0.08); }
.ep-faq-item:first-child { padding-top:0; }
.ep-faq-q { font-size:16px; font-weight:800; line-height:1.4; color:var(--white); margin-bottom:8px; }
.ep-faq-a { font-size:15px; font-weight:500; line-height:1.8; color:rgba(255,255,255,0.62); }`;

const SVG = {
  apple:   '<path d="M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.6 0 12 0zm0 4.8c2 0 3.6 1.6 3.6 3.6S14 12 12 12s-3.6-1.6-3.6-3.6S10 4.8 12 4.8zM12 21.6c-3 0-5.7-1.5-7.3-3.8.4-2.4 5.5-3.7 7.3-3.7s6.9 1.3 7.3 3.7c-1.6 2.3-4.3 3.8-7.3 3.8z"/>',
  spotify: '<path d="M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.101-10.561-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.301 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141C9.6 9.9 15 10.561 18.72 12.84c.361.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.301c-.6.179-1.2-.181-1.38-.721-.18-.601.18-1.2.72-1.381 4.26-1.26 11.28-1.02 15.721 1.621.539.3.719 1.02.419 1.56-.299.421-1.02.599-1.559.3z"/>',
  youtube: '<path d="M23.495 6.205a3.007 3.007 0 0 0-2.088-2.088c-1.87-.501-9.396-.501-9.396-.501s-7.507-.01-9.396.501A3.007 3.007 0 0 0 .527 6.205a31.247 31.247 0 0 0-.522 5.805 31.247 31.247 0 0 0 .522 5.783 3.007 3.007 0 0 0 2.088 2.088c1.868.502 9.396.502 9.396.502s7.506 0 9.396-.502a3.007 3.007 0 0 0 2.088-2.088 31.247 31.247 0 0 0 .5-5.783 31.247 31.247 0 0 0-.5-5.805zM9.609 15.601V8.408l6.264 3.602z"/>'
};
const icon = (k, fill, size = 16) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="${fill}">${SVG[k]}</svg>`;

// Deterministic related episodes: the full episodes just before and after, plus the latest
function related(ep) {
  const picks = [];
  const add = e => { if (e && e !== ep && !picks.includes(e)) picks.push(e); };
  const i = FULL.indexOf(ep);
  if (i >= 0) { add(FULL[i - 1]); add(FULL[i + 1]); }
  else {
    const last = String(ep.guest || '').split(/\s+/).pop().toLowerCase();
    if (last.length > 3) add(FULL.find(e => (e.guest || '').toLowerCase().includes(last)));
  }
  for (const e of FULL) { if (picks.length >= 3) break; add(e); }
  return picks.slice(0, 3);
}

function buildPage(ep) {
  const full    = isFull(ep);
  const title   = ep.title || ep.guest;
  const pageTtl = title + ' | Beyond the Code';
  const meta    = trimText(ep.desc, 155) || ('A conversation from Beyond the Code, the crypto law podcast with Yitzy Hammer.');
  const url     = epUrl(ep);
  const L       = links(ep);
  const date    = isoDate(ep.date);
  const label   = fmtLabel(ep);
  const numLine = (ep.date ? et(ep.date) + ' · ' : '') + label;
  const guests  = guestPeople(ep);

  const ld = {
    '@context': 'https://schema.org',
    '@type': 'PodcastEpisode',
    '@id': url + '#episode',
    url,
    name: title,
    description: trimText(ep.desc, 500) || undefined,
    image: ep.thumb || undefined,
    datePublished: date,
    episodeNumber: episodeNumber(ep),
    partOfSeries: { '@type': 'PodcastSeries', '@id': SHOW_ID, name: 'Beyond the Code', url: SITE + '/', webFeed: RSS },
    author: { '@type': 'Person', '@id': HOST_ID, name: 'Yitzy Hammer' },
    actor: guests.length ? guests : undefined,
    publisher: { '@type': 'Organization', name: 'Beyond the Code', url: SITE + '/', logo: SITE + '/assets/podcast-cover.jpg' },
    associatedMedia: full ? { '@type': 'AudioObject', contentUrl: ep.audio, encodingFormat: audioType(ep.audio) } : undefined,
    sameAs: [has(ep.apple) && ep.apple, has(ep.spotify) && ep.spotify, has(ep.youtube) && ep.youtube].filter(Boolean)
  };

  const guestCard = full && ep.guest && ep.guest !== 'Guest' ? `
    <div class="guest-card">
      <p class="guest-card-label">Guest</p>
      <h2 class="guest-name">${et(ep.guest)}</h2>
    </div>` : '';

  const relatedCards = related(ep).map(r => `<a href="${epPath(r)}" class="related-card"><div class="related-card-thumb"><img src="${ea(r.thumb)}" alt="${ea(r.guest)}" loading="lazy" ${THUMB_FIX}></div><p class="related-ep-num">${et(fmtLabel(r))}</p><p class="related-ep-title">${et(cardTitle(r))}</p></a>`).join('\n    ');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${et(pageTtl)}</title>
${full ? '' : '<meta name="robots" content="noindex, follow">\n'}<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" type="image/png" href="/assets/favicon.png">
<meta name="description" content="${ea(meta)}">
<meta property="og:title" content="${ea(pageTtl)}">
<meta property="og:description" content="${ea(meta)}">
<meta property="og:image" content="${ea(ep.thumb)}">
<meta property="og:url" content="${url}">
<meta property="og:type" content="article">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${ea(pageTtl)}">
<meta name="twitter:description" content="${ea(meta)}">
<meta name="twitter:image" content="${ea(ep.thumb)}">
<meta name="twitter:site" content="@byndthecode">
<link rel="canonical" href="${url}">
<link rel="alternate" type="application/rss+xml" title="Beyond the Code Podcast" href="${RSS}">
${jsonLd(ld)}${faqJsonLd(ep, url)}
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Montserrat:wght@400;500;600;700;800;900&display=swap" rel="stylesheet">
<style>
${CSS}
</style>
</head>
<body>
<nav>
  <a href="/" class="nav-logo"><img src="/assets/btc logo.png" alt="Beyond the Code"></a>
  <button class="nav-toggle" id="nav-toggle" aria-label="Menu"><span></span><span></span><span></span></button>
  <ul class="nav-links" id="nav-links">
    <li><a href="/episodes.html">Episodes</a></li>
    <li><a href="/#subscribe">Subscribe</a></li>
    <li><a href="/#about">About</a></li>
  </ul>
</nav>

<div class="ep-hero">
  <div class="ep-hero-bg"><img src="${ea(ep.thumb)}" alt="${ea(ep.guest)}" ${THUMB_FIX}></div>
  <div class="ep-hero-overlay"></div>
  <div class="ep-hero-content">
    <p class="ep-breadcrumb"><a href="/episodes.html">← All Episodes</a></p>
    <p class="ep-hero-num">${numLine}</p>
    <h1 class="ep-hero-title">${et(title)}</h1>
  </div>
</div>

<div class="ep-body">
  <div class="ep-main">
    <div class="ep-listen-bar">
      <a href="${ea(L.apple)}" class="listen-btn apple" ${EXT}>
        ${icon('apple', '#fff')}
        Apple Podcasts
      </a>
      <a href="${ea(L.spotify)}" class="listen-btn spotify" ${EXT}>
        ${icon('spotify', '#fff')}
        Spotify
      </a>
      <a href="${ea(L.youtube)}" class="listen-btn youtube" ${EXT}>
        ${icon('youtube', '#fff')}
        YouTube
      </a>
    </div>
    <h2 class="ep-section-heading">About This Episode</h2>
    ${showNotes(ep.desc)}${enrichmentHtml(ep)}
  </div>
  <div class="ep-sidebar">${guestCard}
    <div class="share-card">
      <p class="share-card-label">Listen On</p>
      <div class="share-links">
        <a href="${ea(L.apple)}" class="share-link" ${EXT}>${icon('apple', 'currentColor')} Apple Podcasts</a>
        <a href="${ea(L.spotify)}" class="share-link" ${EXT}>${icon('spotify', 'currentColor')} Spotify</a>
        <a href="${ea(L.youtube)}" class="share-link" ${EXT}>${icon('youtube', 'currentColor')} YouTube</a>
      </div>
    </div>
  </div>
</div>

<div class="ep-related">
  <h2 class="ep-related-title">More Episodes</h2>
  <div class="related-grid">
    ${relatedCards}
  </div>
</div>

${footerHtml()}

<script>
(function(){
  var t=document.getElementById('nav-toggle'),l=document.getElementById('nav-links');
  if(!t) return;
  t.addEventListener('click',function(){t.classList.toggle('active');l.classList.toggle('open');});
  l.querySelectorAll('a').forEach(function(a){a.addEventListener('click',function(){t.classList.remove('active');l.classList.remove('open');});});
})();
</script>
</body>
</html>
`;
}

// ── Homepage and episodes list blocks ──────────────────────────────────────────
const PLAY48 = '<svg width="48" height="48" viewBox="0 0 48 48"><circle cx="24" cy="24" r="24" fill="#C8FF00"/><polygon points="19,13 38,24 19,35" fill="#000"/></svg>';
const PLAY56 = '<svg viewBox="0 0 56 56"><circle cx="28" cy="28" r="28" fill="#C8FF00"/><polygon points="22,16 42,28 22,40" fill="#000"/></svg>';
const PLAY40 = '<svg width="40" height="40" viewBox="0 0 40 40"><circle cx="20" cy="20" r="20" fill="#C8FF00"/><polygon points="15,11 32,20 15,29" fill="#000"/></svg>';

function latestBlock() {
  return FULL.slice(0, 4).map(ep => `
    <a href="${epPath(ep)}" class="latest-card">
      <div class="latest-card-thumb"><img src="${ea(ep.thumb)}" alt="${ea(ep.guest)}" loading="lazy" ${THUMB_FIX}><div class="latest-play">${PLAY48}</div></div>
      <p class="latest-card-ep">${et(fmtLabel(ep))}</p>
      <h3 class="latest-card-title">${et(cardTitle(ep))}</h3>
    </a>`).join('') + '\n  ';
}

function popularBlock() {
  const picks = [];
  POPULAR.forEach(slug => {
    const ep = bySlug.get(slug);
    if (!ep) console.warn('WARNING: popular episode not found: ' + slug);
    if (ep && !picks.includes(ep)) picks.push(ep);
  });
  return picks.map(ep => {
    const L = links(ep);
    return `
    <div class="episode-item">
      <a href="${epPath(ep)}" class="ep-thumb"><img src="${ea(ep.thumb)}" alt="${ea(ep.guest)}" loading="lazy" ${THUMB_FIX}><div class="ep-play">${PLAY56}</div></a>
      <div class="ep-info">
        <p class="ep-number">${et(fmtLabel(ep))}</p>
        <h3 class="ep-title"><a href="${epPath(ep)}" style="color:inherit;text-decoration:none;">${et(cardTitle(ep))}</a></h3>
        <p class="ep-desc">${et(trimText(ep.desc, 260))}</p>
        <a href="${epPath(ep)}" class="ep-listen">Listen Now →</a>
        <div class="ep-platforms">
          <a href="${ea(L.apple)}" ${EXT} class="platform-badge">${icon('apple', '#9B59B6', 14)}Apple Podcasts</a>
          <a href="${ea(L.spotify)}" ${EXT} class="platform-badge">${icon('spotify', '#1DB954', 14)}Spotify</a>
          <a href="${ea(L.youtube)}" ${EXT} class="platform-badge">${icon('youtube', '#FF0000', 14)}YouTube</a>
        </div>
      </div>
    </div>`;
  }).join('') + '\n  ';
}

function carouselBlock() {
  const seen = new Set();
  const items = FULL.filter(e => e.id > 28 && !seen.has(e.thumb) && seen.add(e.thumb))
    .map(e => ({ slug: e.slug, thumb: e.thumb, guest: e.guest }));
  return '<script>const CAROUSEL = ' + JSON.stringify(items).replace(/</g, '\\u003c') + ';</script>';
}

function episodesListBlock() {
  return FULL.map(ep => `
  <a href="${epPath(ep)}" class="ep-row">
    <div class="ep-thumb-wrap">
      <img src="${ea(ep.thumb)}" alt="${ea(ep.guest)}" loading="lazy" ${THUMB_FIX}>
      <div class="ep-play-sm">${PLAY40}</div>
    </div>
    <div class="ep-meta">
      <p class="ep-num">${et(fmtLabel(ep))}${ep.date ? ' · ' + et(ep.date) : ''}</p>
      <h2 class="ep-title-text">${et(cardTitle(ep))}</h2>
      <p class="ep-desc-text">${et(trimText(ep.desc, 200))}</p>
      <span class="ep-cta">Listen Now →</span>
    </div>
  </a>`).join('') + '\n';
}

function homeJsonLd() {
  return jsonLd({
    '@context': 'https://schema.org',
    '@graph': [
      Object.assign({}, SERIES, {
        description: `The unfiltered legal and regulatory world of crypto, web3 and emerging tech. Hosted by Yitzy Hammer, a crypto and blockchain lawyer at DLT Law in Israel. ${FULL.length}+ episodes with founders, regulators, compliance officers, law enforcement, and the lawyers shaping digital assets.`,
        publisher: { '@type': 'Organization', name: 'Beyond the Code', url: SITE + '/', logo: SITE + '/assets/podcast-cover.jpg' }
      }),
      HOST,
      { '@type': 'WebSite', '@id': SITE + '/#website', url: SITE + '/', name: 'Beyond the Code', publisher: { '@id': HOST_ID } }
    ]
  });
}

function episodesJsonLd() {
  return jsonLd({
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    '@id': SITE + '/episodes.html',
    url: SITE + '/episodes.html',
    name: 'All Episodes | Beyond the Code',
    isPartOf: { '@id': SITE + '/#website' },
    about: { '@id': SHOW_ID },
    mainEntity: {
      '@type': 'ItemList',
      numberOfItems: FULL.length,
      itemListElement: FULL.map((ep, i) => ({ '@type': 'ListItem', position: i + 1, url: epUrl(ep), name: ep.title }))
    }
  });
}

function replaceBlock(html, name, content, file) {
  const re = new RegExp('(<!-- BUILD:' + name + ' -->)[\\s\\S]*?(<!-- /BUILD:' + name + ' -->)');
  if (!re.test(html)) throw new Error('Missing BUILD:' + name + ' block in ' + file);
  return html.replace(re, (_, a, b) => a + content + b);
}

function countText(html) {
  const n = FULL.length;
  return html
    .replace(/\b\d{3}\+ episodes\b/g, n + '+ episodes')
    .replace(/(data-ep-count>)\d+\+/g, '$1' + n + '+')
    .replace(/\bOver \d{3} episodes in\b/g, 'Over ' + Math.floor(n / 10) * 10 + ' episodes in')
    .replace(/(Browse all )\d+\+?( episodes)/g, '$1' + n + '$2');
}

function writeBlocks(file, blocks) {
  const p = path.join(ROOT, file);
  let html = fs.readFileSync(p, 'utf8');
  for (const [name, content] of Object.entries(blocks)) html = replaceBlock(html, name, content, file);
  html = countText(html);
  fs.writeFileSync(p, html, 'utf8');
}

// ── Sitemap ────────────────────────────────────────────────────────────────────
function buildSitemap() {
  const newest = isoDate(FULL[0] && FULL[0].date);
  const url = (loc, lastmod, freq, pri) =>
    `  <url><loc>${loc}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}<changefreq>${freq}</changefreq><priority>${pri}</priority></url>`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    url(SITE + '/', newest, 'weekly', '1.0'),
    url(SITE + '/episodes.html', newest, 'weekly', '0.9'),
    ...FULL.map(ep => url(epUrl(ep), isoDate(ep.date), 'monthly', '0.8')),
    '</urlset>',
    ''
  ].join('\n');
}

// ── llms.txt ───────────────────────────────────────────────────────────────────
function buildLlms() {
  const first = FULL[FULL.length - 1];
  const line = ep => {
    const label = fmtLabel(ep), first = label.split(' ')[0].toLowerCase();
    const text = ep.title.toLowerCase().startsWith(first) ? ep.title : label + ': ' + ep.title;
    return `- [${text}](${epUrl(ep)})`;
  };
  const flagship = FLAGSHIP.map(slug => bySlug.get(slug)).filter(e => e && isFull(e));
  return `# Beyond the Code

> Beyond the Code is a crypto law podcast hosted by Yitzy Hammer, a crypto and blockchain lawyer in Israel. Each episode is a long-form conversation with founders, regulators, compliance officers, law enforcement and lawyers about the legal and regulatory side of crypto, Web3, AI and emerging technology.

## Host

- Yitzy Hammer, Partner at DLT Law (${DLTLAW}), a digital assets law practice in Israel
- ${CHAMBERS_TXT}: ${CHAMBERS}
- Hammer & Co.: ${HLAWCO}
- LinkedIn: https://www.linkedin.com/in/ijhammer/
- X: https://x.com/ijhammer

## About the Show

- ${FULL.length}+ full episodes since ${first ? first.date : 'February 2023'}, plus short clips on YouTube
- Guests include former SEC Commissioner Hester Peirce, former Israeli President Reuven Rivlin, eToro CEO Yoni Assia, Charlie Shrem, Ran Neuner, Jake Chervinsky, Tigran Gambaryan, Ari Redbord, Erin West and Mark Karpelès
- Newsletter: ${SUBSTACK}

## Topics Covered

Crypto regulation, blockchain law, DeFi, NFTs, stablecoins, SEC and CFTC enforcement, AML/CFT compliance, digital asset policy, tokenization and real world assets, exchange regulation, token offerings, crypto crime and law enforcement, AI and the legal profession, Israel crypto law, international regulatory developments.

## Flagship Episodes

${flagship.map(line).join('\n')}

## Latest Episodes

${FULL.slice(0, 10).map(line).join('\n')}

## Listen and Subscribe

- Website: ${SITE}/
- All episodes: ${SITE}/episodes.html
- Newsletter (Substack): ${SUBSTACK}
- Apple Podcasts: ${APPLE_SHOW}
- Spotify: ${SPOTIFY_SHOW}
- YouTube: ${YT_CHANNEL}
- RSS feed: ${RSS}

## Social

- X: ${X_SHOW}
- LinkedIn: ${LI_SHOW}
- Telegram: ${TG_SHOW}
`;
}

// ── Run ────────────────────────────────────────────────────────────────────────
if (!fs.existsSync(EP_DIR)) fs.mkdirSync(EP_DIR);
const pageFiles = new Set(EPISODES.map(ep => ep.slug + '.html'));
fs.readdirSync(EP_DIR).filter(f => f.endsWith('.html') && !pageFiles.has(f))
  .forEach(f => fs.unlinkSync(path.join(EP_DIR, f)));          // stale pages (old numeric names)
EPISODES.forEach(ep => fs.writeFileSync(path.join(EP_DIR, ep.slug + '.html'), buildPage(ep), 'utf8'));

// Every old numeric URL must keep a 301 in vercel.json pointing at a live page
const vercel = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
const redirects = new Map((vercel.redirects || []).map(r => [r.source, r.destination]));
for (const [n, slug] of Object.entries(LEGACY)) {
  if (redirects.get('/ep/' + n + '.html') !== '/ep/' + slug) throw new Error('vercel.json is missing the redirect for /ep/' + n + '.html');
  if (!bySlug.has(slug)) console.warn('WARNING: /ep/' + n + '.html redirects to /ep/' + slug + ', which no longer exists');
}

writeBlocks('index.html', {
  jsonld: homeJsonLd(),
  latest: latestBlock(),
  popular: popularBlock(),
  carousel: carouselBlock(),
  footer: footerHtml()
});
writeBlocks('episodes.html', {
  jsonld: episodesJsonLd(),
  list: episodesListBlock(),
  footer: footerHtml()
});

fs.writeFileSync(path.join(ROOT, 'sitemap.xml'), buildSitemap(), 'utf8');
fs.writeFileSync(path.join(ROOT, 'llms.txt'), buildLlms(), 'utf8');
console.log(`Generated ${EPISODES.length} pages in ep/ (${FULL.length} full episodes, ${EPISODES.length - FULL.length} noindex clips), sitemap.xml, llms.txt, index.html and episodes.html blocks`);

module.exports = { trimText, isoDate, linkify };
