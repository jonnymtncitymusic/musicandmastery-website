#!/usr/bin/env node
// Takes instructors who have left off this site (Jonny 2026-12-10, "Auto-remove from sites").
//
//   node scripts/remove-departed.mjs "Arthur Chou" ["Connor Hernandez" ...]   names given here
//   ROSTER_URL=https://... ROSTER_KEY=... node scripts/remove-departed.mjs     names from the roster
//   options: --root <dir> (default: this repo)   --summary <file> (JSON of what came off)
//
// The roster is the cron-runner's instructor_config.json: an entry with `departed: "YYYY-MM-DD"`
// is someone who has left, and GET /api/roster/departed lists them. .github/workflows/
// remove-departed.yml runs this every morning, then commits and pushes whatever it changed, which
// deploys. Same file in mcmc-website and musicandmastery-website. On 2026-12-10 Arthur Chou had been
// gone 18 days and was still on 10 pages, and Connor Hernandez on 2, because this was a hand job.
//
// What comes off, per person:
//   instructors.html   their .instructor-card, and their schema.org Person in the JSON-LD
//   index.html         their .team-card in the "Meet the Team" grid
//   Music & Mastery    a <section class="teacher"> headed "Meet <name>" on any page that is not a
//                      generated city page; a city whose data/city-pages.json `featured.from` page
//                      lost its section gets `none` instead; then the city pages are rebuilt.
//
// It REFUSES (exit 2, every file put back exactly as it was) instead of guessing, when:
//   an `alsoTeach` line in data/city-pages.json names them (that is a sentence about who else
//   teaches, and rewording it is a copy decision); the homepage grid would be left with no card;
//   the city-page build fails; or their full name is still on any page afterwards. "On a page"
//   leaves out what a visitor does not read as a claim that they work here: HTML comments, CSS,
//   scripts other than JSON-LD, and families' verbatim review quotes (tcard-quote,
//   social-proof-quote), which are never edited. A refusal is a job for a person; the cron-runner's
//   website_departed_guard Telegrams Jonny when a departed name is still live.
// Someone already gone is a no-op (exit 0), so the daily run is safe to repeat. Exit 1 = could
// not read the roster.
//
// Names match by last name plus the first three letters of the first name, so the roster's
// "Raymond Valdez" finds the site's "Ray Valdez".
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export class Refusal extends Error {}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function namePattern(name, flags = 'i') {
  const parts = name.trim().split(/\s+/);
  const first = parts[0];
  const last = parts[parts.length - 1];
  const sep = '(?:\\s|%20|\\+|&nbsp;|&#160;)+';
  return new RegExp(`(?<![A-Za-z])${esc(first.slice(0, 3))}[A-Za-z]*${sep}${esc(last)}(?![A-Za-z])`, flags);
}

const textOf = (html) => html.replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/&nbsp;|&#160;/g, ' ')
  .replace(/\s+/g, ' ').trim();

const sameName = (shown, name) => namePattern(name).test(shown) && textOf(shown).split(' ').length <= 4;

// The page as a visitor reads it, for the "still there?" check.
export function checkedText(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b([^>]*)>[\s\S]*?<\/script>/gi, (m, attrs) => (/ld\+json/i.test(attrs) ? m : ' '))
    .replace(/<([a-z0-9]+)\b[^>]*\bclass="[^"]*\b(?:tcard-quote|social-proof-quote)\b[^"]*"[^>]*>[\s\S]*?<\/\1>/gi, ' ');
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

