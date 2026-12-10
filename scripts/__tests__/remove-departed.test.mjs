// node --test scripts/__tests__/remove-departed.test.mjs
//
// scripts/remove-departed.mjs runs with no review step (Jonny 2026-12-10, "Auto-remove from sites"),
// so what it must never do is pinned here: leave half an edit behind, touch a family's review quote,
// guess at a sentence about who else teaches, empty the homepage grid, or break the JSON-LD. Every case
// runs on a copy in a temp dir; the repo's own files are only read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { removeDeparted, Refusal, namePattern, checkedText } from '../remove-departed.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(REPO, 'scripts', 'remove-departed.mjs');

const card = (name, extra = '') => `    <div class="instructor-card"${extra}>
      <div class="instructor-photo">
        <picture>
          <img src="brand_assets/instructors/${name.replace(' ', '%20')}.jpg" alt="${name}" />
        </picture>
      </div>
      <h2 class="instructor-name">${name}</h2>
      <div class="instructor-instruments"><span class="instrument-tag">Guitar</span></div>
      <p class="instructor-bio">${name.split(' ')[0]} teaches guitar.</p>
    </div>
`;
const person = (name, last) => `  {
    "@context": "https://schema.org",
    "@type": "Person",
    "name": "${name}",
    "worksFor": { "@type": "MusicSchool", "name": "Mountain City Music Co." },
    "knowsAbout": ["Guitar", "Bass"]
  }${last ? '' : ','}
`;
const team = (name) => `      <div class="team-card">
        <div class="team-photo"><img src="brand_assets/instructors/${name.replace(' ', '%20')}.jpg" alt="${name}" /></div>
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

${names.map((n) => card(n)).join('\n')}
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
const snapshot = (root) => Object.fromEntries(fs.readdirSync(root, { recursive: true })
  .filter((f) => fs.statSync(path.join(root, f)).isFile()).map((f) => [f, read(root, f)]));

test('a card, a Person and a team card come off; the neighbours and the JSON stay intact', () => {
  const root = site(['Ann Able', 'Bo Bell', 'Cy Cole']);
  const out = removeDeparted(root, [{ name: 'Bo Bell', departed: '2026-12-10' }]);
  assert.deepEqual(out, [{ name: 'Bo Bell', departed: '2026-12-10', files: ['index.html', 'instructors.html'] }]);
  const ins = read(root, 'instructors.html');
  assert.deepEqual(ldNames(ins), ['Ann Able', 'Cy Cole']);
  assert.equal((ins.match(/class="instructor-card"/g) || []).length, 2);
  assert.ok(!/Bo Bell|Bo%20Bell/.test(ins));
  assert.ok(!/\n\n\n/.test(ins), 'no extra blank lines where the card was');
  assert.ok(!read(root, 'index.html').includes('Bo Bell'));
});

test('the last Person in the array and the site short first name ("Ray" for "Raymond")', () => {
  const root = site(['Ann Able', 'Ray Valdez']);
  removeDeparted(root, [{ name: 'Raymond Valdez', departed: '2026-12-01' }]);
  assert.deepEqual(ldNames(read(root, 'instructors.html')), ['Ann Able']);
  assert.ok(!read(root, 'index.html').includes('Valdez'));
});

test('someone already gone is a no-op, so the daily run can repeat', () => {
  const root = site(['Ann Able', 'Cy Cole']);
  const before = snapshot(root);
  assert.deepEqual(removeDeparted(root, [{ name: 'Bo Bell', departed: '2026-12-10' }]), []);
  assert.deepEqual(snapshot(root), before);
});

test('a family\'s review quote that names them stays word for word', () => {
  const root = site(['Ann Able', 'Bo Bell'], { review: 'Bo Bell changed my son\'s life' });
  removeDeparted(root, [{ name: 'Bo Bell', departed: '2026-12-10' }]);
  assert.ok(read(root, 'index.html').includes('"Bo Bell changed my son\'s life"'));
});

test('a name left in prose is refused and every file is put back exactly', () => {
  const root = site(['Ann Able', 'Bo Bell'], { extra: { 'about.html': '<p>Ask for Bo Bell, our drum lead.</p>' } });
  const before = snapshot(root);
  assert.throws(() => removeDeparted(root, [{ name: 'Bo Bell', departed: '2026-12-10' }]),
    (e) => e instanceof Refusal && /still in about\.html/.test(e.message));
  assert.deepEqual(snapshot(root), before);
});

test('an empty homepage grid is refused', () => {
  const root = site(['Bo Bell']);
  const before = snapshot(root);
  assert.throws(() => removeDeparted(root, [{ name: 'Bo Bell' }]), (e) => e instanceof Refusal && /empty/.test(e.message));
  assert.deepEqual(snapshot(root), before);
});

test('comments, CSS and plain scripts do not count as being on the page', () => {
  const html = '<style>/* Meet Bo Bell */</style><script>var x = "Bo Bell";</script><!-- Bo Bell -->'
    + '<script type="application/ld+json">{"@type":"Person","name":"Bo Bell"}</script>';
  const text = checkedText(html);
  assert.equal((text.match(namePattern('Bo Bell', 'gi')) || []).length, 1, 'only the JSON-LD counts');
});

// A Music & Mastery shaped site: region page with a teacher section, generated city pages, a stub build
// that copies the region page per city the way the real one does for a `none` city.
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
<h1>Piano lessons</h1>
<section class="teacher">
  <h2>Meet ${who}</h2>
  <p class="teacher-lede">${who.split(' ')[0]} comes to homes in Irvine.</p>
</section>
<footer>x</footer>
</body></html>
`;
function mmSite(data) {
  const root = site(['Ann Able', 'Bo Bell'], {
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
const DATA = {
  cities: { Irvine: { slug: 'irvine' }, Tustin: { slug: 'tustin' } },
  sources: {
    'piano-lessons-orange-county.html': { instrument: 'piano' },
    'guitar-lessons-orange-county.html': { instrument: 'guitar', featured: { Tustin: { from: 'piano-lessons-orange-county.html' } } },
  },
  pages: [{ city: 'Irvine', instrument: 'piano' }, { city: 'Tustin', instrument: 'guitar' }],
};

test('a landing-page teacher section comes off, a city featuring it gets none, and the city pages rebuild', () => {
  const root = mmSite(DATA);
  const out = removeDeparted(root, [{ name: 'Bo Bell', departed: '2026-12-10' }], { today: '2026-12-10' });
  assert.deepEqual(out[0].files.sort(), ['data/city-pages.json', 'guitar-lessons-tustin.html', 'index.html',
    'instructors.html', 'piano-lessons-irvine.html', 'piano-lessons-orange-county.html'].sort());
  const reg = read(root, 'piano-lessons-orange-county.html');
  assert.ok(!reg.includes('<section class="teacher">'));
  assert.match(reg, /2026-12-10: Bo Bell left, and scripts\/remove-departed\.mjs took their section off this page\. \*\//);
  assert.ok(!read(root, 'piano-lessons-irvine.html').includes('Meet Bo Bell'));
  assert.ok(!read(root, 'guitar-lessons-tustin.html').includes('Meet '), 'Tustin guitar featured Bo: now no section');
  assert.ok(read(root, 'guitar-lessons-orange-county.html').includes('Meet Ann Able'), 'the other teacher stays');
  const d = JSON.parse(read(root, 'data/city-pages.json'));
  assert.match(d.sources['guitar-lessons-orange-county.html'].featured.Tustin.none, /^Bo Bell left \(roster departed 2026-12-10\)/);
  assert.ok(!/—/.test(Object.values(snapshot(root)).join('')), 'no em dash anywhere');
});

test('an alsoTeach line naming them is refused before anything is written', () => {
  const data = structuredClone(DATA);
  data.sources['piano-lessons-orange-county.html'].alsoTeach = { region: 'Bo Bell also teaches piano in Irvine.', Irvine: 'Bo Bell also teaches piano.' };
  const root = mmSite(data);
  const before = snapshot(root);
  assert.throws(() => removeDeparted(root, [{ name: 'Bo Bell' }]), (e) => e instanceof Refusal && /alsoTeach/.test(e.message));
  assert.deepEqual(snapshot(root), before);
});

test('a failing city-page build is refused and every file is put back', () => {
  const root = mmSite(DATA);
  fs.writeFileSync(path.join(root, 'scripts', 'build-city-pages.mjs'), 'process.exit(1);\n');
  const before = snapshot(root);
  assert.throws(() => removeDeparted(root, [{ name: 'Bo Bell' }]), (e) => e instanceof Refusal && /build failed/.test(e.message));
  assert.deepEqual(snapshot(root), before);
});

test('the CLI: exit 0 with a summary, exit 2 on a refusal, exit 1 with no roster', () => {
  const root = site(['Ann Able', 'Bo Bell']);
  const sum = path.join(root, 'summary.json');
  execFileSync(process.execPath, [SCRIPT, '--root', root, '--summary', sum, 'Bo Bell']);
  assert.deepEqual(JSON.parse(fs.readFileSync(sum, 'utf8')).removed.map((r) => r.name), ['Bo Bell']);
  const lone = site(['Bo Bell']);
  assert.throws(() => execFileSync(process.execPath, [SCRIPT, '--root', lone, 'Bo Bell'], { stdio: 'pipe' }), (e) => e.status === 2);
  const env = { ...process.env, ROSTER_URL: '', ROSTER_KEY: '' };
  assert.throws(() => execFileSync(process.execPath, [SCRIPT, '--root', root], { stdio: 'pipe', env }), (e) => e.status === 1);
});

// This repo's real pages, copied: today's departed people are already gone (no-op), and on Music &
// Mastery a teacher named in an alsoTeach line is refused with the copy left byte-identical.
function realCopy() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-real-'));
  for (const f of fs.readdirSync(REPO).filter((x) => x.endsWith('.html'))) fs.copyFileSync(path.join(REPO, f), path.join(root, f));
  for (const f of ['data/city-pages.json', 'scripts/build-city-pages.mjs']) {
    if (fs.existsSync(path.join(REPO, f))) { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.copyFileSync(path.join(REPO, f), path.join(root, f)); }
  }
  return root;
}

test('the real pages: the 2026-12-10 departures are already off, so the run is a no-op', () => {
  const root = realCopy();
  const before = snapshot(root);
  const out = removeDeparted(root, ['Arthur Chou', 'Connor Hernandez', 'Amarissa Vicente'].map((name) => ({ name })));
  assert.deepEqual(out, []);
  assert.deepEqual(snapshot(root), before);
});

test('the real pages: a teacher named in an alsoTeach line is refused untouched', { skip: !fs.existsSync(path.join(REPO, 'data', 'city-pages.json')) }, () => {
  const root = realCopy();
  const before = snapshot(root);
  assert.throws(() => removeDeparted(root, [{ name: 'Jinous Muvahhit' }]), (e) => e instanceof Refusal);
  assert.deepEqual(snapshot(root), before);
});
