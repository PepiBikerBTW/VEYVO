// Store listings (docs/store) and the GitHub Pages site (site/): length limits, required notices,
// store-policy wording, and the rule that the public contact email appears only where the owner approved it.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const STORE = path.join(ROOT, 'docs', 'store');
const SITE = path.join(ROOT, 'site');
const counter = require(path.join(STORE, 'count-chars.cjs'));

const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const fields = rel => Object.fromEntries(counter.fieldsOf(read(rel)).map(f => [f.id, f.text]));

const PLAY = ['docs/store/play-listing.cs.md', 'docs/store/play-listing.en.md'];
const APPSTORE = ['docs/store/appstore-listing.cs.md', 'docs/store/appstore-listing.en.md'];
const DISCLAIMER = {
  cs: 'VEYVO není zdravotnický prostředek a nediagnostikuje, neléčí, nevyléčí ani nepředchází žádnému onemocnění.',
  en: 'VEYVO is not a medical device and does not diagnose, treat, cure, or prevent any medical condition.'
};
const CONSULT = { cs: 'poraď s lékařem', en: 'Consult a healthcare professional' };
const langOf = rel => (rel.includes('.cs.') ? 'cs' : 'en');
// Built from parts so this file does not count as a place the address is published.
const CONTACT = ['pepik.kozisek', 'seznam.cz'].join('@');

test('every store text field is within its limit and not empty', () => {
  const rows = counter.check();
  assert.ok(rows.length >= 20, 'expected all listing fields, got ' + rows.length);
  const bad = rows.filter(r => !r.ok).map(r => r.file + ' ' + r.id + ' ' + r.used + '/' + r.max);
  assert.deepEqual(bad, [], counter.table(rows));
});

test('each listing has the fields its store requires', () => {
  for (const rel of PLAY) assert.deepEqual(Object.keys(fields(rel)).sort(), ['full', 'name', 'release-notes', 'short'], rel);
  for (const rel of APPSTORE) {
    assert.deepEqual(Object.keys(fields(rel)).sort(), ['description', 'keywords', 'name', 'promo', 'subtitle', 'whats-new'], rel);
  }
  assert.ok(fields('docs/store/declarations.md')['app-review-notes'], 'App Review note');
});

test('full descriptions carry the health notice (Play Health policy, App Store 1.4.1)', () => {
  for (const [rel, key] of PLAY.map(r => [r, 'full']).concat(APPSTORE.map(r => [r, 'description']))) {
    const text = fields(rel)[key], lang = langOf(rel);
    assert.ok(text.includes(DISCLAIMER[lang]), rel + ': medical device notice');
    assert.ok(text.includes(CONSULT[lang]), rel + ': consult a professional');
  }
});

test('store texts name only what the store build does', () => {
  // Play build: no Strava, no updater, no Health Connect yet. App Store build: no other platforms (2.3.10).
  const PLAY_BANNED = /\b(Strava|Windows|GitHub|APK|Health Connect|App Store|iOS)\b/i;
  const APPLE_BANNED = /\b(Strava|Windows|GitHub|APK|Android|Google|Play Store|Pixel)\b/i;
  // URLs are left out: the privacy policy itself lives on pepibikerbtw.github.io.
  const words = text => text.replace(/https?:\/\/\S+/g, '');
  for (const rel of PLAY) for (const [id, text] of Object.entries(fields(rel))) assert.doesNotMatch(words(text), PLAY_BANNED, rel + ' ' + id);
  for (const rel of APPSTORE) for (const [id, text] of Object.entries(fields(rel))) assert.doesNotMatch(words(text), APPLE_BANNED, rel + ' ' + id);
  assert.doesNotMatch(words(fields('docs/store/declarations.md')['app-review-notes']), APPLE_BANNED, 'App Review note');
  for (const rel of PLAY.concat(APPSTORE)) {
    for (const [id, text] of Object.entries(fields(rel))) assert.doesNotMatch(text, /\{\{|\}\}/, rel + ' ' + id + ': unfilled placeholder');
  }
});

