// Nastavení + úvodní průvodce: i18n completeness (namespaces 'settings' and 'onboarding') and the
// pure helpers exported as VeyvoUI.settings (target-time parsing, profile patch validation incl. the
// 0.6 goal type / race date / year of birth, goal preview from real runs, backup file names, typed
// wipe confirmation, wipe state, import summary, updater view states, Strava re-sign-in detection,
// and the 0.6 "Plán a zdraví" helpers on the shared v3 fixtures: plan status, "předchozí cíl",
// the regenerate question, health screening validity, hours/singles, data counts, HR sources).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src');
globalThis.VeyvoFormat = require('../src/core/format.js');
globalThis.VeyvoI18n = require('../src/core/i18n.js');
globalThis.VeyvoRuns = require('../src/core/runs-model.js');
globalThis.VeyvoStore = require('../src/core/store.js');
globalThis.VeyvoWorkouts = require('../src/core/workouts.js');
globalThis.VeyvoTraining = require('../src/training-context.js');
globalThis.VeyvoPlatform = require('../src/platform.js');
const fs = require('node:fs');
// the 0.6 core modules, once they exist (WP-A/WP-B build them in parallel)
for (const [name, file] of [['VeyvoFitness', 'fitness.js'], ['VeyvoPlanner', 'planner.js']]) {
  if (fs.existsSync(path.join(SRC, 'core', file))) globalThis[name] = require(path.join(SRC, 'core', file));
}
const F = require('./fixtures/plan-states.js');
for (const file of ['dom.js', 'icons.js', 'motion.js', 'charts.js', 'app.js', 'settings.js', 'onboarding.js']) require(path.join(SRC, 'ui', file));
const UI = globalThis.VeyvoUI;
const I18n = globalThis.VeyvoI18n;
const Store = globalThis.VeyvoStore;
const S = UI.settings;

const RUNS = [
  ['2026-11-10', 'run', 5.0, 1290], ['2026-11-17', 'intervals', 6.5, 2010], ['2026-11-24', 'run', 5.0, 1262]
].map(([date, type, distance, movingSeconds], i) => ({ id: 'm-' + i, source: 'manual', date, type, distance, movingSeconds, effort: 7, note: '' }));

test('settings and onboarding namespaces are complete in Czech and English', () => {
  for (const ns of ['settings', 'onboarding']) {
    const report = I18n.audit(ns);
    const problems = [];
    const walk = (value, where) => {
      if (Array.isArray(value)) value.forEach(item => problems.push(where + ': ' + JSON.stringify(item)));
      else if (value && typeof value === 'object') Object.keys(value).forEach(k => walk(value[k], where + '.' + k));
    };
    walk(report, ns);
    assert.deepEqual(problems, [], ns + ' i18n audit');
  }
});

test('dialogs are registered under the documented names', () => {
  assert.ok(UI.app.dialogs.has('settings'));
  assert.ok(UI.app.dialogs.has('onboarding'));
  assert.deepEqual(S.SECTIONS, ['profile', 'training', 'appearance', 'connections', 'data', 'updates', 'about']);
  assert.equal(S.sectionOf('plan'), 'training');
  assert.equal(S.sectionOf('screening'), 'training');
  assert.equal(S.sectionOf('training'), 'training');
  assert.equal(S.sectionOf('strava'), 'connections');
  assert.equal(S.sectionOf('backup'), 'data');
  assert.equal(S.sectionOf('nonsense'), 'profile');
  assert.equal(S.INTERVALS_SECRET, 'intervals-api-key', 'same secret name as ui/workout-sheet.js');
});

test('target time: mm:ss, h:mm:ss, Android dots, bare minutes, empty and junk', () => {
  assert.deepEqual(S.parseTarget('20:00'), { seconds: 1200 });
  assert.deepEqual(S.parseTarget('20.00'), { seconds: 1200 });
  assert.deepEqual(S.parseTarget('1.45.00'), { seconds: 6300 });
  assert.deepEqual(S.parseTarget('20'), { seconds: 1200 });
  assert.equal(S.parseTarget('').empty, true);
  assert.equal(S.parseTarget('20:7').invalid, true);
  assert.equal(S.parseKm('7,5'), 7.5);
  assert.equal(S.parseKm('12 km'), 12);
  assert.equal(S.parseKm('0'), null);
  assert.equal(S.presetOf(21.1), '21.1');
  assert.equal(S.presetOf(8), 'custom');
});

