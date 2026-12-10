#!/usr/bin/env node
// Takes people marked departed on the roster off this site (Jonny 2026-12-10, "Auto-remove from sites").
//
//   node scripts/remove-departed.mjs "Full Name" ["Other Name" ...]           names given here
//   ROSTER_URL=https://... ROSTER_KEY=... node scripts/remove-departed.mjs     names from the roster
//   options: --root <dir> (default: this repo)   --summary <file> (JSON: what came off, who was refused)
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
// Names match EXACTLY: the roster name or one of its site_names, after folding case, spacing, HTML
// entities (&amp; &#39; &#x27; &eacute; ...) and accents. Never a prefix (the 2026-12-10 review: a prefix
// rule pulled "Ray Valdez" for "Rayna Valdez" and "Christopher Salinas" for "Christina Salinas").
//
// Each person is done on their own, from a snapshot, and REFUSED (their files put back exactly, the
// others carry on) when this would have to guess:
//   one of their names is also a CURRENT instructor's name (a new hire who shares it is never pulled);
//   an `alsoTeach` line in data/city-pages.json names them (rewording who else teaches is copy);
//   the homepage grid would be left with no card; the city-page build fails; or one of their names is
//   still on a page afterwards. "On a page" leaves out what a visitor does not read as a claim that
//   they work here: HTML comments, CSS, scripts other than JSON-LD, and families' verbatim review quotes
//   (tcard-quote, social-proof-quote), which are never edited.
// Exit 0 = everyone handled (or nothing to do), 2 = at least one person refused (the others' removals
// are written and in the summary, so the workflow commits them and then fails loudly), 1 = no roster.
// The cron-runner's website_departed_guard Telegrams Jonny while a departed name is still live.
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

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: "'", lsquo: "'", ndash: '-', hyphen: '-' };
export function decodeEntities(s) {
  return String(s).replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*);/g, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(cp); } catch { return m; }
    }
    if (NAMED[e] !== undefined) return NAMED[e];
    const accent = e.match(/^([A-Za-z])(acute|grave|uml|circ|tilde|cedil|ring|caron|slash)$/);
    return accent ? accent[1] : m;     // accents are folded away below anyway
  });
}

// The comparison form of a name: entities decoded, accents folded, case folded, one space.
export function normName(s) {
  return decodeEntities(s).normalize('NFKD').replace(/\p{M}/gu, '')
    .replace(/[‘’ʼ]/g, "'").replace(/ /g, ' ')
    .toLowerCase().replace(/\s+/g, ' ').trim();
}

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

// checkedText, folded like a name, with ASCII %-escapes decoded and '+' as a space ("Arthur%20Chou.jpg").
export function foldedPage(html) {
  return normName(decodeEntities(checkedText(html))
    .replace(/%([0-7][0-9a-fA-F])/g, (m, h) => String.fromCharCode(parseInt(h, 16))).replace(/\+/g, ' '));
}

export function namePattern(normalized) {
  return new RegExp(`(?<![\\p{L}\\p{N}_])${normalized.split(' ').map(esc).join('\\s+')}(?![\\p{L}\\p{N}_])`, 'u');
}

// [start, end) of the element whose start tag begins at `start`, by counting nested tags of its kind.
function elementEnd(html, start, tag) {
  const re = new RegExp(`<${tag}\\b[^>]*>|</${tag}\\s*>`, 'gi');
  re.lastIndex = start;
  let depth = 0;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    depth += m[0][1] === '/' ? -1 : 1;
    if (depth === 0) return m.index + m[0].length;
  }
  throw new Refusal(`unbalanced <${tag}> after offset ${start}`);
}

