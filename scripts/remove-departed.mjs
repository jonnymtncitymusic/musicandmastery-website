#!/usr/bin/env node
// Takes people marked departed on the roster off this site (Jonny 2026-12-10, "Auto-remove from sites").
//
//   node scripts/remove-departed.mjs "Full Name" ["Other Name" ...]           names given here
//   ROSTER_URL=https://... ROSTER_KEY=... node scripts/remove-departed.mjs     names from the roster
//   options: --root <dir> (default: this repo)   --summary <file> (JSON: what came off, who was refused)
//            --check "<shell command>" (repeatable): a site check run after each person's edit
//
// The roster is the cron-runner's instructor_config.json: an entry with `departed: "YYYY-MM-DD"` comes
// off the websites, and GET /api/roster/departed lists those people (with any `site_names`, how a site
// shows them when that differs from `name`) and everyone still current. .github/workflows/
// remove-departed.yml runs this every morning, then commits and pushes what changed, which deploys.
// Same file in mcmc-website and musicandmastery-website.
//
// What comes off, per person:
//   instructors.html   their .instructor-card, and their schema.org Person in the JSON-LD
//   index.html         their .team-card in the "Meet the Team" grid
//   Music & Mastery    a <section class="teacher"> headed "Meet <name>" on any page that is not a
//                      generated city page; a city whose data/city-pages.json `featured.from` page lost
//                      its section gets `none` instead; then the city pages are rebuilt.
//
// Names match EXACTLY: the roster name or one of its site_names, folded the same way the cron-runner
// folds them (FOLD below; roster_departed.py has the same table, and both repos test the same parity
// fixtures). Never a prefix. Before any departed name is looked for in a page, every CURRENT name is
// blanked out (longest first), so a departed "Carlos Perez" is never "found" inside "Juan Carlos Perez".
//
// Each person is done on their own, from a snapshot, and REFUSED (their files put back exactly, the
// others carry on) unless every one of these holds afterwards:
//   - only elements that name them came out: in every page, the count of .instructor-card, .team-card,
//     schema.org Person and <section class="teacher"> fell by exactly the number that named them, and
//     every current instructor's name occurs exactly as often as before (a miscut that eats a
//     colleague's card is caught here, whatever the markup did);
//   - none of their names is left on a page (comments, CSS, non-JSON-LD scripts and families' verbatim
//     review quotes do not count, and are never edited);
//   - no `alsoTeach` line in data/city-pages.json names them (rewording who else teaches is copy);
//   - the homepage grid still has a card, the city-page build passes, and every --check passes.
// Any unexpected error for one person is that person's refusal too.
// A departed name that is also a CURRENT instructor's name is SKIPPED (a hire who shares a name is never
// pulled): only a count is printed, the run stays green, and the cron-runner guard skips it as well.
// Exit 0 = everyone handled or skipped, 2 = at least one person refused (the others' removals are written
// and in the summary, so the workflow commits them and then fails loudly), 1 = could not start (no
// roster, or a --check already fails before any removal).
//
// Wording that lands in this repo is neutral on purpose ("off the site per roster"): the repo is public
// and a departure can be involuntary, so no reasons and no "left" anywhere.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export class Refusal extends Error {}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const laToday = (d = new Date()) => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(d);

// ─── Folding: keep identical to roster_departed.py (ENTITIES, ACCENT_ENTITY, FOLD) ─────────────────
export const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  nbsp: ' ', NonBreakingSpace: ' ', ensp: ' ', emsp: ' ', thinsp: ' ',
  lsquo: "'", rsquo: "'", sbquo: "'", ldquo: '"', rdquo: '"', bdquo: '"',
  ndash: '-', mdash: '-', hyphen: '-', dash: '-', minus: '-',
  szlig: 'ß', AElig: 'Æ', aelig: 'æ', OElig: 'Œ', oelig: 'œ', Oslash: 'Ø', oslash: 'ø',
  Lstrok: 'Ł', lstrok: 'ł', Dstrok: 'Đ', dstrok: 'đ', ETH: 'Ð', eth: 'ð', THORN: 'Þ', thorn: 'þ',
  inodot: 'ı', imath: 'ı',
};
const ACCENT_ENTITY = /^([A-Za-z])(acute|grave|uml|circ|tilde|cedil|ring|caron|breve|macr|ogon|dot|dblac)$/;
export const FOLD = {
  'ß': 'ss', 'æ': 'ae', 'œ': 'oe', 'ø': 'o', 'ł': 'l', 'đ': 'd', 'ð': 'd', 'þ': 'th', 'ı': 'i',
  '‘': "'", '’': "'", '‚': "'", '‛': "'", 'ʼ': "'", 'ʻ': "'", '′': "'",
  '“': '"', '”': '"', '„': '"', '‟': '"', '″': '"',
  '‐': '-', '‑': '-', '‒': '-', '–': '-', '—': '-', '―': '-', '−': '-',
  '​': '', '‌': '', '‍': '', '﻿': '', '­': '',
  ' ': ' ', ' ': ' ', '\u0085': ' ',
};