test('profile patch: validated through VeyvoStore.setProfile, days kept (0.3 days-reset bug)', () => {
  const state = Store.DEFAULT_STATE();
  const draft = S.draftFromProfile({ name: 'Pepa', goalDistanceKm: 5, targetSeconds: 1200, days: [1, 6] });
  assert.deepEqual(draft, { name: 'Pepa', preset: '5', customKm: '', target: '20:00', days: [1, 6], raceDate: '', birthYear: '', baseKm: 5 });
  draft.days = [0, 2, 4];
  draft.target = '19:30';
  const built = S.profilePatch(draft);
  assert.equal(built.ok, true);
  const r = Store.setProfile(state, built.patch);
  assert.equal(r.ok, true);
  assert.deepEqual(r.state.profile.days, [0, 2, 4]);
  assert.equal(r.state.profile.targetSeconds, 1170);
  // custom distance + no target
  const custom = S.profilePatch({ name: '', preset: 'custom', customKm: '8', target: '', days: [6] });
  assert.deepEqual(custom.patch, { name: '', goalType: 'race', goalDistanceKm: 8, targetSeconds: null, raceDate: null, days: [6], birthYear: null });
  // errors: "1:30" for a half marathon reads as 90 s -> faster than 2:00/km
  assert.deepEqual(S.profilePatch({ name: 'x', preset: '21.1', customKm: '', target: '1:30', days: [1] }).errors, { target: 'target-implausible' });
  assert.deepEqual(S.profilePatch({ name: 'x', preset: '5', customKm: '', target: 'abc', days: [1] }).errors, { target: 'target-format' });
  assert.deepEqual(S.profilePatch({ name: 'x', preset: 'custom', customKm: '200', target: '', days: [] }).errors, { distance: 'goal-distance-invalid', days: 'days-invalid' });
  assert.equal(S.profilePatch({ name: 'x'.repeat(41), preset: '5', customKm: '', target: '', days: [1] }).errors.name, 'name-too-long');
  // canonical key: '20:00' vs '20.00' is not a change
  assert.equal(S.draftKey({ name: 'a', preset: '5', customKm: '', target: '20:00', days: [1, 6] }), S.draftKey({ name: 'a ', preset: '5', customKm: '9', target: '20.00', days: [6, 1] }));
});

test('goal preview: pace from the draft, best and gap from the runs (VeyvoRuns.goalProgress)', () => {
  const g = S.goalPreview({ name: '', preset: '5', customKm: '', target: '20:00', days: [1] }, RUNS);
  assert.equal(g.pace, 240);
  assert.equal(g.best, 1262);
  assert.equal(g.gap, 62);
  assert.equal(g.reached, false);
  const none = S.goalPreview({ name: '', preset: '10', customKm: '', target: '45:00', days: [1] }, RUNS);
  assert.equal(none.best, null);
  assert.equal(none.pace, 270);
  assert.equal(S.goalPreview({ name: '', preset: 'custom', customKm: 'x', target: '', days: [1] }, RUNS).km, null);
});

test('backup file names, typed confirmation, key masking, intervals athlete name', () => {
  assert.equal(S.backupFileName('2026-11-27', 'cs'), 'veyvo-zaloha-2026-11-27.json');
  assert.equal(S.backupFileName('2026-11-27', 'en'), 'veyvo-backup-2026-11-27.json');
  assert.equal(S.confirmMatches(' smazat ', 'cs'), true);
  assert.equal(S.confirmMatches('DELETE', 'en'), true);
  assert.equal(S.confirmMatches('DELETE', 'cs'), false);
  assert.equal(S.confirmMatches('', 'cs'), false);
  assert.equal(S.maskKey('abcdef1234'), '1234');
  assert.equal(S.maskKey('abc'), '');
  assert.equal(S.athleteName({ name: ' Pepa K ' }), 'Pepa K');
  assert.equal(S.athleteName({ firstname: 'Pepa', lastname: 'K' }), 'Pepa K');
  assert.equal(S.athleteName({}), null);
});

test('wipe state keeps device preferences and clears Strava import bookkeeping', () => {
  const prev = Store.DEFAULT_STATE();
  Object.assign(prev, {
    theme: 'light', language: 'en', runHistory: RUNS, ignoredStravaIds: ['123'],
    strava: { connected: true, lastSync: '2026-11-27T07:00:00.000Z', lastError: 'x' },
    intervals: { enabled: true, lastPush: '2026-11-26T10:00:00.000Z', lastError: null }
  });
  prev.profile = Object.assign({}, prev.profile, { name: 'Pepa', onboarded: true, days: [0, 3] });
  const w = S.wipeState(prev);
  assert.equal(w.runHistory.length, 0);
  assert.deepEqual(w.ignoredStravaIds, []);
  assert.deepEqual(w.strava, { connected: true, lastSync: null, lastError: null });
  assert.equal(w.intervals.enabled, true);
  assert.equal(w.theme, 'light');
  assert.equal(w.language, 'en');
  assert.equal(w.profile.onboarded, false);
  assert.equal(w.profile.name, '');
  assert.equal(Store.migrate(w).schemaVersion, Store.SCHEMA_VERSION);
});

test('import summary counts the backup and dry-runs a merge', () => {
  const current = Store.migrate(Object.assign(Store.DEFAULT_STATE(), { runHistory: RUNS.slice(0, 2) }));
  const backup = Object.assign(Store.DEFAULT_STATE(), { runHistory: RUNS, recoveryLogs: [{ date: '2026-11-24', sleepHours: 7, fatigue: 3, soreness: 2, note: '' }] });
  const parsed = Store.parseBackup(Store.exportBackup(backup, { notes: 'a' }, { appVersion: '0.4.0', exportedAt: new Date('2026-11-25T18:42:00Z') }));
  assert.equal(parsed.ok, true);
  const s = S.importSummary(current, parsed);
  assert.equal(s.runs, 3);
  assert.equal(s.newRuns, 1);
  assert.equal(s.recovery, 1);
  assert.equal(s.nutrition, true);
  assert.equal(s.appVersion, '0.4.0');
  assert.equal(s.firstDate, '2026-11-10');
});