// Every element whose start tag carries `cls` as a class: [{start, end, html}].
export function elementsWithClass(html, tag, cls) {
  const re = new RegExp(`<${tag}\\b[^>]*\\bclass="(?:[^"]*\\s)?${esc(cls)}(?:\\s[^"]*)?"[^>]*>`, 'gi');
  const out = [];
  for (let m = re.exec(html); m; m = re.exec(html)) {
    const end = elementEnd(html, m.index, tag);
    out.push({ start: m.index, end, html: html.slice(m.index, end) });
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

const isNamed = (shown, names) => names.includes(normName(textOf(shown)));

function removeCards(html, tag, cls, nameCls, names) {
  const hits = elementsWithClass(html, tag, cls).filter((el) => {
    const m = el.html.match(new RegExp(`class="(?:[^"]*\\s)?${esc(nameCls)}(?:\\s[^"]*)?"[^>]*>([\\s\\S]*?)</`, 'i'));
    return m && isNamed(m[1], names);
  });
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

const isPersonNamed = (v, names) => v && typeof v === 'object' && !Array.isArray(v)
  && v['@type'] === 'Person' && typeof v.name === 'string' && names.includes(normName(v.name));

function removePersons(html, names) {
  let removed = 0;
  const re = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g;
  for (const b of [...html.matchAll(re)].reverse()) {
    const body = b[1];
    let data;
    try { data = JSON.parse(body); } catch { continue; }
    const start = b.index; const end = b.index + b[0].length;
    if (isPersonNamed(data, names)) { html = cut(html, start, end); removed += 1; continue; }
    if (!Array.isArray(data)) continue;
    let spans = arrayElements(body);
    if (spans.length !== data.length) throw new Refusal(`could not map the JSON-LD array (${spans.length} spans, ${data.length} items)`);
    const kill = data.map((v, i) => (isPersonNamed(v, names) ? i : -1)).filter((i) => i >= 0);
    if (!kill.length) continue;
    if (kill.length === data.length) { html = cut(html, start, end); removed += kill.length; continue; }
    let next = body;
    for (const i of kill.reverse()) {
      const span = spans[i];
      next = i < spans.length - 1
        ? next.slice(0, span.start) + next.slice(spans[i + 1].start)
        : next.slice(0, spans[i - 1].end) + next.slice(span.end);
      spans = arrayElements(next);
    }
    JSON.parse(next);
    const bodyStart = start + b[0].indexOf(body);
    html = html.slice(0, bodyStart) + next + html.slice(bodyStart + body.length);
    removed += kill.length;
  }
  return { html, removed };
}

function removeTeacherSections(html, names, today) {
  const hits = elementsWithClass(html, 'section', 'teacher').filter((el) => {
    const m = el.html.match(/<h2\b[^>]*>([\s\S]*?)<\/h2>/i);
    if (!m) return false;
    const head = normName(textOf(m[1]));
    return head.startsWith('meet ') && names.includes(head.slice(5));
  });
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

function generatedPages(data) {
  return new Set((data.pages || []).map((p) => `${p.instrument}-lessons-${data.cities[p.city].slug}.html`));
}

const htmlIn = (root) => fs.readdirSync(root).filter((f) => f.endsWith('.html')).sort();

// One person, in place. Throws Refusal (the caller restores the snapshot). Returns the files changed.
function removeOne(root, person, names, { today, hasCities, dataPath }) {
  const data = hasCities ? JSON.parse(fs.readFileSync(dataPath, 'utf8')) : null;
  const generated = data ? generatedPages(data) : new Set();
  const files = new Set();
  if (data) {
    for (const [src, s] of Object.entries(data.sources || {})) {
      for (const [k, v] of Object.entries(s.alsoTeach || {})) {
        if (k === '_about' || typeof v !== 'string') continue;
        const line = normName(v);
        if (names.some((n) => namePattern(n).test(line))) {
          throw new Refusal(`data/city-pages.json sources["${src}"].alsoTeach.${k} names them ("${v}"). Rewording who else teaches is a copy decision; edit it by hand.`);
        }
      }
    }
  }
  const edit = (file, fn) => {
    const p = path.join(root, file);
    if (!fs.existsSync(p)) return 0;
    const before = fs.readFileSync(p, 'utf8');
    const { html, removed } = fn(before);
    if (removed && html !== before) { fs.writeFileSync(p, html); files.add(file); }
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
      const before = new Map(htmlIn(root).map((f) => [f, fs.readFileSync(path.join(root, f), 'utf8')]));
      try {
        execFileSync(process.execPath, [path.join(root, 'scripts', 'build-city-pages.mjs')], { cwd: root, stdio: 'pipe' });
      } catch (e) {
        throw new Refusal(`the city-page build failed after the removal: ${String(e.stderr || e.message).trim()}`);
      }
      for (const f of htmlIn(root)) if (before.get(f) !== fs.readFileSync(path.join(root, f), 'utf8')) files.add(f);
    }
  }
  const left = [];
  for (const f of htmlIn(root)) {
    const text = foldedPage(fs.readFileSync(path.join(root, f), 'utf8'));
    for (const n of names) {
      const m = text.match(namePattern(n));
      if (m) left.push(`still in ${f}: "...${text.slice(Math.max(0, m.index - 60), m.index + m[0].length + 60)}..."`);
    }
  }
  if (left.length) throw new Refusal(`a name is still on a page this script does not know how to edit:\n    ${left.join('\n    ')}`);
  return [...files].sort();
}

export function removeDeparted(root, people, { today = laToday(), current = [], log = () => {} } = {}) {
  const dataPath = path.join(root, 'data', 'city-pages.json');
  const hasCities = fs.existsSync(dataPath) && fs.existsSync(path.join(root, 'scripts', 'build-city-pages.mjs'));
  const removed = []; const refused = [];
  for (const person of people) {
    const names = namesOf(person);
    const clash = current.filter((c) => namesOf(c).some((n) => names.includes(n))).map((c) => c.name);
    if (clash.length) {
      refused.push({ name: person.name, reason: `shares a name with current instructor(s) ${clash.join(', ')}; never removed automatically.` });
      continue;
    }
    const snapshot = new Map();
    for (const f of htmlIn(root)) snapshot.set(path.join(root, f), fs.readFileSync(path.join(root, f), 'utf8'));
    if (hasCities) snapshot.set(dataPath, fs.readFileSync(dataPath, 'utf8'));
    try {
      const files = removeOne(root, person, names, { today, hasCities, dataPath });
      if (files.length) { removed.push({ name: person.name, files }); log(`removed ${person.name}: ${files.join(', ')}`); }
    } catch (e) {
      for (const [p, s] of snapshot) fs.writeFileSync(p, s);
      if (!(e instanceof Refusal)) throw e;
      refused.push({ name: person.name, reason: e.message });
    }
  }
  return { removed, refused };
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
  const result = removeDeparted(root, people, { today, current, log: (m) => console.log(m) });
  if (summary) {
    const shown = (name) => { const p = people.find((x) => x.name === name); return [name, ...((p && p.site_names) || [])]; };
    fs.writeFileSync(summary, JSON.stringify({
      date: today, checked: people.map((p) => p.name),
      removed: result.removed.map((r) => ({ ...r, names: shown(r.name) })), refused: result.refused,
    }, null, 2));
  }
  for (const r of result.refused) console.error(`remove-departed: REFUSED ${r.name} (their files put back): ${r.reason}`);
  if (!result.removed.length && !result.refused.length) console.log(`remove-departed: nothing to do (${people.length} departed, none on this site)`);
  return result.refused.length ? 2 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