export function decodeEntities(s) {
  return String(s).replace(/&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{1,31});/g, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : m;
    }
    if (Object.prototype.hasOwnProperty.call(ENTITIES, e)) return ENTITIES[e];
    const a = e.match(ACCENT_ENTITY);
    return a ? a[1] : m;
  });
}

const stripMarks = (s) => s.normalize('NFKD').replace(/\p{M}/gu, '');

// Folding after entities are decoded: accents and case off, the FOLD table, one plain space.
export function fold(s) {
  let t = stripMarks(stripMarks(s).toLowerCase());
  t = Array.from(t, (c) => (Object.prototype.hasOwnProperty.call(FOLD, c) ? FOLD[c] : c)).join('');
  return t.replace(/[ \t\n\r\f\v]+/g, ' ').trim();
}

export const normName = (s) => fold(decodeEntities(s));

export function namesOf(person) {
  const out = [];
  for (const n of [person.name, ...(person.site_names || [])]) {
    const k = normName(n);
    if (k && !out.includes(k)) out.push(k);
  }
  return out;
}

const textOf = (html) => html.replace(/<[^>]*>/g, ' ');

// The page as a visitor reads it, for the "still there?" check.
export function checkedText(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b([^>]*)>[\s\S]*?<\/script>/gi, (m, attrs) => (/ld\+json/i.test(attrs) ? m : ' '))
    .replace(/<([a-z0-9]+)\b[^>]*\bclass="[^"]*\b(?:tcard-quote|social-proof-quote)\b[^"]*"[^>]*>[\s\S]*?<\/\1>/gi, ' ');
}

const pct = (s) => s.replace(/%([0-7][0-9a-fA-F])/g, (m, h) => String.fromCharCode(parseInt(h, 16))).replace(/\+/g, ' ');
// A page folded like a name, with ASCII %-escapes decoded and '+' as a space ("Arthur%20Chou.jpg").
export const foldedPage = (html) => fold(pct(decodeEntities(checkedText(html))));
const foldedFull = (html) => fold(pct(decodeEntities(html)));

export function namePattern(normalized, flags = 'u') {
  return new RegExp(`(?<![\\p{L}\\p{N}_])${normalized.split(' ').map(esc).join(' ')}(?![\\p{L}\\p{N}_])`, flags);
}

// Every current name blanked out, longest first, so a departed name inside a longer one is not "found".
export function blankNames(text, names) {
  let out = text;
  for (const n of [...names].sort((a, b) => b.length - a.length || (a < b ? -1 : 1))) {
    out = out.replace(namePattern(n, 'gu'), '\u0001');
  }
  return out;
}

// ─── Markup: real tags only (comments, <script>/<style> bodies and quoted attributes skipped) ────────
function* tags(html, from = 0) {
  const n = html.length;
  let i = from;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) return;
    if (html.startsWith('<!--', lt)) { const e = html.indexOf('-->', lt + 4); i = e < 0 ? n : e + 3; continue; }
    const m = /^<(\/?)([A-Za-z][A-Za-z0-9-]*)/.exec(html.slice(lt, lt + 80));
    if (!m) { i = lt + 1; continue; }
    let j = lt + m[0].length; let q = null;
    for (; j < n; j += 1) {
      const c = html[j];
      if (q) { if (c === q) q = null; } else if (c === '"' || c === "'") q = c; else if (c === '>') break;
    }
    const end = Math.min(j + 1, n);
    const tag = { closing: m[1] === '/', name: m[2].toLowerCase(), start: lt, end, text: html.slice(lt, end) };
    yield tag;
    i = end;
    if (!tag.closing && (tag.name === 'script' || tag.name === 'style')) {
      const re = new RegExp(`</${tag.name}\\b`, 'gi');
      re.lastIndex = i;
      const c = re.exec(html);
      i = c ? c.index : n;
    }
  }
}