test('updater view states and Strava re-sign-in detection', () => {
  assert.deepEqual(S.updateView(null, false), { key: 'unsupported' });
  assert.deepEqual(S.updateView(null, true), { key: 'idle' });
  const p = S.updateView({ type: 'progress', percent: 62.4, transferred: 1e6, total: 2e6 }, true);
  assert.equal(p.key, 'progress');
  assert.equal(p.percent, 62);
  assert.equal(S.updateView({ type: 'weird' }, true).key, 'error');
  assert.equal(S.updateView({ type: 'ready', version: '0.4.1' }, true).version, '0.4.1');
  // a newer release without its APK is its own state with the release page, not "up to date"
  const newer = S.updateView({ type: 'newer', version: '0.4.1', pageUrl: 'https://github.com/PepiBikerBTW/VEYVO/releases/tag/v0.4.1', checkedAt: '2026-11-27T08:00:00.000Z' }, true);
  assert.deepEqual([newer.key, newer.version, newer.pageUrl, newer.checkedAt], ['newer', '0.4.1', 'https://github.com/PepiBikerBTW/VEYVO/releases/tag/v0.4.1', '2026-11-27T08:00:00.000Z']);
  I18n.setLocale('cs');
  assert.match(UI.app.t('settings.updates.state.newer', { version: '0.4.1' }), /0\.4\.1/);
  assert.ok(I18n.has('settings.updates.state.newerText') && I18n.has('settings.updates.badge.newer'));
  // what a status says about installing and failing
  const ready = S.updateView({ type: 'ready', version: '0.5.1', install: 'needs-permission', declined: true, error: { code: 'update_storage', message: 'ENOSPC' } }, true);
  assert.deepEqual([ready.key, ready.install, ready.declined, ready.error], ['ready', 'needs-permission', true, { code: 'update_storage', message: 'ENOSPC' }]);
  const plain = S.updateView({ type: 'ready', version: '0.5.1' }, true);
  assert.deepEqual([plain.install, plain.declined, plain.error, plain.portable, plain.code, plain.stage, plain.manual], [null, false, null, false, null, null, false]);
  assert.equal(S.updateView({ type: 'ready', install: 'later' }, true).install, null, 'unknown install modes are dropped');
  const failed = S.updateView({ type: 'error', code: 'update_signature', message: 'x', stage: 'download', manual: true, version: '0.5.1' }, true);
  assert.deepEqual([failed.key, failed.code, failed.stage, failed.manual], ['error', 'update_signature', 'download', true]);
  assert.equal(S.updateView({ type: 'error', stage: 'later' }, true).stage, null);
  const installing = S.updateView({ type: 'installing', version: '0.5.1' }, true);
  assert.deepEqual([installing.key, installing.version], ['installing', '0.5.1']);
  assert.equal(S.updateView({ type: 'newer', version: '0.5.1', pageUrl: 'https://github.com/PepiBikerBTW/VEYVO/releases/tag/v0.5.1', portable: true }, true).portable, true);
  for (const type of ['confirming', 'declined', 'restart', 'unknown']) assert.equal(S.updateView({ type }, true).key, 'error', type + ' is not a status');
  for (const locale of ['cs', 'en']) {
    for (const key of ['auto', 'autoSubDesktop', 'autoSubAndroid', 'autoSubAndroidConfirm', 'autoOff', 'downloadInstall', 'install', 'howBrowser', 'howPortable', 'badge.installing',
      'state.availableBrowser', 'state.availableManual', 'state.readyTextAuto', 'state.readyAuto', 'state.readyNow', 'state.readyTap', 'state.readyPermission',
      'state.declined', 'state.installing', 'state.installingText', 'state.failed', 'state.newerTextPortable']) {
      assert.ok(I18n.has('settings.updates.' + key, locale), locale + ' settings.updates.' + key);
    }
    for (const key of ['downloadInstall', 'readyAuto', 'readyTap', 'install', 'installing', 'updated', 'released', 'openRelease', 'permission.title', 'permission.body',
      'permission.bodyConfirm', 'permission.open', 'permission.later', 'permission.missing']) {
      assert.ok(I18n.has('ui.updates.' + key, locale), locale + ' ui.updates.' + key);
    }
    // the explainer for Android 8-11 keeps the first two sentences and only changes the promise
    const body = I18n.t('ui.updates.permission.body', null, locale), confirmBody = I18n.t('ui.updates.permission.bodyConfirm', null, locale);
    const two = text => text.split(/(?<=\.) /).slice(0, 2).join(' ');
    assert.equal(two(confirmBody), two(body), locale);
    assert.notEqual(confirmBody, body);
  }
  assert.match(UI.app.t('settings.updates.state.installing', { version: '0.5.1' }), /0\.5\.1/);
  assert.deepEqual(I18n.audit('ui'), { missing: { cs: [], en: [] }, incompletePlurals: [], placeholderMismatch: [] });
  assert.equal(S.isReauthError('Synchronizace Stravy selhala (401).'), true);
  assert.equal(S.isReauthError('Authorization Error'), true);
  assert.equal(S.isReauthError('Nepodařilo se připojit.'), false);
});

