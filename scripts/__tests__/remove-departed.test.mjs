// node --test scripts/__tests__/remove-departed.test.mjs
//
// scripts/remove-departed.mjs runs with no review step (Jonny 2026-12-10, "Auto-remove from sites"),
// so what it must never do is pinned here: pull a colleague whose name merely starts the same way,
// pull a current instructor who shares a departed name, leave half an edit behind, let one stuck
// person block everyone else, touch a family's review quote, guess at a sentence about who else
// teaches, or write a reason into this public repo. Every case builds its own site in a temp dir, so
// rewording a real page never turns the daily Action red; the repo's own files are never read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { removeDeparted, normName, laToday } from '../remove-departed.mjs';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'remove-departed.mjs');

const card = (name) => `    <div class="instructor-card">
      <div class="instructor-photo">
        <picture>
          <img src="brand_assets/instructors/${encodeURIComponent(name)}.jpg" alt="${name}" />
        </picture>
      </div>
      <h2 class="instructor-name">${name}</h2>
      <div class="instructor-instruments"><span class="instrument-tag">Guitar</span></div>
      <p class="instructor-bio">A guitar teacher.</p>
    </div>
`;
const person = (name, last) => `  {
    "@context": "https://schema.org",
    "@type": "Person",
    "name": "${name.replace(/&#39;/g, "'")}",
    "worksFor": { "@type": "MusicSchool", "name": "Mountain City Music Co." },
    "knowsAbout": ["Guitar", "Bass"]
  }${last ? '' : ','}
`;
const team = (name) => `      <div class="team-card">
        <div class="team-photo"><img src="brand_assets/instructors/${encodeURIComponent(name)}.jpg" alt="${name}" /></div>
        <div class="team-name">${name}</div>
        <div class="team-instruments">Guitar</div>
      </div>
`;