function removeCards(html, tag, cls, nameCls, name) {
  const hits = elementsWithClass(html, tag, cls).filter((el) => {
    const m = el.html.match(new RegExp(`class="(?:[^"]*\\s)?${esc(nameCls)}(?:\\s[^"]*)?"[^>]*>([\\s\\S]*?)</`, 'i'));
    return m && sameName(m[1], name);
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

const isPersonNamed = (v, name) => v && typeof v === 'object' && !Array.isArray(v)
  && v['@type'] === 'Person' && typeof v.name === 'string' && sameName(v.name, name);

function removePersons(html, name) {
  let removed = 0;
  const re = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g;
  const blocks = [...html.matchAll(re)].reverse();
  for (const b of blocks) {
    const body = b[1];
    let data;
    try { data = JSON.parse(body); } catch { continue; }
    const start = b.index; const end = b.index + b[0].length;
    if (isPersonNamed(data, name)) { html = cut(html, start, end); removed += 1; continue; }
    if (!Array.isArray(data)) continue;
    const spans = arrayElements(body);
    if (spans.length !== data.length) throw new Refusal(`could not map the JSON-LD array (${spans.length} spans, ${data.length} items)`);
    const kill = data.map((v, i) => (isPersonNamed(v, name) ? i : -1)).filter((i) => i >= 0);
    if (!kill.length) continue;
    if (kill.length === data.length) { html = cut(html, start, end); removed += kill.length; continue; }
    let next = body;
    for (const i of kill.reverse()) {
      const span = spans[i];
      next = i < spans.length - 1
        ? next.slice(0, span.start) + next.slice(spans[i + 1].start)
        : next.slice(0, spans[i - 1].end) + next.slice(span.end);
      // later spans shift; recompute for the next (earlier) index
      spans.splice(0, spans.length, ...arrayElements(next));
    }
    JSON.parse(next);
    const bodyStart = start + b[0].indexOf(body);
    html = html.slice(0, bodyStart) + next + html.slice(bodyStart + body.length);
    removed += kill.length;
  }
  return { html, removed };
}

function removeTeacherSections(html, name, today) {
  const hits = elementsWithClass(html, 'section', 'teacher').filter((el) => {
    const m = el.html.match(/<h2\b[^>]*>([\s\S]*?)<\/h2>/i);
    return m && /^\s*Meet\b/i.test(textOf(m[1])) && sameName(textOf(m[1]).replace(/^Meet\s+/i, ''), name);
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
    if (close > 0) {
      html = `${html.slice(0, close)}${today}: ${name} left, and scripts/remove-departed.mjs took their section off this page. ${html.slice(close)}`;
    }
  }
  return { html, removed: hits.length };
}

function generatedPages(data) {
  return new Set((data.pages || []).map((p) => `${p.instrument}-lessons-${data.cities[p.city].slug}.html`));
}

export function removeDeparted(root, people, { today = new Date().toISOString().slice(0, 10), log = () => {} } = {}) {
  const htmlFiles = fs.readdirSync(root).filter((f) => f.endsWith('.html')).sort();
  const dataPath = path.join(root, 'data', 'city-pages.json');
  const hasCities = fs.existsSync(dataPath) && fs.existsSync(path.join(root, 'scripts', 'build-city-pages.mjs'));
  const snapshot = new Map();
  const snap = (p) => { if (!snapshot.has(p)) snapshot.set(p, fs.readFileSync(p, 'utf8')); };
  for (const f of htmlFiles) snap(path.join(root, f));
  if (hasCities) snap(dataPath);
  const restore = () => { for (const [p, s] of snapshot) fs.writeFileSync(p, s); };

  const result = [];
  try {
    const data = hasCities ? JSON.parse(fs.readFileSync(dataPath, 'utf8')) : null;
    const generated = data ? generatedPages(data) : new Set();
    for (const person of people) {
      const name = person.name;
      const pat = namePattern(name);
      if (data) {
        for (const [src, s] of Object.entries(data.sources || {})) {
          for (const [k, v] of Object.entries(s.alsoTeach || {})) {
            if (k !== '_about' && typeof v === 'string' && pat.test(v)) {
              throw new Refusal(`${name}: data/city-pages.json sources["${src}"].alsoTeach.${k} names them ("${v}"). Rewording who else teaches is a copy decision; edit it by hand.`);
            }
          }
        }
      }
      const files = new Set();
      const edit = (file, fn) => {
        const p = path.join(root, file);
        if (!fs.existsSync(p)) return 0;
        const before = fs.readFileSync(p, 'utf8');
        const { html, removed } = fn(before);
        if (removed && html !== before) { fs.writeFileSync(p, html); files.add(file); }
        return removed;
      };
      edit('instructors.html', (h) => removeCards(h, 'div', 'instructor-card', 'instructor-name', name));
      for (const f of htmlFiles) edit(f, (h) => removePersons(h, name));
      edit('index.html', (h) => {
        const r = removeCards(h, 'div', 'team-card', 'team-name', name);
        if (r.removed && !elementsWithClass(r.html, 'div', 'team-card').length) {
          throw new Refusal(`${name}: taking them off would leave the homepage "Meet the Team" grid empty.`);
        }
        return r;
      });
      const lostSection = [];
      if (data) {
        for (const f of htmlFiles) {
          if (generated.has(f)) continue;
          if (edit(f, (h) => removeTeacherSections(h, name, today))) lostSection.push(f);
        }
        if (lostSection.length) {
          let changed = false;
          for (const s of Object.values(data.sources || {})) {
            for (const [city, feat] of Object.entries(s.featured || {})) {
              if (city === '_about' || !feat || !lostSection.includes(feat.from)) continue;
              s.featured[city] = { none: `${name} left (roster departed ${person.departed || today}); ${feat.from} lost their teacher section on ${today} (scripts/remove-departed.mjs). Feature another teacher only from their own bio.` };
              changed = true;
            }
          }
          if (changed) { fs.writeFileSync(dataPath, `${JSON.stringify(data, null, 2)}\n`); files.add('data/city-pages.json'); }
        }
      }
      if (files.size) result.push({ name, departed: person.departed || null, files: [...files].sort() });
    }
    if (data && result.length) {
      try {
        execFileSync(process.execPath, [path.join(root, 'scripts', 'build-city-pages.mjs')], { cwd: root, stdio: 'pipe' });
      } catch (e) {
        throw new Refusal(`the city-page build failed after the removal: ${String(e.stderr || e.message).trim()}`);
      }
      for (const f of fs.readdirSync(root).filter((x) => x.endsWith('.html'))) {
        const p = path.join(root, f);
        if (snapshot.has(p) && snapshot.get(p) !== fs.readFileSync(p, 'utf8')) {
          for (const r of result) if (!r.files.includes(f) && generated.has(f)) r.files.push(f);
        }
      }
    }
    const left = [];
    for (const person of people) {
      const pat = namePattern(person.name);
      for (const f of fs.readdirSync(root).filter((x) => x.endsWith('.html')).sort()) {
        const text = checkedText(fs.readFileSync(path.join(root, f), 'utf8'));
        const m = text.match(pat);
        if (m) left.push(`${person.name} is still in ${f}: "...${text.slice(Math.max(0, m.index - 60), m.index + m[0].length + 60).replace(/\s+/g, ' ')}..."`);
      }
    }
    if (left.length) throw new Refusal(`a departed name is still on a page this script does not know how to edit:\n  ${left.join('\n  ')}`);
  } catch (e) {
    restore();
    throw e;
  }
  for (const r of result) log(`removed ${r.name}: ${r.files.join(', ')}`);
  return result;
}

async function rosterPeople() {
  const url = process.env.ROSTER_URL; const key = process.env.ROSTER_KEY;
  if (!url || !key) throw new Error('no names given and ROSTER_URL / ROSTER_KEY are not both set');
  const res = await fetch(`${url.replace(/\/$/, '')}/api/roster/departed`, { headers: { 'X-Roster-Key': key } });
  if (!res.ok) throw new Error(`the roster answered ${res.status}`);
  const body = await res.json();
  if (!Array.isArray(body.departed)) throw new Error('the roster answer has no "departed" list');
  return body.departed.filter((p) => p && typeof p.name === 'string' && p.name.trim().split(/\s+/).length >= 2);
}

async function main(argv) {
  const opt = (flag) => { const i = argv.indexOf(flag); if (i < 0) return null; const v = argv[i + 1]; argv.splice(i, 2); return v; };
  const root = path.resolve(opt('--root') || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
  const summary = opt('--summary');
  let people;
  try {
    people = argv.length ? argv.map((name) => ({ name, departed: null })) : await rosterPeople();
  } catch (e) {
    console.error(`remove-departed: could not read the roster: ${e.message}`);
    return 1;
  }
  let result;
  try {
    result = removeDeparted(root, people, { log: (m) => console.log(m) });
  } catch (e) {
    if (e instanceof Refusal) { console.error(`remove-departed: REFUSED, nothing changed. ${e.message}`); return 2; }
    throw e;
  }
  if (summary) fs.writeFileSync(summary, JSON.stringify({ checked: people.map((p) => p.name), removed: result }, null, 2));
  if (!result.length) console.log(`remove-departed: nothing to do (${people.length} departed, none on this site)`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