test('Android update checks: the 30-minute timer checks only while the app is on screen', () => {
  // Capacitor keeps WebView timers running in the background; a due check there would download ~6 MB
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'ui', 'app.js'), 'utf8');
  assert.match(source, /updateTimer = setInterval\(\(\) => \{ if \(!doc\.hidden\) maybeCheckUpdates\(\); \}, UPDATE_FOREGROUND_MS\);/);
  assert.doesNotMatch(source, /setInterval\(maybeCheckUpdates/);
});

test('Czech typography in settings texts: units and one-letter words stay bound', () => {
  I18n.setLocale('cs');
  const NB = ' ';
  assert.ok(UI.app.t('settings.strava.lead').includes('45' + NB + 'dní'));
  assert.ok(UI.app.t('settings.profile.daysCount', { n: 2 }).startsWith('2' + NB + 'dny'));
  assert.equal(UI.app.t('settings.profile.daysCount', { n: 5 }), '5' + NB + 'dní v' + NB + 'týdnu');
  assert.equal(UI.app.t('settings.data.runsLabel', { n: 3 }), 'běhy');
  I18n.setLocale('en');
  assert.equal(UI.app.t('settings.profile.daysCount', { n: 1 }), '1' + NB + 'day a week');
  I18n.setLocale('cs');
});

test('Apple Zdraví on iPhone: connections per platform, card states, import toasts, wipe keeps the switch', () => {
  const STORE = { channel: 'appstore', store: true }, GITHUB = { channel: 'github', store: false };
  assert.deepEqual(S.connectionsFor(STORE, 'ios'), ['health', 'intervals'], 'iPhone: Apple Zdraví instead of Strava');
  assert.deepEqual(S.connectionsFor(GITHUB, 'ios'), ['health', 'intervals']);
  assert.deepEqual(S.connectionsFor(GITHUB, 'desktop'), ['strava', 'intervals'], 'Windows unchanged');
  assert.deepEqual(S.connectionsFor({ channel: 'play', store: true }, 'android'), ['intervals'], 'Google Play unchanged');
  assert.deepEqual(S.connectionsFor(GITHUB, 'android'), ['strava', 'intervals']);
  assert.equal(S.healthKey({ enabled: false, lastImport: null, lastError: null }, false), 'off');
  assert.equal(S.healthKey({ enabled: true, lastImport: '2026-11-27T08:00:00.000Z', lastError: null }, false), 'on');
  assert.equal(S.healthKey({ enabled: true, lastError: 'x' }, false), 'error');
  assert.equal(S.healthKey({ enabled: true, lastError: 'x' }, true), 'importing');
  assert.equal(S.healthKey(undefined, false), 'off');
  assert.deepEqual(S.healthToast({ added: 2, updated: 0 }, 5, false), { key: 'health.imported', n: 2 }, 'an automatic import speaks up only for new runs');
  assert.equal(S.healthToast({ added: 0, updated: 3 }, 5, false), null);
  assert.deepEqual(S.healthToast({ added: 0, updated: 3 }, 5, true), { key: 'health.updated', n: 3 });
  assert.deepEqual(S.healthToast({ added: 0, updated: 0 }, 5, true), { key: 'health.upToDate', n: 5 });
  assert.deepEqual(S.healthToast({ added: 0, updated: 0 }, 0, true), { key: 'health.none', n: 0 });
  assert.equal(S.HEALTH_AUTO_MS, 15 * 60 * 1000);
  assert.equal(typeof S.importHealth, 'function');
  // in Node the platform is the web adapter: importing is a no-op, never a throw
  return S.importHealth({ manual: true }).then(r => {
    assert.deepEqual(r, { ok: false, unsupported: true });
    const prev = Object.assign(Store.DEFAULT_STATE(), {
      ignoredHealthIds: ['11111111-2222-4333-8444-555555555555'],
      health: { enabled: true, lastImport: '2026-11-27T08:00:00.000Z', lastError: 'x' }
    });
    const w = S.wipeState(prev);
    assert.deepEqual(w.health, { enabled: true, lastImport: null, lastError: null }, 'Apple Zdraví stays on and reads 90 days again');
    assert.deepEqual(w.ignoredHealthIds, []);
    assert.deepEqual(Store.migrate(w), w);
  });
});