function site(names, { review = '', extra = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-'));
  fs.writeFileSync(path.join(root, 'instructors.html'), `<html><head>
<script type="application/ld+json">
[
${names.map((n, i) => person(n, i === names.length - 1)).join('')}]
</script>
</head><body>
  <div class="instructor-grid">

${names.map(card).join('\n')}
  </div>
</body></html>
`);
  fs.writeFileSync(path.join(root, 'index.html'), `<html><body>
    <div class="team-grid">
${names.map(team).join('')}    </div>
    <div class="tcard"><p class="tcard-quote">"${review}"</p></div>
</body></html>
`);
  for (const [f, s] of Object.entries(extra)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), s);
  }
  return root;
}
const read = (root, f) => fs.readFileSync(path.join(root, f), 'utf8');
const ldNames = (html) => JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]).map((p) => p.name);
const teamNames = (html) => [...html.matchAll(/team-name">([^<]*)</g)].map((m) => m[1]);
const snapshot = (root) => Object.fromEntries(fs.readdirSync(root, { recursive: true })
  .filter((f) => fs.statSync(path.join(root, f)).isFile()).map((f) => [f, read(root, f)]));
const P = (name, ...site_names) => ({ name, site_names });

test('a card, a Person and a team card come off; the neighbours and the JSON stay intact', () => {
  const root = site(['Ann Able', 'Bo Bell', 'Cy Cole']);
  const out = removeDeparted(root, [P('Bo Bell')], { today: '2026-12-10' });
  assert.deepEqual(out, { removed: [{ name: 'Bo Bell', files: ['index.html', 'instructors.html'] }], refused: [] });
  const ins = read(root, 'instructors.html');
  assert.deepEqual(ldNames(ins), ['Ann Able', 'Cy Cole']);
  assert.equal((ins.match(/class="instructor-card"/g) || []).length, 2);
  assert.ok(!/Bo Bell|Bo%20Bell/.test(ins));
  assert.ok(!/\n\n\n/.test(ins), 'no extra blank lines where the card was');
  assert.deepEqual(teamNames(read(root, 'index.html')), ['Ann Able', 'Cy Cole']);
});

test('a colleague whose name merely starts the same way survives (Rayna/Ray, Christina/Christopher, Gio/Giovanni)', () => {
  const root = site(['Ray Valdez', 'Christopher Salinas', 'Giovanni Raimondo', 'Arthur Choudhry']);
  const before = snapshot(root);
  const out = removeDeparted(root, [P('Rayna Valdez'), P('Christina Salinas'), P('Gio Raimondo'), P('Arthur Chou'), P('Raymond Valdez')]);
  assert.deepEqual(out, { removed: [], refused: [] });
  assert.deepEqual(snapshot(root), before);
});

test('the roster\'s site_names reach the name the site shows, and only that one', () => {
  const root = site(['Ann Able', 'Ray Valdez']);
  const out = removeDeparted(root, [P('Raymond Valdez', 'Ray Valdez')]);
  assert.deepEqual(out.removed.map((r) => r.name), ['Raymond Valdez']);
  assert.deepEqual(ldNames(read(root, 'instructors.html')), ['Ann Able'], 'the last Person in the array too');
  assert.deepEqual(teamNames(read(root, 'index.html')), ['Ann Able']);
});

test('a departed name shared with a current instructor is refused and nothing is touched', () => {
  const root = site(['Ann Able', 'Ray Valdez']);
  const before = snapshot(root);
  const out = removeDeparted(root, [P('Ray Valdez')], { current: [P('Raymond Valdez', 'Ray Valdez')] });
  assert.deepEqual(out.removed, []);
  assert.match(out.refused[0].reason, /current instructor\(s\) Raymond Valdez/);
  assert.deepEqual(snapshot(root), before);
});

test('3+ word names, suffixes, accents and HTML entities match exactly', () => {
  const root = site(['Ann Able', 'Juan Carlos Perez', 'Robert Smith Jr.', 'Ra&uacute;l Ortiz', 'Sean O&#39;Brien']);
  const out = removeDeparted(root, [P('Juan Carlos Pérez'), P('Robert Smith Jr.'), P('Raúl Ortiz'), P("Sean O'Brien")]);
  assert.deepEqual(out.refused, []);
  assert.deepEqual(out.removed.map((r) => r.name), ['Juan Carlos Pérez', 'Robert Smith Jr.', 'Raúl Ortiz', "Sean O'Brien"]);
  assert.deepEqual(teamNames(read(root, 'index.html')), ['Ann Able']);
  assert.deepEqual(ldNames(read(root, 'instructors.html')), ['Ann Able']);
  assert.equal(normName("O&#x27;BRIEN"), "o'brien");
});

test('someone already gone is a no-op, so the daily run can repeat', () => {
  const root = site(['Ann Able', 'Cy Cole']);
  const before = snapshot(root);
  assert.deepEqual(removeDeparted(root, [P('Bo Bell')]), { removed: [], refused: [] });
  assert.deepEqual(snapshot(root), before);
});

test('a family\'s review quote that names them stays word for word', () => {
  const root = site(['Ann Able', 'Bo Bell'], { review: 'Bo Bell changed my son\'s life' });
  removeDeparted(root, [P('Bo Bell')]);
  assert.ok(read(root, 'index.html').includes('"Bo Bell changed my son\'s life"'));
});

test('one stuck person is refused and put back; everyone else still comes off', () => {
  const root = site(['Ann Able', 'Bo Bell', 'Cy Cole'], { extra: { 'about.html': '<p>Ask for Bo Bell, our drum lead.</p>' } });
  const out = removeDeparted(root, [P('Bo Bell'), P('Cy Cole')]);
  assert.deepEqual(out.removed, [{ name: 'Cy Cole', files: ['index.html', 'instructors.html'] }]);
  assert.equal(out.refused[0].name, 'Bo Bell');
  assert.match(out.refused[0].reason, /still in about\.html/);
  assert.deepEqual(teamNames(read(root, 'index.html')), ['Ann Able', 'Bo Bell']);
  assert.deepEqual(ldNames(read(root, 'instructors.html')), ['Ann Able', 'Bo Bell']);
});

test('an empty homepage grid is refused', () => {
  const root = site(['Bo Bell']);
  const before = snapshot(root);
  const out = removeDeparted(root, [P('Bo Bell')]);
  assert.match(out.refused[0].reason, /empty/);
  assert.deepEqual(snapshot(root), before);
});

test('the date stamp is Los Angeles time', () => {
  assert.equal(laToday(new Date('2026-12-11T03:00:00Z')), '2026-12-10');
  assert.equal(laToday(new Date('2026-12-11T09:00:00Z')), '2026-12-11');
});

// A Music & Mastery shaped site: region pages with teacher sections, generated city pages, and a stub
// build that copies the region page per city the way the real one does for `none` and `from` cities.
const STUB_BUILD = `import fs from 'node:fs';
const D = JSON.parse(fs.readFileSync('data/city-pages.json', 'utf8'));
for (const p of D.pages) {
  const [src] = Object.entries(D.sources).find(([, s]) => s.instrument === p.instrument);
  let h = fs.readFileSync(src, 'utf8');
  const feat = (D.sources[src].featured || {})[p.city];
  if (feat && feat.none) h = h.replace(/\\n?<section class="teacher">[\\s\\S]*?<\\/section>/, '');
  else if (feat && feat.from) {
    const block = (fs.readFileSync(feat.from, 'utf8').match(/<section class="teacher">[\\s\\S]*?<\\/section>/) || [])[0];
    if (!block) { console.error('rule "featured teacher": ' + feat.from + ' has no teacher section'); process.exit(1); }
    h = h.replace(/<section class="teacher">[\\s\\S]*?<\\/section>/, block);
  }
  fs.writeFileSync(p.instrument + '-lessons-' + D.cities[p.city].slug + '.html', h.replace('<head>', '<head><!-- GENERATED -->'));
}
`;
const region = (who) => `<html><head><style>
    /* MEET THE TEACHER (2026-10-19). Every fact here is copied from the bio. */
    .teacher { padding: 80px; }
</style></head><body>
<h1>Lessons</h1>
<section class="teacher">
  <h2>Meet ${who}</h2>
  <p class="teacher-lede">A teacher who comes to homes in Irvine.</p>
</section>
<footer>x</footer>
</body></html>
`;
const DATA = {
  cities: { Irvine: { slug: 'irvine' }, Tustin: { slug: 'tustin' } },
  sources: {
    'piano-lessons-orange-county.html': { instrument: 'piano' },
    'guitar-lessons-orange-county.html': { instrument: 'guitar', featured: { Tustin: { from: 'piano-lessons-orange-county.html' } } },
  },
  pages: [{ city: 'Irvine', instrument: 'piano' }, { city: 'Tustin', instrument: 'guitar' }],
};
function mmSite(data, names = ['Ann Able', 'Bo Bell', 'Cy Cole']) {
  const root = site(names, {
    extra: {
      'piano-lessons-orange-county.html': region('Bo Bell'),
      'guitar-lessons-orange-county.html': region('Ann Able'),
      'data/city-pages.json': `${JSON.stringify(data, null, 2)}\n`,
      'scripts/build-city-pages.mjs': STUB_BUILD,
    },
  });
  execFileSync(process.execPath, ['scripts/build-city-pages.mjs'], { cwd: root });
  return root;
}

test('a landing-page section comes off, a city featuring it gets none, the city pages rebuild, the wording is neutral', () => {
  const root = mmSite(DATA);
  const before = snapshot(root);
  const out = removeDeparted(root, [P('Bo Bell')], { today: '2026-12-10' });
  assert.deepEqual(out.removed[0].files, ['data/city-pages.json', 'guitar-lessons-tustin.html', 'index.html',
    'instructors.html', 'piano-lessons-irvine.html', 'piano-lessons-orange-county.html']);
  const reg = read(root, 'piano-lessons-orange-county.html');
  assert.ok(!reg.includes('<section class="teacher">'));
  assert.match(reg, /2026-12-10: teacher section off this page per the roster \(scripts\/remove-departed\.mjs\)\. \*\//);
  assert.ok(!read(root, 'piano-lessons-irvine.html').includes('Meet Bo Bell'));
  assert.ok(!read(root, 'guitar-lessons-tustin.html').includes('Meet '), 'Tustin guitar featured Bo: now no section');
  assert.ok(read(root, 'guitar-lessons-orange-county.html').includes('Meet Ann Able'), 'the other teacher stays');
  const none = JSON.parse(read(root, 'data/city-pages.json')).sources['guitar-lessons-orange-county.html'].featured.Tustin.none;
  assert.match(none, /^Off the site per roster, 2026-12-10:/);
  const changed = Object.entries(snapshot(root)).filter(([f, s]) => before[f] !== s).map(([, s]) => s).join('');
  assert.ok(!/\bleft\b|retir|terminat|fired|quit|—/i.test(changed), 'no reasons and no em dash in what changed');
});

test('an alsoTeach line naming one person refuses only that person; the next one still comes off', () => {
  const data = structuredClone(DATA);
  data.sources['piano-lessons-orange-county.html'].alsoTeach = { region: 'Cy Cole also teaches piano in Irvine.', Irvine: 'Cy Cole also teaches piano.' };
  const root = mmSite(data);
  const out = removeDeparted(root, [P('Cy Cole'), P('Bo Bell')], { today: '2026-12-10' });
  assert.deepEqual(out.refused.map((r) => r.name), ['Cy Cole']);
  assert.match(out.refused[0].reason, /alsoTeach/);
  assert.deepEqual(out.removed.map((r) => r.name), ['Bo Bell']);
  assert.deepEqual(teamNames(read(root, 'index.html')), ['Ann Able', 'Cy Cole']);
});

test('a failing city-page build refuses that person and puts every file back', () => {
  const root = mmSite(DATA);
  fs.writeFileSync(path.join(root, 'scripts', 'build-city-pages.mjs'), 'process.exit(1);\n');
  const before = snapshot(root);
  const out = removeDeparted(root, [P('Bo Bell')]);
  assert.match(out.refused[0].reason, /build failed/);
  assert.deepEqual(snapshot(root), before);
});

test('the CLI: 0 with a summary, 2 when anyone was refused (the others still written), 1 with no roster', () => {
  const root = site(['Ann Able', 'Bo Bell', 'Cy Cole'], { extra: { 'about.html': '<p>Ask for Bo Bell.</p>' } });
  const sum = path.join(os.tmpdir(), `rd-sum-${process.pid}.json`);
  execFileSync(process.execPath, [SCRIPT, '--root', root, '--summary', sum, 'Ann Able']);
  assert.deepEqual(JSON.parse(fs.readFileSync(sum, 'utf8')).removed.map((r) => r.name), ['Ann Able']);
  assert.throws(() => execFileSync(process.execPath, [SCRIPT, '--root', root, '--summary', sum, 'Bo Bell', 'Cy Cole'], { stdio: 'pipe' }),
    (e) => e.status === 2);
  const s = JSON.parse(fs.readFileSync(sum, 'utf8'));
  assert.deepEqual([s.removed.map((r) => r.name), s.refused.map((r) => r.name)], [['Cy Cole'], ['Bo Bell']]);
  assert.match(s.date, /^\d{4}-\d{2}-\d{2}$/);
  const env = { ...process.env, ROSTER_URL: '', ROSTER_KEY: '' };
  assert.throws(() => execFileSync(process.execPath, [SCRIPT, '--root', root], { stdio: 'pipe', env }), (e) => e.status === 1);
});