test('the iOS release guide has no unfilled owner placeholders', () => {
  assert.doesNotMatch(read('docs/ios-release.md'), /\{\{(CONTACT_EMAIL|PUBLISHER_NAME|EFFECTIVE_DATE)\}\}/);
});

test('App Store keywords: comma list, no spaces around commas, no trademarks, no words from name or subtitle', () => {
  for (const rel of APPSTORE) {
    const f = fields(rel);
    const words = f.keywords.split(',');
    assert.ok(words.every(w => w.length && w === w.trim()), rel + ': spaces around commas');
    assert.equal(new Set(words).size, words.length, rel + ': duplicate keyword');
    assert.doesNotMatch(f.keywords, /garmin|apple|watch|strava|coros|suunto|zwift|intervals\.icu|veyvo/i, rel + ': trademark or app name');
    const titleWords = new Set((f.name + ' ' + f.subtitle).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 2));
    for (const w of words.join(' ').toLowerCase().split(/\s+/)) assert.ok(!titleWords.has(w), rel + ': "' + w + '" is already in the name or subtitle');
  }
});

// ---------------------------------------------------------------- site/
const PAGES = ['index.html', 'privacy/index.html', 'support/index.html', 'account-deletion/index.html'];

test('site pages: health notice in every footer, no placeholders, nothing from other hosts', () => {
  for (const page of PAGES) {
    const html = fs.readFileSync(path.join(SITE, page), 'utf8');
    const foot = html.slice(html.indexOf('<footer'));
    assert.ok(foot.includes('VEYVO není zdravotnický prostředek'), page + ': Czech health notice in the footer');
    assert.ok(foot.includes('VEYVO is not a medical device'), page + ': English health notice in the footer');
    assert.ok(foot.includes('Josef Kožíšek'), page + ': publisher in the footer');
    assert.doesNotMatch(html, /\{\{|\}\}/, page + ': unfilled placeholder');
    assert.doesNotMatch(html, /<(script|link)\b[^>]*\b(src|href)="(https?:)?\/\//i, page + ': external script or stylesheet');
  }
  const css = fs.readFileSync(path.join(SITE, 'site.css'), 'utf8');
  assert.doesNotMatch(css, /url\((['"]?)(https?:)?\/\//, 'site.css loads nothing from other hosts');
  for (const m of css.matchAll(/url\('([^']+)'\)/g)) assert.ok(fs.existsSync(path.join(SITE, m[1])), 'font file ' + m[1]);
  assert.doesNotMatch(css, /border-radius:\s*(\d{3,}|[2-9]\d|1[1-9])px/, 'radius <= 10 px (no pills)');
  assert.match(css, /prefers-reduced-motion: reduce/, 'reduced motion');
  assert.match(css, /prefers-color-scheme: light/, 'light theme');
});

test('site pages: every local link and image exists', () => {
  for (const page of PAGES) {
    const html = fs.readFileSync(path.join(SITE, page), 'utf8');
    const dir = path.dirname(path.join(SITE, page));
    for (const m of html.matchAll(/\b(?:href|src)="([^"#:]+)(?:#[^"]*)?"/g)) {
      const target = path.resolve(dir, m[1]);
      const file = m[1].endsWith('/') ? path.join(target, 'index.html') : target;
      assert.ok(fs.existsSync(file), page + ' links to missing ' + m[1]);
    }
  }
});

test('privacy policy: the URL the app opens, publisher, contact, effective date, required sections', () => {
  const settings = read('src/ui/settings.js');
  const url = /const PRIVACY_URL = '([^']+)'/.exec(settings)[1];
  assert.equal(url, 'https://pepibikerbtw.github.io/VEYVO/privacy/');
  const html = fs.readFileSync(path.join(SITE, 'privacy', 'index.html'), 'utf8');
  assert.ok(html.includes('id="cs"') && html.includes('id="en"'), 'both languages with anchors');
  assert.ok(html.includes('Josef Kožíšek') && html.includes('mailto:' + CONTACT), 'publisher and contact');
  assert.ok(html.includes('1.&nbsp;prosince 2026') && html.includes('1 December 2026'), 'effective date');
  // the version a new account is created with
  assert.ok(html.split('2026-12').length === 3 && /PRIVACY_VERSION = '2026-12'/.test(read('src/core/account.js')), 'policy version');
  for (const word of ['intervals.icu', 'Strava', 'Apple Health', 'Smazat všechna data', 'Delete all data', '18+', 'GDPR']) {
    assert.ok(html.includes(word), 'privacy policy mentions ' + word);
  }
});

// 0.6.0: the generated plan, the health questions and what may leave the device.
const plain = html => html.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
const siteParts = () => {
  const html = fs.readFileSync(path.join(SITE, 'privacy', 'index.html'), 'utf8');
  return { cs: plain(html.slice(html.indexOf('id="cs"'), html.indexOf('id="en"'))), en: plain(html.slice(html.indexOf('id="en"'), html.indexOf('<footer'))) };
};

test('privacy policy names every kind of data the 0.6 state stores, in both languages', () => {
  const need = {
    cs: ['datum závodu', 'rok narození', 'maximální tep', 'jak ti běh šel', 'dokončený', 'bolest (místo a síla)', 'náročnost trati', 'naplno',
      'nemoc, bolest, jak se cítíš zotavený a ranní tep', 'vygenerovaný plán', 'historii ukončených plánů', 'kolik km týdně běháš', 'zranění',
      'srdeční onemocnění', 'bolest na hrudi', 'omdlení', 'kostmi, klouby', 'omezení od lékaře', 'těhotenství', 'nedávná nemoc',
      'odhad kondice', 'odhady závodních časů uložené před závodem'],
    en: ['race date', 'year of birth', 'maximum heart rate', 'how the run felt', 'completed', 'pain (place and level)', 'how hard the course was', 'all-out effort',
      'illness, pain, how recovered you feel and your morning heart rate', 'generated plan', 'history of ended plans', 'how many km a week', 'injury',
      'heart condition', 'chest pain', 'fainting', 'bone, joint', 'limits set by a doctor', 'pregnancy', 'recent illness',
      'fitness estimate', 'race time predictions saved before a race']
  };
  const parts = siteParts();
  for (const lang of ['cs', 'en']) for (const word of need[lang]) assert.ok(parts[lang].includes(word), lang + ': ' + word);
});

test('privacy policy: what is sent, system backups and deletion', () => {
  const { cs, en } = siteParts();
  assert.ok(cs.includes('Bez účtu je VEYVO nikam neposílá') && en.includes('Without an account VEYVO does not send them anywhere'), 'health data is not sent without an account');
  assert.ok(cs.includes('Tepové limity spočítané z běhů z Apple Health VEYVO neposílá') &&
    en.includes('VEYVO does not send heart-rate limits calculated from Apple Health runs'), 'Health-derived limits');
  assert.ok(cs.includes('název, popis tréninku, kroky, cílová tempa') && en.includes('its date, name, description, steps, target paces'), 'what intervals.icu receives');
  assert.ok(cs.includes('zahrnout data aplikací včetně VEYVO do této zálohy, tedy i zdravotní odpovědi') &&
    en.includes("VEYVO's too, in that backup, including your health answers"), 'system backups');
  assert.ok(cs.includes('smaže běhy, regeneraci, plán a jeho historii, zdravotní odpovědi') && en.includes('the plan and its history, health answers'), 'Delete all data');
  assert.ok(cs.includes('odstraní i kopie ze změny formátu dat') && cs.includes('Automatické zálohy a bezpečnostní kopie mohou smazané údaje') && en.includes('also removes the copies from a data format change') && en.includes('Automatic backups and safety copies can still hold deleted data'), 'copies');
  // The backup rules the policy describes (the API key stays out of the Android cloud backup).
  assert.match(read('mobile/android/app/src/main/AndroidManifest.xml'), /allowBackup="true"/);
  assert.match(read('mobile/android/app/src/main/res/xml/data_extraction_rules.xml'), /<exclude domain="sharedpref" path="CapacitorStorage\.xml"/);
  assert.match(read('mobile/android/app/src/main/res/xml/backup_rules.xml'), /<exclude domain="sharedpref" path="CapacitorStorage\.xml"/);
});

test('no page or listing says that everything stays on the device, or takes paces from the goal time', () => {
  const texts = PAGES.map(p => ['site/' + p, plain(fs.readFileSync(path.join(SITE, p), 'utf8'))]);
  for (const rel of PLAY.concat(APPSTORE)) for (const [id, text] of Object.entries(fields(rel))) texts.push([rel + ' ' + id, text]);
  texts.push(['App Review note', fields('docs/store/declarations.md')['app-review-notes']]);
  const banned = [
    /všechno (zůstává|je) (jen )?v/i, /everything stays on/i, /data zůstávají v/i, /data stays on (the|your)/i, /never leaves the device/i,
    /tempa vycházejí z tvého nejlepšího běhu/i, /paces (based on|come from) your best 5 km/i
  ];
  for (const [where, text] of texts) for (const re of banned) assert.doesNotMatch(text, re, where);
});

test('listings describe the generated plan modestly: source of paces, ranges, general guidance', () => {
  for (const [rel, key] of PLAY.map(r => [r, 'full']).concat(APPSTORE.map(r => [r, 'description']))) {
    const text = fields(rel)[key];
    const need = langOf(rel) === 'cs'
      ? ['ze závodu nebo testu, ne z cílového času', 'jako rozpětí, ne jako slib', 'zdravotní otázky', 'výsledek nezaručují', 'střídáním běhu a chůze']
      : ['come from a race or a test, not from your target time', 'as a range, not a promise', 'health questions', 'promise no result', 'run-walk'];
    for (const word of need) assert.ok(text.includes(word), rel + ': ' + word);
    assert.doesNotMatch(text, /prevents? injur|injury[- ]free|předchází zranění|bez zranění|\bguarantees?\b|zaručeně|diagnostikuje z/i, rel + ': promises');
  }
});

test('declarations cover 0.6: health questions, Medical answers, device status, intervals.icu content', () => {
  const text = read('docs/store/declarations.md');
  assert.doesNotMatch(text, /VEYVO 0\.4/);
  for (const word of ['VEYVO 0.7.0', 'Why "Medical" stays No', 'Regulated medical device status', 'caffeine', 'Heart-rate limits derived from Apple Health runs are not sent', 'Health info']) {
    assert.ok(text.includes(word), word);
  }
  const note = fields('docs/store/declarations.md')['app-review-notes'];
  for (const word of ['Plan setup', 'health questions', 'not a diagnosis', 'ranges']) assert.ok(note.includes(word), 'App Review note: ' + word);
});

test('account (0.7): the policy, the deletion page and the declarations say what the server stores', () => {
  const { cs, en } = siteParts();
  const need = {
    cs: ['e-mail jako přihlašovací jméno', 'Nic se na něj neposílá a neověřuje se', 'hash klíče odvozeného z hesla', 'dvakrát zamčený', 'hash přihlašovacího tokenu, název zařízení', 'poslední 3 verze a poslední verzi z každého z posledních 14 dnů, kdy se zálohovalo', 'záznam o tvém výslovném souhlasu', 'přímém přenosu ze starého telefonu', 'před sloučením se zálohou z jiného zařízení',
      'verzi těchto zásad', 'jen v paměti k omezení počtu pokusů', 'druhou kopii', 'Cloudflare spojení dešifruje', 'Zálohu přečíst neumí', 'výslovným souhlasem', 'čl. 9 odst. 2 písm. a', 'Odvoláš ho kdykoli smazáním účtu',
      'přibližně do 8 dnů', '30 dní nikdo nepoužil', 'Nikdy se nepoužívají k reklamě', '18+', 'uhodnout slabé heslo'],
    en: ['your email as a sign-in name', 'Nothing is sent to it and it is not verified', 'a hash of a key derived from your password', 'locked twice', 'a hash of the sign-in token, the device name', 'the newest 3 versions and the newest version of each of the last 14 days on which a backup was made', 'a record of your explicit consent', 'direct transfer from an old phone', "before another device's backup is merged in",
      'the version of this policy', 'only in memory, to limit the number of attempts', 'second copy', 'Cloudflare decrypts the connection', 'It cannot read the backup', 'explicit consent', 'Article 9(2)(a)', 'You withdraw it at any time by deleting the account',
      'within about 8 days', 'nobody used for 30 days', 'never used for advertising', '18+', 'guess a weak password']
  };
  for (const [lang, part] of [['cs', cs], ['en', en]]) for (const word of need[lang]) assert.ok(part.includes(word), lang + ': ' + word);
  const page = fs.readFileSync(path.join(SITE, 'account-deletion', 'index.html'), 'utf8');
  assert.doesNotMatch(plain(page), /nejpozději po 14 dnech|after 14 days at the latest/, 'versions have no time limit');
  for (const word of ['id="cs"', 'id="en"', 'Smazat účet', 'Delete account', 'SMAZAT', 'DELETE', 'mailto:' + CONTACT, 'VEYVO', 'Josef Kožíšek', '8 dnů', '8 days']) assert.ok(page.includes(word), 'deletion page: ' + word);
  const decl = read('docs/store/declarations.md');
  for (const word of ['account-deletion/', 'Email Address', 'Username and password', 'Email address', 'never into the repository', 'end-to-end encrypted']) assert.ok(decl.includes(word), 'declarations: ' + word);
  // nothing still says that there is no account, no cloud or no server
  const texts = PAGES.map(p => ['site/' + p, plain(fs.readFileSync(path.join(SITE, p), 'utf8'))]).concat([['declarations', decl], ['README', read('README.md')], ['ios-release', read('docs/ios-release.md')]]);
  for (const rel of PLAY.concat(APPSTORE)) for (const [id, text] of Object.entries(fields(rel))) texts.push([rel + ' ' + id, text]);
  const banned = [/nemá (registraci|účet|cloud|žádný (cloud|server|účet))/i, /vývojář nemá server/i, /bez účtu a bez (reklam|cloudu)/i, /has no (account|server|cloud|sign-up)/i, /no account and no (cloud|ads|sign-in)/i, /runs no server/i, /Data Not Collected/i, /^no account,/im, /nikam neposílá\.(?! )/i];
  for (const [where, text] of texts) for (const re of banned) assert.doesNotMatch(text, re, where);
});

test('the public contact email appears only in the privacy policy, the support page, the store listings and the iOS release guide', () => {
  const allowed = new Set([
    'site/privacy/index.html', 'site/support/index.html', 'site/account-deletion/index.html',
    'docs/store/play-listing.cs.md', 'docs/store/play-listing.en.md',
    'docs/store/appstore-listing.cs.md', 'docs/store/appstore-listing.en.md',
    'docs/ios-release.md' // App Review contact and TestFlight feedback address
  ]);
  const found = [];
  const walk = rel => {
    const full = path.join(ROOT, rel);
    if (!fs.existsSync(full)) return;
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(full)) {
        if (name === 'node_modules' || name === 'build' || name === '.gradle' || name === 'Pods') continue;
        walk(path.join(rel, name));
      }
    } else if (/\.(html|css|js|cjs|mjs|md|json|yml|yaml|txt|plist|strings|xml|gradle|swift)$/.test(rel) && st.size < 2e6) {
      if (fs.readFileSync(full, 'utf8').includes(CONTACT)) found.push(rel.split(path.sep).join('/'));
    }
  };
  for (const rel of ['site', 'docs', 'src', 'electron', 'tests', '.github', 'assets', 'mobile/scripts', 'mobile/ios/App/App', 'README.md', 'AGENTS.md', 'package.json']) walk(rel);
  assert.deepEqual(found.filter(f => !allowed.has(f)), [], 'email outside the approved places');
  for (const must of ['site/privacy/index.html', 'site/support/index.html', 'docs/store/play-listing.cs.md', 'docs/store/play-listing.en.md', 'docs/ios-release.md']) {
    assert.ok(found.includes(must), 'contact email missing in ' + must);
  }
});