test('iPhone texts: cs + en, plural forms, and no other platform named', () => {
  const t = (key, locale, params) => I18n.t(key, params || { n: 2 }, locale);
  for (const locale of ['cs', 'en']) {
    for (const key of ['settings.health.title', 'settings.health.lead', 'settings.health.reads', 'settings.health.rules', 'settings.health.permission',
      'settings.health.imported', 'settings.health.skipped', 'settings.health.ignored', 'settings.lead.connectionsIos', 'settings.about.privacyHealth',
      'settings.about.capacitorIos', 'settings.about.platform.ios', 'settings.intervals.storePlainIos', 'store.notice.runDeletedHealth', 'store.notice.healthRestored']) {
      assert.ok(I18n.has(key, locale), key + ' ' + locale);
      assert.doesNotMatch(t(key, locale), /Android|Windows|GitHub|\bAPK\b|Strava/, key + ' ' + locale);
    }
  }
  assert.equal(I18n.t('settings.health.title', null, 'cs'), 'Apple Zdraví');
  assert.equal(I18n.t('settings.health.import', null, 'cs'), 'Importovat běhy');
  assert.equal(I18n.t('settings.health.imported', { n: 3 }, 'cs'), 'Z Apple Zdraví přibyly 3 běhy.');
  assert.equal(I18n.t('settings.health.imported', { n: 1 }, 'en'), '1 run added from Apple Health.');
  assert.match(I18n.t('settings.health.rules', null, 'cs'), /90 dní/);
});

// ---------------------------------------------------------------- 0.6: goal type, race date, year of birth

test('0.6 profile: Kondice, race date and year of birth round-trip through VeyvoStore.setProfile', () => {
  const today = '2026-11-29';
  const half = S.draftFromProfile(F.halfRunner.profile);
  assert.deepEqual([half.preset, half.raceDate, half.birthYear, half.target], ['custom', '2027-04-11', '1991', '2:00:00'], 'a stored 21.098 km stays a custom distance');
  const built = S.profilePatch(half, { today });
  assert.equal(built.ok, true);
  assert.deepEqual([built.patch.goalType, built.patch.raceDate, built.patch.birthYear], ['race', '2027-04-11', 1991]);
  const r = Store.setProfile(Store.DEFAULT_STATE(), built.patch, { today });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.state.profile.raceDate, '2027-04-11');
  assert.equal(r.state.profile.birthYear, 1991);
  assert.equal(S.draftKey(S.draftFromProfile(r.state.profile)), S.draftKey(half), 'saved == draft, so no "unsaved changes"');

  // Kondice: no target, no race date, the distance stays (the store still needs one)
  const fit = Object.assign({}, half, { preset: 'fitness', baseKm: 10 });
  const fp = S.profilePatch(fit, { today });
  assert.deepEqual(fp.patch, { name: 'Jana', goalType: 'fitness', goalDistanceKm: 10, targetSeconds: null, raceDate: null, days: [1, 3, 5, 6], birthYear: 1991 });
  const fs2 = Store.setProfile(Store.DEFAULT_STATE(), fp.patch, { today });
  assert.equal(fs2.ok, true, JSON.stringify(fs2.errors));
  assert.equal(S.draftFromProfile(fs2.state.profile).preset, 'fitness');
  assert.equal(S.draftFromProfile(F.fitnessGoal.profile).preset, 'fitness');
  assert.equal(S.goalPreview(fit, RUNS).pace, null, 'no goal pace for Kondice');
  // a target typed earlier never blocks Kondice, and draftKey ignores it
  assert.equal(S.profilePatch(Object.assign({}, fit, { target: 'junk' }), { today }).ok, true);
  assert.equal(S.draftKey(Object.assign({}, fit, { target: 'junk', raceDate: '2027-01-01' })), S.draftKey(fit));

  // errors
  const bad = (patch, o) => S.profilePatch(Object.assign({}, half, patch), o || { today }).errors;
  assert.deepEqual(bad({ raceDate: '2026-11-29' }), { raceDate: 'race-date-past' }, 'today is not a race date (min = tomorrow)');
  assert.deepEqual(bad({ raceDate: '2027-02-30' }), { raceDate: 'race-date-invalid' });
  assert.deepEqual(bad({ birthYear: '91' }), { birthYear: 'birth-year-invalid' });
  assert.deepEqual(bad({ birthYear: '2020' }), { birthYear: 'birth-year-invalid' }, 'at least 10 years old');
  assert.deepEqual(bad({ birthYear: '1899' }), { birthYear: 'birth-year-invalid' });
  assert.equal(S.profilePatch(Object.assign({}, half, { raceDate: '', birthYear: ' ' }), { today }).patch.raceDate, null, 'both are optional');
  // every local error code has a cs + en text
  for (const code of ['target-format', 'target-implausible', 'race-date-invalid', 'race-date-past', 'birth-year-invalid']) {
    for (const locale of ['cs', 'en']) assert.ok(I18n.has('settings.profile.error.' + code, locale), code + ' ' + locale);
  }
});