function elementEnd(html, start, name) {
  let depth = 0;
  for (const t of tags(html, start)) {
    if (t.name !== name) continue;
    depth += t.closing ? -1 : 1;
    if (depth === 0) return t.end;
  }
  throw new Refusal(`unbalanced <${name}> after offset ${start}`);
}

const classOf = (tagText) => {
  const m = tagText.match(/\sclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  return m ? (m[1] ?? m[2]).split(/\s+/) : [];
};

// Every element whose start tag carries `cls` as a class: [{start, end, html}].
export function elementsWithClass(html, name, cls) {
  const out = [];
  for (const t of tags(html)) {
    if (t.closing || t.name !== name || !classOf(t.text).includes(cls)) continue;
    const end = elementEnd(html, t.start, name);
    out.push({ start: t.start, end, html: html.slice(t.start, end) });
  }
  return out;
}

function ldBlocks(html) {
  const out = [];
  for (const t of tags(html)) {
    if (t.closing || t.name !== 'script' || !/type\s*=\s*["']application\/ld\+json["']/i.test(t.text)) continue;
    const re = /<\/script\s*>/gi; re.lastIndex = t.end;
    const c = re.exec(html);
    if (!c) continue;
    out.push({ start: t.start, bodyStart: t.end, bodyEnd: c.index, end: c.index + c[0].length });
  }
  return out;
}

// Cut [start, end) along with its own indentation and line break, leaving one blank line at most.
function cut(html, start, end) {
  const lineStart = html.lastIndexOf('\n', start - 1) + 1;
  if (/^[ \t]*$/.test(html.slice(lineStart, start))) start = lineStart;
  if (html[end] === '\n') end += 1;
  let out = html.slice(0, start) + html.slice(end);
  if (out.slice(start - 2, start) === '\n\n' && out[start] === '\n') out = out.slice(0, start) + out.slice(start + 1);
  return out;
}

const cardName = (el, nameCls) => {
  for (const t of tags(el.html)) {
    if (t.closing || !classOf(t.text).includes(nameCls)) continue;
    const end = elementEnd(el.html, t.start, t.name);
    return normName(textOf(el.html.slice(t.end, end).replace(/<\/[^>]*>$/, '')));
  }
  return null;
};
const namedCards = (html, name, cls, nameCls, names) => elementsWithClass(html, name, cls)
  .filter((el) => names.includes(cardName(el, nameCls)));
const sectionHead = (el) => { const m = el.html.match(/<h2\b[^>]*>([\s\S]*?)<\/h2>/i); return m ? normName(textOf(m[1])) : ''; };
const namedSections = (html, names) => elementsWithClass(html, 'section', 'teacher')
  .filter((el) => { const h = sectionHead(el); return h.startsWith('meet ') && names.includes(h.slice(5)); });

function removeCards(html, name, cls, nameCls, names) {
  const hits = namedCards(html, name, cls, nameCls, names);
  for (const el of hits.reverse()) html = cut(html, el.start, el.end);
  return { html, removed: hits.length };
}

// Top-level elements of a JSON array text: [{start, end}] (end exclusive), string-aware.
function arrayElements(text) {
  const open = text.indexOf('[');
  const spans = [];
  let depth = 0; let inStr = false; let escNext = false; let start = -1;
  for (let i = open + 1; i < text.length; i += 1) {
    const c = text[i];
    if (inStr) { if (escNext) escNext = false; else if (c === '\\') escNext = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; if (depth === 0 && start < 0) start = i; continue; }
    if (c === '{' || c === '[') { if (depth === 0 && start < 0) start = i; depth += 1; continue; }
    if (c === '}' || c === ']') {
      if (depth === 0) { if (start >= 0) spans.push({ start, end: lastNonSpace(text, i) }); return spans; }
      depth -= 1; continue;
    }
    if (c === ',' && depth === 0) { spans.push({ start, end: lastNonSpace(text, i) }); start = -1; continue; }
    if (depth === 0 && start < 0 && !/\s/.test(c)) start = i;
  }
  return spans;
}
function lastNonSpace(text, i) { let j = i; while (j > 0 && /\s/.test(text[j - 1])) j -= 1; return j; }

const isPerson = (v) => v && typeof v === 'object' && !Array.isArray(v) && v['@type'] === 'Person';
const isPersonNamed = (v, names) => isPerson(v) && typeof v.name === 'string' && names.includes(normName(v.name));
function persons(v, names, out = { all: 0, named: 0 }) {
  if (Array.isArray(v)) { for (const x of v) persons(x, names, out); return out; }
  if (v && typeof v === 'object') {
    if (isPerson(v)) { out.all += 1; if (isPersonNamed(v, names)) out.named += 1; }
    for (const [k, x] of Object.entries(v)) if (k !== '@type') persons(x, names, out);
  }
  return out;
}

function removePersons(html, names) {
  let removed = 0;
  for (const b of ldBlocks(html).reverse()) {
    const body = html.slice(b.bodyStart, b.bodyEnd);
    let data;
    try { data = JSON.parse(body); } catch { continue; }
    if (isPersonNamed(data, names)) { html = cut(html, b.start, b.end); removed += 1; continue; }
    if (!Array.isArray(data)) continue;
    let spans = arrayElements(body);
    if (spans.length !== data.length) throw new Refusal(`could not map the JSON-LD array (${spans.length} spans, ${data.length} items)`);
    const kill = data.map((v, i) => (isPersonNamed(v, names) ? i : -1)).filter((i) => i >= 0);
    if (!kill.length) continue;
    if (kill.length === data.length) { html = cut(html, b.start, b.end); removed += kill.length; continue; }
    let next = body;
    for (const i of kill.reverse()) {
      const span = spans[i];
      next = i < spans.length - 1
        ? next.slice(0, span.start) + next.slice(spans[i + 1].start)
        : next.slice(0, spans[i - 1].end) + next.slice(span.end);
      spans = arrayElements(next);
    }
    JSON.parse(next);
    html = html.slice(0, b.bodyStart) + next + html.slice(b.bodyEnd);
    removed += kill.length;
  }
  return { html, removed };
}

function removeTeacherSections(html, names, today) {
  const hits = namedSections(html, names);
  // Exactly the build's own rule for a city with no teacher: the section and the newline before it.
  for (const el of hits.reverse()) {
    const s = html[el.start - 1] === '\n' ? el.start - 1 : el.start;
    html = html.slice(0, s) + html.slice(el.end);
  }
  if (hits.length) {
    // The section's CSS stays (another teacher may be featured later); its comment says why it is unused.
    const c = html.search(/\/\*\s*MEET THE TEACHER/);
    const close = c < 0 ? -1 : html.indexOf('*/', c);
    if (close > 0) html = `${html.slice(0, close)}${today}: teacher section off this page per the roster (scripts/remove-departed.mjs). ${html.slice(close)}`;
  }
  return { html, removed: hits.length };
}

// What a page holds, for the before/after invariant: each element kind (and how many name this person)
// and how often each current name occurs.
function census(html, names, currentNames) {
  const count = (els, named) => ({ all: els.length, named: named.length });
  let p = { all: 0, named: 0 };
  for (const b of ldBlocks(html)) {
    try { const r = persons(JSON.parse(html.slice(b.bodyStart, b.bodyEnd)), names); p = { all: p.all + r.all, named: p.named + r.named }; } catch { /* not JSON: nothing to count */ }
  }
  const full = foldedFull(html);
  return {
    'instructor-card': count(elementsWithClass(html, 'div', 'instructor-card'), namedCards(html, 'div', 'instructor-card', 'instructor-name', names)),
    'team-card': count(elementsWithClass(html, 'div', 'team-card'), namedCards(html, 'div', 'team-card', 'team-name', names)),
    'teacher-section': count(elementsWithClass(html, 'section', 'teacher'), namedSections(html, names)),
    Person: p,
    current: Object.fromEntries(currentNames.map((n) => [n, (full.match(namePattern(n, 'gu')) || []).length])),
  };
}

function generatedPages(data) {
  return new Set((data.pages || []).map((p) => `${p.instrument}-lessons-${data.cities[p.city].slug}.html`));
}

const htmlIn = (root) => fs.readdirSync(root).filter((f) => f.endsWith('.html')).sort();

function runChecks(root, checks) {
  for (const cmd of checks) {
    try {
      execFileSync('sh', ['-c', cmd], { cwd: root, stdio: 'pipe' });
    } catch (e) {
      const out = `${e.stdout || ''}${e.stderr || ''}`.trim().split('\n').slice(-3).join(' | ');
      return `${cmd} failed: ${out.slice(0, 300)}`;
    }
  }
  return null;
}

// One person, in place. Throws (the caller restores the snapshot). Returns the files changed.
function removeOne(root, person, names, { today, hasCities, dataPath, currentNames, checks }) {
  const data = hasCities ? JSON.parse(fs.readFileSync(dataPath, 'utf8')) : null;
  const generated = data ? generatedPages(data) : new Set();
  if (data) {
    for (const [src, s] of Object.entries(data.sources || {})) {
      for (const [k, v] of Object.entries(s.alsoTeach || {})) {
        if (k === '_about' || typeof v !== 'string') continue;
        if (names.some((n) => namePattern(n).test(blankNames(normName(v), currentNames)))) {
          throw new Refusal(`data/city-pages.json sources["${src}"].alsoTeach.${k} names them ("${v}"). Rewording who else teaches is a copy decision; edit it by hand.`);
        }
      }
    }
  }
  const before = new Map(htmlIn(root).map((f) => { const h = fs.readFileSync(path.join(root, f), 'utf8'); return [f, { html: h, census: census(h, names, currentNames) }]; }));
  const files = new Set();
  const edit = (file, fn) => {
    const p = path.join(root, file);
    if (!fs.existsSync(p)) return 0;
    const was = fs.readFileSync(p, 'utf8');
    const { html, removed } = fn(was);
    if (removed && html !== was) { fs.writeFileSync(p, html); files.add(file); }
    return removed;
  };
  edit('instructors.html', (h) => removeCards(h, 'div', 'instructor-card', 'instructor-name', names));
  for (const f of htmlIn(root)) edit(f, (h) => removePersons(h, names));
  edit('index.html', (h) => {
    const r = removeCards(h, 'div', 'team-card', 'team-name', names);
    if (r.removed && !elementsWithClass(r.html, 'div', 'team-card').length) {
      throw new Refusal('taking them off would leave the homepage "Meet the Team" grid empty.');
    }
    return r;
  });
  if (data) {
    const lost = [];
    for (const f of htmlIn(root)) {
      if (!generated.has(f) && edit(f, (h) => removeTeacherSections(h, names, today))) lost.push(f);
    }
    if (lost.length) {
      let changed = false;
      for (const s of Object.values(data.sources || {})) {
        for (const [city, feat] of Object.entries(s.featured || {})) {
          if (city === '_about' || !feat || !lost.includes(feat.from)) continue;
          s.featured[city] = { none: `Off the site per roster, ${today}: ${feat.from} has no teacher section any more (scripts/remove-departed.mjs). Feature another teacher only from their own bio.` };
          changed = true;
        }
      }
      if (changed) { fs.writeFileSync(dataPath, `${JSON.stringify(data, null, 2)}\n`); files.add('data/city-pages.json'); }
    }
    if (files.size) {
      try {
        execFileSync(process.execPath, [path.join(root, 'scripts', 'build-city-pages.mjs')], { cwd: root, stdio: 'pipe' });
      } catch (e) {
        throw new Refusal(`the city-page build failed after the removal: ${String(e.stderr || e.message).trim()}`);
      }
    }
  }
  // The invariant: only what named this person came out, and every current name is still all there.
  const broken = [];
  const now = htmlIn(root);
  for (const f of new Set([...before.keys(), ...now])) {
    const was = before.get(f);
    if (!now.includes(f) || !was) { broken.push(`${f} appeared or disappeared`); continue; }
    const html = fs.readFileSync(path.join(root, f), 'utf8');
    if (html === was.html) continue;
    files.add(f);
    const c = census(html, names, currentNames);
    for (const k of ['instructor-card', 'team-card', 'teacher-section', 'Person']) {
      if (c[k].all !== was.census[k].all - was.census[k].named) {
        broken.push(`${f}: ${k} ${was.census[k].all} -> ${c[k].all}, expected ${was.census[k].all - was.census[k].named}`);
      }
    }
    for (const n of currentNames) {
      if (c.current[n] !== was.census.current[n]) broken.push(`${f}: a current instructor's name occurs ${c.current[n]} times, was ${was.census.current[n]}`);
    }
  }
  if (broken.length) throw new Refusal(`the edit took out more than this person's own elements:\n    ${broken.slice(0, 6).join('\n    ')}`);
  const left = [];
  for (const f of now) {
    const text = blankNames(foldedPage(fs.readFileSync(path.join(root, f), 'utf8')), currentNames);
    for (const n of names) {
      const m = text.match(namePattern(n));
      if (m) left.push(`still in ${f}: "...${text.slice(Math.max(0, m.index - 60), m.index + m[0].length + 60).replace(/\u0001/g, '[current name]')}..."`);
    }
  }
  if (left.length) throw new Refusal(`a name is still on a page this script does not know how to edit:\n    ${left.join('\n    ')}`);
  if (files.size && checks.length) {
    const failed = runChecks(root, checks);
    if (failed) throw new Refusal(`a site check fails after this removal: ${failed}`);
  }
  return [...files].sort();
}

export function removeDeparted(root, people, { today = laToday(), current = [], checks = [], log = () => {} } = {}) {
  const dataPath = path.join(root, 'data', 'city-pages.json');
  const hasCities = fs.existsSync(dataPath) && fs.existsSync(path.join(root, 'scripts', 'build-city-pages.mjs'));
  if (checks.length) {
    const failed = runChecks(root, checks);
    if (failed) throw new Error(`a site check already fails before any removal: ${failed}`);
  }
  const currentNames = [...new Set(current.flatMap(namesOf))];
  const removed = []; const refused = []; let skipped = 0;
  for (const person of people) {
    const names = namesOf(person);
    if (names.some((n) => currentNames.includes(n))) { skipped += 1; continue; }
    const snapshot = new Map();
    for (const f of htmlIn(root)) snapshot.set(path.join(root, f), fs.readFileSync(path.join(root, f), 'utf8'));
    if (hasCities) snapshot.set(dataPath, fs.readFileSync(dataPath, 'utf8'));
    try {
      const files = removeOne(root, person, names, { today, hasCities, dataPath, currentNames, checks });
      if (files.length) { removed.push({ name: person.name, files }); log(`removed ${person.name}: ${files.join(', ')}`); }
    } catch (e) {
      for (const f of htmlIn(root)) if (!snapshot.has(path.join(root, f))) fs.unlinkSync(path.join(root, f));
      for (const [p, s] of snapshot) fs.writeFileSync(p, s);
      refused.push({ name: person.name, reason: e instanceof Refusal ? e.message : `unexpected error: ${e && e.message ? e.message : e}` });
    }
  }
  return { removed, refused, skipped };
}

const validPerson = (p) => p && typeof p.name === 'string' && p.name.trim()
  && (p.site_names === undefined || (Array.isArray(p.site_names) && p.site_names.every((n) => typeof n === 'string')));

async function roster() {
  const url = process.env.ROSTER_URL; const key = process.env.ROSTER_KEY;
  if (!url || !key) throw new Error('no names given and ROSTER_URL / ROSTER_KEY are not both set');
  const res = await fetch(`${url.replace(/\/$/, '')}/api/roster/departed`, { headers: { 'X-Roster-Key': key } });
  if (!res.ok) throw new Error(`the roster answered ${res.status}`);
  const body = await res.json();
  if (!Array.isArray(body.departed) || !Array.isArray(body.current)) throw new Error('the roster answer lacks the "departed" and "current" lists');
  if (![...body.departed, ...body.current].every(validPerson)) throw new Error('the roster answer has a malformed entry');
  return { people: body.departed, current: body.current };
}

async function main(argv) {
  const opt = (flag) => { const i = argv.indexOf(flag); if (i < 0) return null; const v = argv[i + 1]; argv.splice(i, 2); return v; };
  const checks = [];
  for (let c = opt('--check'); c !== null; c = opt('--check')) checks.push(c);
  const root = path.resolve(opt('--root') || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
  const summary = opt('--summary');
  let people; let current;
  try {
    ({ people, current } = argv.length ? { people: argv.map((name) => ({ name })), current: [] } : await roster());
  } catch (e) {
    console.error(`remove-departed: could not read the roster: ${e.message}`);
    return 1;
  }
  const today = laToday();
  let result;
  try {
    result = removeDeparted(root, people, { today, current, checks, log: (m) => console.log(m) });
  } catch (e) {
    console.error(`remove-departed: did not start: ${e.message}`);
    return 1;
  }
  if (summary) {
    const shown = (name) => { const p = people.find((x) => x.name === name); return [name, ...((p && p.site_names) || [])]; };
    fs.writeFileSync(summary, JSON.stringify({
      date: today, removed: result.removed.map((r) => ({ ...r, names: shown(r.name) })), refused: result.refused,
      skipped: result.skipped, current_names: [...new Set(current.flatMap(namesOf))],
    }, null, 2));
  }
  for (const r of result.refused) console.error(`remove-departed: REFUSED ${r.name} (their files put back): ${r.reason}`);
  if (result.skipped) console.log(`remove-departed: skipped ${result.skipped} departed roster name(s) that a current instructor also has.`);
  if (!result.removed.length && !result.refused.length) console.log(`remove-departed: nothing to remove (${people.length} departed on the roster).`);
  return result.refused.length ? 2 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