test('0.6 plan goal: nearest standard distance, "předchozí cíl" and the regenerate question', () => {
  assert.equal(S.goalMetersOf({ goalDistanceKm: 21.1 }), 21097.5);
  assert.equal(S.goalMetersOf({ goalDistanceKm: 8 }), 10000, 'Vlastní 8 km plans for 10 km (log distance)');
  assert.equal(S.goalMetersOf({ goalDistanceKm: 25 }), 21097.5);
  assert.equal(S.goalMetersOf({ goalDistanceKm: 32 }), 42195);
  assert.equal(S.goalMetersOf({ goalDistanceKm: 42.2 }), 42195);
  assert.equal(S.goalMetersOf({ goalType: 'fitness', goalDistanceKm: 5 }), null);
  assert.equal(S.goalKeyOf(21097.5), 'half');
  assert.equal(S.goalKeyOf(null), 'fitness');

  const st = F.halfRunner;
  const plan = st.training.plan;
  assert.equal(S.planGoalDiffers(plan, st.profile), false, 'fixture profile matches its plan');
  assert.equal(S.planGoalDiffers(plan, Object.assign({}, st.profile, { goalDistanceKm: 10 })), true);
  assert.equal(S.planGoalDiffers(plan, Object.assign({}, st.profile, { raceDate: '2027-04-18' })), true);
  assert.equal(S.planGoalDiffers(plan, Object.assign({}, st.profile, { raceDate: null })), false, 'no date in the profile matches any plan date');
  assert.equal(S.planGoalDiffers(plan, Object.assign({}, st.profile, { targetSeconds: 6900 })), false, 'a new target time keeps the plan');
  assert.equal(S.planGoalDiffers(plan, Object.assign({}, st.profile, { goalType: 'fitness' })), true);
  assert.equal(S.planDaysDiffer(plan, st.profile), false);
  assert.equal(S.planDaysDiffer(plan, Object.assign({}, st.profile, { days: [0, 2, 5] })), true);

  // the question only comes for an active plan and a change that moves away from it
  assert.equal(S.regenQuestion(st, { goalDistanceKm: 10 }), 'goal');
  assert.equal(S.regenQuestion(st, { goalType: 'fitness', raceDate: null }), 'goal');
  assert.equal(S.regenQuestion(st, { goalDistanceKm: 21.0975 }), null, 'same standard distance');
  assert.equal(S.regenQuestion(st, { targetSeconds: 6900, name: 'J.' }), null);
  assert.equal(S.regenQuestion(st, { days: [0, 2, 4, 6] }), 'days');
  assert.equal(S.regenQuestion(st, { days: [6, 1, 3, 5] }), null, 'same days in another order');
  assert.equal(S.regenQuestion(F.ownerV2, { goalDistanceKm: 10 }), null, 'no plan, no question');
  const fit = F.fitnessGoal;
  assert.equal(S.regenQuestion(fit, { goalType: 'race', goalDistanceKm: 10, raceDate: '2027-05-01' }), 'goal');
  assert.equal(S.regenQuestion(fit, { goalDistanceKm: 21.1 }), null, 'a Kondice plan ignores the hidden distance');
  // a profile left on an older goal (the runner kept the plan) does not ask again on an unrelated save
  const kept = F.halfRunner;
  kept.profile.goalDistanceKm = 10;
  assert.equal(S.regenQuestion(kept, { name: 'Jana K.' }), null);
});

test('0.6 health screening: valid 12 months, an older question set counts as unanswered', () => {
  assert.deepEqual(S.SCREENING_IDS, F.SCREENING_IDS);
  assert.equal(S.SCREENING_VERSION, F.SCREENING_VERSION);
  const half = S.screeningStatus(F.halfRunner.training.safety, F.TODAY.halfRunner);
  assert.deepEqual([half.key, half.at, half.until, half.last, half.yes], ['cleared', '2026-11-27', '2027-11-27', '2027-11-26', []]);
  const beg = S.screeningStatus(F.beginner.training.safety, F.TODAY.beginner);
  assert.deepEqual([beg.key, beg.yes], ['notCleared', ['boneJoint']]);
  assert.equal(S.screeningStatus(F.ownerV2.training.safety, F.TODAY.ownerV2).key, 'none');
  assert.equal(S.screeningStatus(F.halfRunner.training.safety, '2027-11-26').key, 'cleared', 'last valid day');
  assert.equal(S.screeningStatus(F.halfRunner.training.safety, '2027-11-27').key, 'expired', 'same calendar date a year later');
  const old = F.halfRunner.training.safety;
  old.screening.version = 0;
  assert.equal(S.screeningStatus(old, '2026-12-01').key, 'none');
  const leap = { screening: { version: 1, at: '2028-02-29', answers: [false, false, false, false, false, false, false], cleared: true } };
  assert.deepEqual([S.screeningStatus(leap, '2029-02-28').key, S.screeningStatus(leap, '2029-03-01').key], ['cleared', 'expired']);
  // the store writes what screeningStatus reads (recordScreening, docs/plan-engine.md §8)
  if (typeof Store.recordScreening === 'function') {
    const r = Store.recordScreening(F.ownerV2, { answers: [false, false, false, false, false, false, true] }, { today: '2026-11-29' });
    assert.equal(r.ok, true);
    assert.deepEqual(S.screeningStatus(r.state.training.safety, '2026-11-29').yes, ['recentIllness']);
  }
  // the texts the contract fixes (cs + en), the doctor note without any emoji
  for (const [key, cs, en] of [
    ['doctor', 'Než začneš s maximálním výkonem, poraď se s lékařem. Do té doby plán vychází z úsilí, bez testu naplno.', 'Talk to a doctor before any all-out effort. Until then the plan is based on effort, with no all-out test.'],
    ['again', 'Projít zdravotní otázky znovu', 'Go through the health questions again'],
    ['expired', 'Zdravotní otázky jsou starší než rok. Projdi je prosím znovu.', 'Your health answers are over a year old. Please go through them again.']
  ]) {
    assert.equal(I18n.t('settings.training.screening.' + key, null, 'cs'), cs);
    assert.equal(I18n.t('settings.training.screening.' + key, null, 'en'), en);
  }
});

test('0.6 plan status for Settings: dates, week number, rolling Kondice, history', () => {
  assert.deepEqual(S.planInfo(F.ownerV2, null, F.TODAY.ownerV2), { key: 'none', history: 0 });
  const half = S.planInfo(F.halfRunner, { plan: { status: 'active' } }, F.TODAY.halfRunner);
  assert.deepEqual([half.key, half.goalKey, half.start, half.end, half.raceDate, half.week, half.total], ['active', 'half', '2026-11-30', '2027-04-11', '2027-04-11', 1, 19]);
  assert.equal(S.planInfo(F.halfRunner, { plan: { status: 'awaitingTest' } }, '2026-11-28').week, null, 'before the start');
  assert.equal(S.planInfo(F.halfRunner, { plan: null, planError: 'planner-failed' }, F.TODAY.halfRunner).key, 'error');
  assert.equal(S.planInfo(F.halfRunner, {}, '2027-05-01').key, 'finished', 'after the race week without materialize');
  assert.equal(S.planInfo(F.halfRunner, {}, '2027-04-11').week, 19);
  const fit = S.planInfo(F.fitnessGoal, { plan: { status: 'active' } }, '2027-03-10');
  assert.deepEqual([fit.goalKey, fit.end, fit.total, fit.week], ['fitness', null, null, 15], 'a rolling plan runs past its stored 12 weeks');
  const hist = F.halfRunner;
  hist.training.history = [{ id: 'old', goal: { type: 'race', meters: 5000, raceDate: '2026-06-01', targetSeconds: null }, startDate: '2026-03-02', endDate: '2026-06-07', status: 'finished' }];
  assert.equal(S.planInfo(hist, {}, F.TODAY.halfRunner).history, 1);
  if (typeof Store.archivePlan === 'function') {
    const r = Store.archivePlan(F.halfRunner, { today: F.TODAY.halfRunner });
    assert.equal(r.ok, true);
    assert.deepEqual(S.planInfo(r.state, {}, F.TODAY.halfRunner), { key: 'none', history: 1 });
  }
});

test('0.6 time for running: intake + the active plan inputs, singles only for 5–8,5 h', { skip: typeof Store.setIntake !== 'function' }, () => {
  const today = F.TODAY.fitnessGoal;
  const fit = F.fitnessGoal;
  const switched = S.singlesUpdate(fit, true, today);
  assert.equal(switched.ok, true, JSON.stringify(switched.errors));
  assert.equal(switched.undo.op, 'training');
  const on = switched.state;
  assert.equal(on.training.plan.inputs.singles, true);
  assert.equal(on.training.intake.singles, true, 'kept for the next plan (setIntake)');
  assert.equal(fit.training.plan.inputs.singles, false, 'pure');
  const r = S.hoursUpdate(on, 'gt8', today);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.state.training.intake.weeklyHours, 'gt8');
  assert.equal(r.state.training.intake.at, today);
  assert.deepEqual([r.state.training.plan.inputs.weeklyHours, r.state.training.plan.inputs.singles], ['gt8', false], 'singles exist only in 5–8,5 h');
  assert.equal(r.undo.op, 'training');
  assert.equal(S.singlesUpdate(r.state, true, today), false, 'no singles outside 5–8,5 h');
  const noPlan = S.hoursUpdate(F.ownerV2, '5to8', F.TODAY.ownerV2);
  assert.equal(noPlan.ok, true);
  assert.equal(noPlan.state.training.intake.weeklyHours, '5to8');
  assert.equal(noPlan.state.training.plan, null);
  assert.deepEqual(S.hoursUpdate(F.ownerV2, 'lots', today).errors, ['intake-invalid']);
  // what Settings writes stays a valid v3 state
  assert.equal(Store.migrate(r.state).training.plan.inputs.weeklyHours, 'gt8');
});

test('0.6 Data: plan weeks and predictions on the board, wipe resets training, the import preview names the plan', () => {
  assert.deepEqual(S.dataCounts(F.ownerV2).map(c => c.key), ['runs', 'recovery', 'planned']);
  const half = F.halfRunner;
  half.training.predictions = [{ id: 'x' }, { id: 'y' }];
  const counts = S.dataCounts(half);
  assert.deepEqual(counts.map(c => [c.key, c.n]).slice(3), [['planWeeks', 19], ['predictions', 2]]);
  for (const c of counts) for (const locale of ['cs', 'en']) assert.ok(I18n.has('settings.' + c.label, locale), c.label + ' ' + locale);
  if (typeof Store.DEFAULT_TRAINING === 'function') {
    const w = S.wipeState(F.halfRunner);
    assert.deepEqual(w.training, F.emptyTraining(), 'plan, intake, screening, fitness and predictions start over');
    assert.equal(w.language, 'cs');
  }
  if (Store.SCHEMA_VERSION >= 3) {
    const parsed = Store.parseBackup(Store.exportBackup(F.halfRunner, null, { appVersion: '0.6.0', exportedAt: new Date('2026-11-29T10:00:00Z') }));
    assert.equal(parsed.ok, true, parsed.error);
    const sum = S.importSummary(F.ownerV2, parsed);
    assert.deepEqual([sum.plan && sum.plan.weeks, sum.currentPlan], [19, false]);
    assert.equal(S.importSummary(F.fitnessGoal, parsed).currentPlan, true, 'a merge keeps the current plan (preview says so)');
    assert.equal(S.importSummary(F.ownerV2, Store.parseBackup(Store.exportBackup(F.ownerV2, null, {}))).plan, null);
  }
});

test('0.6 heart rate sources come from the runner\'s own runs (VeyvoFitness.hrMax / lthr)', { skip: !globalThis.VeyvoFitness }, () => {
  const half = F.halfRunner;
  const hr = S.hrInfo(half.runHistory, F.TODAY.halfRunner, half.profile);
  assert.equal(hr.max.bpm, F.EXPECT.halfRunner.hrMaxObserved);
  assert.equal(hr.max.source, 'observed');
  assert.ok(half.runHistory.some(r => r.id === hr.max.runId), 'links a real run');
  const owner = S.hrInfo(F.ownerV2.runHistory, F.TODAY.ownerV2, Object.assign({}, F.ownerV2.profile, { birthYear: 1990 }));
  assert.equal(owner.max && owner.max.source, 'tanaka', 'no HR in manual runs: Tanaka from the year of birth');
  assert.equal(S.hrInfo(F.ownerV2.runHistory, F.TODAY.ownerV2, F.ownerV2.profile).max, null);
});

test('0.6 texts: cs + en for every new key, no Czech in English, no forbidden words, store-safe', () => {
  const CZECH = /[ěščřžýáíéůúťďňĚŠČŘŽÝÁÍÉŮÚŤĎŇ]|\b(jsi|nebo|tvůj|tvoje|plan[uy]|kondice|závod)\b/i;
  const FORBIDDEN = /VDOT|výběh|indiánsk|Windows|\bAPK\b|GitHub/i;
  const walk = (obj, prefix, out) => {
    for (const [k, v] of Object.entries(obj)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) walk(v, prefix + '.' + k, out); else out.push([prefix + '.' + k, v]);
    }
    return out;
  };
  const pick = (ns, keys) => keys.flatMap(k => walk({ [k]: ns[k] }, '', []));
  const en = [].concat(
    pick(S.MESSAGES.en, ['training', 'regen']),
    pick(S.MESSAGES.en.profile, ['fitness', 'fitnessHint', 'raceDate', 'raceDateHint', 'optional', 'birthYear', 'birthYearHint', 'error']),
    pick(UI.onboarding.MESSAGES.en, ['goal', 'start', 'days']));
  for (const [key, value] of en) {
    const text = String(value).replace(/\{[a-z]+\}/gi, '');
    assert.doesNotMatch(text, CZECH, 'en' + key + ': ' + value);
    assert.doesNotMatch(text, FORBIDDEN, 'en' + key);
  }
  const cs = [].concat(pick(S.MESSAGES.cs, ['training', 'regen']), pick(UI.onboarding.MESSAGES.cs, ['goal', 'start']));
  for (const [key, value] of cs) assert.doesNotMatch(String(value), FORBIDDEN, 'cs' + key);
  // informal "ty", never "Vy" / "Vás" in the new Czech texts
  for (const [key, value] of cs) assert.doesNotMatch(String(value), /\b(Vy|Vás|Vám|Váš|vaše|vám)\b/, 'cs' + key);
  // the spec's keys for onboarding (spec §3.1)
  assert.equal(I18n.t('onboarding.goal.fitness', null, 'cs'), 'Kondice');
  assert.equal(I18n.t('onboarding.goal.fitness', null, 'en'), 'Get fitter');
  assert.equal(I18n.t('onboarding.goal.raceDate', null, 'cs'), 'Datum závodu');
  assert.equal(I18n.t('onboarding.goal.raceDateHint', null, 'cs'), 'Plán se podle něj rozvrhne do týdnů.');
  assert.equal(I18n.t('onboarding.goal.fitnessHint', null, 'cs'), 'Kondice: plán bez závodu, tempa z tvé aktuální výkonnosti.');
  assert.equal(I18n.t('settings.regen.goal.title', null, 'cs'), 'Cíl se změnil. Vytvořit nový plán?');
  assert.equal(I18n.t('settings.profile.birthYearHint', null, 'cs'), 'Jen pro odhad max. tepu, když ho neznáme z běhů.');
});

test('onboarding hands over to planSetup only when it exists and there is no plan', () => {
  const O = UI.onboarding;
  assert.equal(O.PLAN_DIALOG, 'planSetup');
  assert.equal(O.PLAN_DELAY, 350, 'the start delay pattern of app.js');
  assert.equal(typeof O.planWanted, 'function');
  // in Node the runtime state is the default (no plan): wanted exactly when the dialog is registered
  assert.equal(O.planWanted(), UI.app.dialogs.has('planSetup'));
  assert.deepEqual(O.STEPS, ['account', 'goal', 'days', 'start'], 'the plan questions live in planSetup (spec §3.1)');
});
