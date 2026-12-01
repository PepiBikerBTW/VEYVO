// VeyvoStore schema v3 (VEYVO 0.6, docs/plan-engine.md §7): the v2 -> v3 migration loses nothing,
// 0.5 data and backups open in 0.6, a 0.6 file opened by 0.5 is kept (schema-newer), and the plan
// engine's state helpers validate, undo and merge as the contract says.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const Store = require('../src/core/store.js');
const F = require('./fixtures/plan-states.js');
const { ownerState, legacyState } = require('./fixtures/owner-seed.cjs');

/** The frozen 0.5.0 store (tests/fixtures/store-0.5.0.js = src/core/store.js at b6ad0b7), loaded in its own context. */
function store050() {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'fixtures', 'store-0.5.0.js'), 'utf8'), context, { filename: 'store-0.5.0.js' });
  return vm.runInContext('VeyvoStore', context);
}
const Old = store050();
const plain = value => JSON.parse(JSON.stringify(value));

function memoryStorage(initial) {
  const map = new Map(Object.entries(initial || {}));
  return { map, getItem: k => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: k => map.delete(k) };
}
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.freeze(value); for (const k of Object.keys(value)) deepFreeze(value[k]); }
  return value;
}
/** What 0.6 must make of a state 0.5 had: the same v2 data plus the v3 defaults. */
function toV3(v2) {
  const s = plain(v2);
  s.schemaVersion = 3;
  s.profile = Object.assign({}, s.profile, { goalType: 'race', raceDate: null, birthYear: null });
  s.recoveryLogs = s.recoveryLogs.map(log => Object.assign({}, log, { readiness: null, ill: null, pain: null, restingHr: null }));
  s.training = Store.DEFAULT_TRAINING();
  return s;
}
const codes = warnings => warnings.map(w => w.code);

// ---------------------------------------------------------------- 1. the owner's v2 state

test('the owner 0.5 state (ui-harness ownerState) migrates to v3 without losing anything', () => {
  const v2 = ownerState();
  const report = Store.migrateWithReport(deepFreeze(plain(v2)));
  assert.equal(report.fromVersion, 2);
  assert.deepEqual(report.warnings, []);
  const s = report.state;
  assert.equal(s.schemaVersion, 3);
  assert.deepEqual(s.runHistory, v2.runHistory, 'every run deep-equal to before');
  assert.equal(s.profile.goalType, 'race');
  assert.equal(s.profile.raceDate, null);
  assert.equal(s.profile.birthYear, null);
  for (const key of ['name', 'goalDistanceKm', 'targetSeconds', 'days', 'onboarded']) assert.deepEqual(s.profile[key], v2.profile[key], key);
  assert.deepEqual(s.training, Store.DEFAULT_TRAINING());
  assert.deepEqual(s.training, F.emptyTraining(), 'the fixtures and the store agree on the default subtree');
  for (const key of ['theme', 'language', 'strava', 'intervals', 'ui', 'plannedWorkouts', 'exportLog', 'ignoredStravaIds', 'legacyMilestones']) assert.deepEqual(s[key], v2[key], key);
  assert.deepEqual(Store.migrate(Store.migrate(v2)), Store.migrate(v2), 'idempotent');
});

test('load(): a v2 file is migrated, its raw string kept under veyvo-state-backup-v2, a later one as the second copy', () => {
  const raw = JSON.stringify(ownerState());
  const storage = memoryStorage({ 'veyvo-state': raw });
  const first = Store.load(storage);
  assert.equal(first.fromVersion, 2);
  assert.equal(first.backupKey, 'veyvo-state-backup-v2');
  assert.equal(first.needsSave, true);
  assert.equal(storage.map.get('veyvo-state-backup-v2'), raw);
  assert.equal(Store.save(storage, first.state).ok, true);
  const second = Store.load(storage);
  assert.equal(second.fromVersion, 3);
  assert.equal(second.backupKey, null);
  assert.equal(second.needsSave, false);
  assert.deepEqual(second.state, first.state);
  // a later v2 file (0.5 used in between, say) never overwrites the first copy; the second copy is the newest
  for (const theme of ['light', 'dark']) {
    const later = JSON.stringify(ownerState({ theme, language: 'en' }));
    for (let i = 0; i < 2; i++) {
      storage.map.set('veyvo-state', later);
      assert.equal(Store.load(storage).backupKey, 'veyvo-state-backup-v2-2');
    }
    assert.equal(storage.map.get('veyvo-state-backup-v2-2'), later, 'refreshed');
  }
  assert.equal(storage.map.get('veyvo-state-backup-v2'), raw, 'the first copy stays');
  assert.equal([...storage.map.keys()].filter(k => k.startsWith('veyvo-state-backup-')).length, 2);
});

// ---------------------------------------------------------------- 2. differential: whatever 0.5 read, 0.6 reads the same

test('every 0.3 / 0.5 input gives exactly what 0.5 gave plus the v3 defaults, with the same warnings', () => {
  const inputs = [
    ownerState(), legacyState(),
    ownerState({ recoveryLogs: [{ date: '2026-11-26', sleepHours: 7, fatigue: 5, soreness: 3, note: 'lýtka', legs: 'heavy' }], ui: { lastSeenVersion: '0.5.0', compact: true } }),
    { schemaVersion: 2, runHistory: [{ id: 'strava-1', source: 'strava', stravaActivityId: '1', date: '2026-11-21', startTime: '07:00', distance: 5, movingSeconds: 1500 },
      { id: 'm-1', source: 'manual', date: '2026-11-21', distance: 5.01, movingSeconds: 1505, effort: 7, note: 'Bolest: koleno 3/10', mood: 'ok' }] },
    { runHistory: [{ id: 1, date: '2026-11-01T07:15:00', distance: '5,2', time: '26:00', type: 'Lehký běh' }, null, { date: 'x' }], milestones: [{ date: '2026-09-01', label: 'Start' }], junk: 1 },
    {}, { schemaVersion: 2 }, { schemaVersion: 2, profile: { name: 'Anna', goalDistanceKm: 21.1, targetSeconds: null, days: [0, 3], onboarded: true } }
  ];
  for (const input of inputs) {
    const was = Old.migrateWithReport(plain(input));
    const now = Store.migrateWithReport(plain(input));
    assert.deepEqual(now.state, toV3(plain(was.state)), JSON.stringify(input).slice(0, 80));
    assert.deepEqual(plain(now.warnings), plain(was.warnings), 'same warnings: ' + JSON.stringify(input).slice(0, 80));
    assert.equal(now.fromVersion, was.fromVersion);
  }
});

test('a 0.3.x state goes straight to v3 (twins merged, orphaned Strava ids kept, as v1 -> v2 did)', () => {
  const legacy = {
    profile: { goalDistanceKm: 5, targetSeconds: 1200, days: [1, 6] },
    runHistory: [
      { id: 1763683200000, source: 'manual', date: '2026-11-21T00:00:00', type: 'Dlouhý běh', distance: 12, time: '1:09:40', movingSeconds: 4180, effort: 6, note: 'kopce' },
      { id: 'strava-16030002', stravaActivityId: '16030002', source: 'strava', date: '2026-11-21T23:40:00Z', type: 'Běh', distance: 12.04, movingSeconds: 4155, name: 'Noční dlouhý běh', averageHeartrate: 148 }
    ],
    recoveryLogs: [{ date: '2026-11-25', sleepHours: 7.5, fatigue: 5, soreness: 3 }],
    stravaActivityIds: ['16030002', '15999999']
  };
  const report = Store.migrateWithReport(legacy);
  assert.equal(report.fromVersion, 1);
  assert.deepEqual(codes(report.warnings).sort(), ['run-twins-merged', 'strava-ids-orphaned']);
  assert.equal(report.state.runHistory.length, 1);
  assert.deepEqual(report.state.ignoredStravaIds, ['15999999']);
  assert.deepEqual(report.state.recoveryLogs, [{ date: '2026-11-25', sleepHours: 7.5, fatigue: 5, soreness: 3, note: '', readiness: null, ill: null, pain: null, restingHr: null }]);
  const storage = memoryStorage({ 'veyvo-state': JSON.stringify(legacy) });
  assert.equal(Store.load(storage).backupKey, 'veyvo-state-backup-v1');
});

test('a v2 manual/Strava pair that 0.5 kept apart stays apart (no new twin merging on v2 -> v3)', () => {
  const v2 = { schemaVersion: 2, runHistory: [
    { id: 'm-1', source: 'manual', date: '2026-11-21', startTime: null, type: 'run', distance: 5, movingSeconds: 1500, effort: 6, note: '' },
    { id: 'strava-9', source: 'strava', stravaActivityId: '9', date: '2026-11-21', startTime: '07:00', type: 'run', distance: 5.01, movingSeconds: 1505, effort: null, note: '', averageHeartrate: null, elevationGain: null }
  ] };
  assert.equal(Store.migrate(v2).runHistory.length, 2);
});

// ---------------------------------------------------------------- 3. round trips

test('every contract fixture is a fixed point of migrate(); save / load / backup are lossless', () => {
  for (const name of F.NAMES) {
    const state = F[name];
    assert.deepEqual(Store.migrateWithReport(state).warnings, [], name);
    assert.deepEqual(Store.migrate(state), state, name);
  }
  const s = F.halfRunner;
  s.training.predictions = [{
    id: '2027-04-11|21097.5', raceDate: '2027-04-11', meters: 21097.5, frozenAt: '2027-04-04', late: false,
    modelVersion: 'universal-2026-11-29', rulesVersion: 1,
    anchor: { runIds: ['strava-16024697'], meters: 5000, seconds: 1500, score: 38.31, ageDays: 126, quality: 1 },
    weeklyKm: 44.2, seconds: 7107, p50: [6929, 7391], p80: [6680, 7676], lowConfidence: false, outOfRange: false, flags: [],
    personalBias: 0, shadow: { riegel106: 6942, danielsGilbert: 6980 },
    result: { runId: 'strava-16025000', seconds: 7060, residual: Math.log(7060 / 7107), course: 'normal', allOut: true }
  }];
  s.training.dismissed = [{ key: 'trend:2026-11-30', at: '2026-12-01' }];
  s.training.history = [{ id: 'pl-2026-06-01-old', goal: { type: 'race', meters: 10000, raceDate: '2026-09-13', targetSeconds: null }, startDate: '2026-06-01', endDate: '2026-09-13', status: 'finished' }];
  assert.deepEqual(Store.migrate(s), s);
  const storage = memoryStorage();
  assert.equal(Store.save(storage, s).ok, true);
  const loaded = Store.load(storage);
  assert.deepEqual(loaded.warnings, []);
  assert.deepEqual(loaded.state, s);
  const text = Store.exportBackup(s, null, { appVersion: '0.6.0', exportedAt: '2026-12-01T10:00:00.000Z' });
  assert.equal(JSON.parse(text).schemaVersion, 3, 'the backup format version is 3');
  const parsed = Store.parseBackup(text);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.warnings, []);
  assert.deepEqual(parsed.state, s);
  const replaced = Store.applyBackup(F.ownerV2, parsed, { mode: 'replace' });
  assert.deepEqual(replaced.state, s);
  assert.equal(replaced.state.training.predictions[0].result.seconds, 7060);
});

test('a 0.5 (v2) backup imports into v3; 0.5 refuses a 0.6 (v3) backup with schema-newer', () => {
  const v2Text = Old.exportBackup(ownerState(), JSON.stringify({ distance: '5' }), { appVersion: '0.5.0', exportedAt: '2026-11-27T10:00:00.000Z' });
  assert.equal(JSON.parse(v2Text).schemaVersion, 2);
  const parsed = Store.parseBackup(v2Text);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.state, toV3(Old.migrate(ownerState())));
  assert.deepEqual(parsed.nutrition, { distance: '5' });
  const merged = Store.applyBackup(Store.DEFAULT_STATE(), parsed, { mode: 'merge' });
  assert.equal(merged.ok, true);
  assert.equal(merged.state.runHistory.length, 9);
  assert.deepEqual(merged.state.training, Store.DEFAULT_TRAINING());
  const v3Text = Store.exportBackup(F.halfRunner, null, {});
  const refused = Old.parseBackup(v3Text);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'schema-newer');
  assert.equal(Old.MESSAGES.cs.error['schema-newer'], 'Záloha je z novější verze VEYVO. Nejdřív aktualizuj aplikaci.');
});

test('downgrade path: 0.5.0 opens a v3 file as schema-newer and keeps the raw string under veyvo-state-backup-v3', () => {
  const raw = JSON.stringify(F.halfRunner);
  const storage = memoryStorage({ 'veyvo-state': raw });
  const loaded = Old.load(storage);
  assert.equal(loaded.fromVersion, 3);
  assert.ok(codes(loaded.warnings).includes('schema-newer'));
  assert.equal(loaded.backupKey, 'veyvo-state-backup-v3');
  assert.equal(storage.map.get('veyvo-state-backup-v3'), raw, 'the 0.6 data survives a 0.5 save');
  assert.equal(loaded.state.runHistory.length, F.halfRunner.runHistory.length, '0.5 still shows the runs');
  // and a v4 file opened by 0.6 behaves the same way
  const v4 = JSON.stringify(Object.assign(F.halfRunner, { schemaVersion: 4, coach: { x: 1 } }));
  const s4 = memoryStorage({ 'veyvo-state': v4 });
  const newer = Store.load(s4);
  assert.ok(codes(newer.warnings).includes('schema-newer'));
  assert.equal(newer.backupKey, 'veyvo-state-backup-v4');
  assert.equal(s4.map.get('veyvo-state-backup-v4'), v4);
  assert.deepEqual(newer.state.training, F.halfRunner.training, 'what v3 understands is kept');
  // a second, different v4 file: the key always holds the newest, the one before is the second copy
  const v4b = JSON.stringify(Object.assign(JSON.parse(v4), { theme: 'light' }));
  s4.map.set('veyvo-state', v4b);
  assert.equal(Store.load(s4).backupKey, 'veyvo-state-backup-v4');
  assert.equal(s4.map.get('veyvo-state-backup-v4'), v4b);
  assert.equal(s4.map.get('veyvo-state-backup-v4-2'), v4);
});

/** 0.6 state -> opened and saved by 0.5 (`edit` changes its v2 state) -> the storage 0.6 finds. */
function through050(state, edit, storage) {
  const s = storage || memoryStorage();
  s.map.set('veyvo-state', JSON.stringify(state));
  const loaded = plain(Old.load(s).state);
  if (edit) edit(loaded);
  assert.equal(Old.save(s, loaded).ok, true);
  return s;
}

test('0.6 -> 0.5 -> 0.6: training, goal and readiness come back from the v3 copy, every time, with a notice code', () => {
  const was = F.halfRunner;
  was.profile.birthYear = 1991;
  was.recoveryLogs.push({ date: '2026-12-01', sleepHours: null, fatigue: null, soreness: null, note: '', readiness: 4, ill: null, pain: null, restingHr: null });
  const storage = through050(was, v2 => {
    v2.profile.name = 'Z verze 0.5';
    v2.runHistory.push({ id: 'm-05', source: 'manual', date: '2026-12-01', startTime: null, type: 'easy', distance: 6, movingSeconds: 2200, effort: 4, note: '' });
  });
  assert.ok(storage.map.has('veyvo-state-backup-v3'));
  const back = Store.load(storage);
  assert.deepEqual(codes(back.warnings), ['training-restored']);
  assert.equal(back.restoredKey, 'veyvo-state-backup-v3');
  assert.equal(back.needsSave, true);
  assert.deepEqual(back.state.training, was.training);
  assert.deepEqual([back.state.profile.name, back.state.profile.raceDate, back.state.profile.birthYear], ['Z verze 0.5', was.profile.raceDate, 1991]);
  assert.equal(back.state.runHistory.length, was.runHistory.length + 1, 'what 0.5 added stays');
  assert.deepEqual(back.state.recoveryLogs, was.recoveryLogs, 'the log with only a readiness answer is back too');
  assert.deepEqual(Store.migrate(back.state), back.state);
  // not saved yet: the copy stays and a restart restores again
  assert.deepEqual(Store.load(storage).state, back.state);
  assert.equal(Store.save(storage, back.state, { release: back.restoredKey }).ok, true);
  assert.equal(Store.settleRestore(storage, back.restoredKey), true);
  assert.equal(storage.map.has('veyvo-state-backup-v3'), false);
  assert.ok(storage.map.has('veyvo-state-backup-v3-2'), 'the used copy is kept as the second one');
  assert.deepEqual(Store.load(storage).warnings, []);
  // the second downgrade keeps a fresh copy: a plan changed since is not lost
  const changed = Store.addOverride(Store.archivePlan(back.state, { today: '2026-12-02' }).state, { date: '2026-12-20', kind: 'rest' }, { today: '2026-12-02' }).state;
  const again = Store.load(through050(changed, null, storage));
  assert.deepEqual(again.state.training, changed.training);
  assert.equal(again.state.training.plan, null, 'the archived plan does not come back');
});

test('restore after a downgrade: a goal changed in 0.5 stays, wiped or foreign data gets nothing, junk copies are ignored', () => {
  const other = Store.load(through050(F.halfRunner, v2 => { v2.profile.goalDistanceKm = 10; }));
  assert.deepEqual([other.state.profile.goalDistanceKm, other.state.profile.raceDate], [10, null], 'the race date belonged to another goal');
  assert.equal(other.state.training.plan.id, F.halfRunner.training.plan.id);
  const wiped = through050(F.halfRunner, v2 => { v2.runHistory = []; });
  const empty = Store.load(wiped);
  assert.deepEqual(empty.state.training, Store.DEFAULT_TRAINING(), 'data deleted in 0.5 stays deleted');
  assert.equal(empty.restoredKey, null);
  const noRuns = F.ownerV2;
  noRuns.runHistory = [];
  const reset = through050(Store.recordScreening(noRuns, { answers: [true, false, false, false, false, false, false] }, { today: '2026-12-01' }).state, v2 => { v2.profile = { onboarded: false }; });
  assert.equal(Store.load(reset).state.training.safety.screening, null);
  for (const junk of ['{', '[]', 'null', '{"schemaVersion":4}', '{"schemaVersion":2,"training":{}}']) {
    const s = memoryStorage({ 'veyvo-state': JSON.stringify(ownerState()), 'veyvo-state-backup-v3': junk });
    const r = Store.load(s);
    assert.deepEqual(r.state, Store.migrate(ownerState()), junk);
    assert.equal(r.restoredKey, null);
    assert.equal(s.map.get('veyvo-state-backup-v3'), junk);
  }
  // a manual run 0.5 merged with its Strava twin: the training data follows the new id
  const twin = Store.addRun(F.halfRunner, { date: '2026-11-30', distance: 5, time: '25:00', type: 'race' }, { today: '2026-12-01', id: 'm-race' }).state;
  const fit = Store.acceptFitness(twin, { score: 39, source: 'race', runIds: ['m-race'] }, { today: '2026-12-01' }).state;
  const merged = Store.load(through050(fit, v2 => {
    v2.runHistory = plain(Old.importStravaRuns(v2, [{ id: 'strava-5', source: 'strava', stravaActivityId: '5', date: '2026-11-30', startTime: '09:00', type: 'run', distance: 5.01, movingSeconds: 1502 }]).state.runHistory);
  }));
  assert.ok(merged.state.runHistory.some(r => r.id === 'strava-5'));
  assert.deepEqual(merged.state.training.fitness.at(-1).runIds, ['strava-5']);
});

test('a full storage: copies of converted data go before a save fails, the v1 and corrupt copies never do', () => {
  const limited = (initial, limit) => {
    const s = memoryStorage(initial);
    const set = s.setItem;
    s.setItem = (k, v) => {
      let total = 0;
      for (const [key, value] of s.map) if (key !== k) total += key.length + value.length;
      if (total + k.length + String(v).length > limit) throw Object.assign(new Error('full'), { name: 'QuotaExceededError' });
      set(k, v);
    };
    return s;
  };
  const state = Store.migrate(ownerState());
  const size = JSON.stringify(state).length;
  const initial = { 'veyvo-state': 'x', 'veyvo-state-backup-v1': 'one', 'veyvo-state-corrupt-20261101000000': 'bad', 'veyvo-state-backup-v2': 'y'.repeat(size), 'veyvo-state-backup-v2-2': 'z'.repeat(50) };
  const roomy = limited(initial, size + 400);
  const saved = Store.save(roomy, state);
  assert.deepEqual([saved.ok, saved.dropped], [true, ['veyvo-state-backup-v2-2', 'veyvo-state-backup-v2']]);
  assert.equal(roomy.map.get('veyvo-state-backup-v1'), 'one');
  assert.equal(roomy.map.get('veyvo-state-corrupt-20261101000000'), 'bad');
  const tight = limited(initial, size - 200);
  tight.setItem = (o => (k, v) => { if (k === 'veyvo-state') throw Object.assign(new Error('full'), { name: 'QuotaExceededError' }); o(k, v); })(tight.setItem);
  assert.deepEqual(Store.save(tight, state), { ok: false, error: 'storage-full' });
  assert.equal(tight.map.get('veyvo-state-backup-v2-2'), 'z'.repeat(50), 'nothing is lost when it never fits');
  const v3 = limited({ 'veyvo-state': 'x', 'veyvo-state-backup-v3': 'y'.repeat(size) }, size + 200);
  assert.equal(Store.save(v3, state).error, 'storage-full', 'an unused v3 copy stays');
  assert.deepEqual(Store.save(v3, state, { release: 'veyvo-state-backup-v3' }).dropped, ['veyvo-state-backup-v3']);
  // an unreadable or full storage at load: reported, the app still starts
  const noRoom = limited({ 'veyvo-state': JSON.stringify(ownerState()) }, JSON.stringify(ownerState()).length + 100);
  const r = Store.load(noRoom);
  assert.ok(codes(r.warnings).includes('migration-backup-failed'));
  assert.equal(r.backupKey, null);
});

// ---------------------------------------------------------------- 4. backup merge of the training subtree

test('merge: the current plan wins, prediction logs are a union by id (current wins), fitness and overrides unite', () => {
  const current = F.halfRunner;
  const incoming = F.fitnessGoal;
  const entry = (raceDate, seconds) => ({ id: raceDate + '|10000', raceDate, meters: 10000, frozenAt: '2026-09-01', late: false, modelVersion: 'universal-2026-11-29',
    rulesVersion: 1, seconds, p50: [seconds - 60, seconds + 60], p80: [seconds - 120, seconds + 150], flags: [], result: null });
  current.training.predictions = [entry('2026-09-06', 2900)];
  incoming.training.predictions = [entry('2026-09-06', 3100), entry('2026-10-18', 3300)];
  const parsed = Store.parseBackup(Store.exportBackup(incoming, null, {}));
  const merged = Store.applyBackup(current, parsed, { mode: 'merge' }).state.training;
  assert.equal(merged.plan.id, current.training.plan.id, 'current plan A stays');
  assert.deepEqual(merged.predictions.map(p => [p.id, p.seconds]), [['2026-09-06|10000', 2900], ['2026-10-18|10000', 3300]]);
  assert.deepEqual(merged.fitness.map(f => [f.at, f.score]), [['2026-11-27', 35.77], ['2026-11-29', 38.31]], 'union by (at, score, source), sorted');
  assert.deepEqual(merged.overrides, incoming.training.overrides);
  assert.deepEqual(merged.intake, current.training.intake, 'current intake wins when set');
  const fresh = Store.applyBackup(Store.DEFAULT_STATE(), parsed, { mode: 'merge' }).state.training;
  assert.equal(fresh.plan.id, incoming.training.plan.id, 'no current plan: the backup plan comes in');
  assert.deepEqual(fresh.intake, incoming.training.intake);
  assert.deepEqual(fresh.safety, incoming.training.safety);
});

test('merge at the caps: every current entry stays, the newest incoming ones fill the room', () => {
  const day = i => F.addDays('2023-01-01', i);
  const past = i => ({ id: 'p' + i, goal: { type: 'race', meters: 5000, raceDate: null, targetSeconds: null }, startDate: day(i * 100), endDate: null, status: 'archived' });
  const range = (from, to, make) => Array.from({ length: to - from }, (_, i) => make(from + i));
  const prediction = i => ({ id: day(i) + '|10000', raceDate: day(i), meters: 10000, frozenAt: day(i), late: false, seconds: 3000, p50: [2900, 3100], p80: [2800, 3200], result: null });
  const current = Store.DEFAULT_STATE(), backup = Store.DEFAULT_STATE();
  current.training.history = range(6, 24, past);
  backup.training.history = range(1, 16, past);
  current.training.overrides = range(500, 1000, i => ({ date: day(i), kind: 'skip', at: day(i) }));
  backup.training.overrides = range(0, 500, i => ({ date: day(i), kind: 'skip', at: day(i) }));
  current.training.dismissed = range(0, 200, i => ({ key: 'c' + i, at: day(i) }));
  backup.training.dismissed = range(0, 200, i => ({ key: 'b' + i, at: day(i + 500) }));
  current.training.predictions = range(300, 490, prediction);
  backup.training.predictions = range(0, 200, prediction);
  current.ignoredStravaIds = range(0, 5000, i => 'c' + i);
  backup.ignoredStravaIds = range(0, 5000, i => 'b' + i);
  const m = Store.applyBackup(current, { ok: true, state: backup }, { mode: 'merge' }).state;
  assert.deepEqual(m.training.history.map(e => e.id), ['p4', 'p5'].concat(range(6, 24, i => 'p' + i)), 'sorted by start, two newest incoming');
  assert.deepEqual(m.training.overrides, current.training.overrides);
  assert.deepEqual(m.training.dismissed, current.training.dismissed);
  assert.deepEqual(m.training.predictions, range(190, 200, prediction).concat(current.training.predictions));
  assert.deepEqual(m.ignoredStravaIds, current.ignoredStravaIds);
  assert.deepEqual(Store.migrate(m), m);
  assert.deepEqual(Store.applyBackup(m, { ok: true, state: m }, { mode: 'merge' }).state, m);
});

test('merging runs that change their id keeps the training data pointing at them', () => {
  const start = Store.addRun(F.halfRunner, { date: '2026-11-30', distance: 5, time: '25:00', type: 'race' }, { today: '2026-12-01', id: 'm-race' }).state;
  let s = Store.acceptFitness(start, { score: 39, source: 'race', runIds: ['m-race', 'strava-5'] }, { today: '2026-12-01' }).state;
  s = Store.declineProposal(s, 'anchor:m-race', { today: '2026-12-01' }).state;
  s = Store.declineProposal(s, 'initial:m-other', { today: '2026-12-01' }).state;
  const entry = { id: '2026-11-30|5000', raceDate: '2026-11-30', meters: 5000, frozenAt: '2026-11-25', late: false, seconds: 1500, p50: [1480, 1530], p80: [1450, 1560],
    anchor: { runIds: ['m-race'], meters: 5000 }, result: { runId: 'm-race', seconds: 1500, residual: 0, course: null, allOut: null } };
  s = Store.freezePrediction(s, entry).state;
  const before = plain(s);
  const strava = { id: 'strava-5', source: 'strava', stravaActivityId: '5', date: '2026-11-30', startTime: '09:00', type: 'run', distance: 5.01, movingSeconds: 1502 };
  const after = Store.importStravaRuns(s, [strava]).state;
  assert.deepEqual(plain(s), before, 'the input is not mutated');
  assert.deepEqual(after.training.fitness.at(-1).runIds, ['strava-5']);
  assert.deepEqual(after.training.dismissed.map(d => d.key), ['anchor:strava-5', 'initial:m-other']);
  assert.equal(after.training.predictions[0].result.runId, 'strava-5');
  assert.deepEqual(after.training.predictions[0].anchor.runIds, ['strava-5']);
  assert.deepEqual(Store.migrate(after), after);
  // the same through a backup, in both directions
  const stravaOnly = Store.importStravaRuns(Store.DEFAULT_STATE(), [strava]).state;
  for (const [cur, inc] of [[stravaOnly, s], [s, stravaOnly]]) {
    const m = Store.applyBackup(cur, { ok: true, state: inc }, { mode: 'merge' }).state;
    assert.deepEqual(m.training.fitness.at(-1).runIds, ['strava-5']);
    assert.equal(m.training.predictions[0].result.runId, 'strava-5');
    assert.ok(m.training.dismissed.some(d => d.key === 'anchor:strava-5'));
  }
  assert.equal(Store.importStravaRuns(after, [strava]).state, after, 'nothing changes the second time');
});

// ---------------------------------------------------------------- 5. feedback survives twin merges

test('heart rate cleared on an imported run stays cleared; a typed value ends that', () => {
  const row = { healthId: '6F1C2A90-4B7E-4D21-9C3A-0000000AA001', date: '2026-11-29', startTime: '09:00', distanceKm: 5, movingSeconds: 1500, averageHeartrate: 150, maxHeartrate: 231, sourceName: 'Watch' };
  const today = '2026-11-30';
  const first = Store.importHealthRuns(Store.DEFAULT_STATE(), [row], {}).state;
  const id = first.runHistory[0].id;
  const cleared = Store.updateRun(first, id, { maxHeartrate: null, averageHeartrate: null }, { today });
  assert.deepEqual([cleared.run.averageHeartrate, cleared.run.maxHeartrate, cleared.run.hrCleared], [null, undefined, ['averageHeartrate', 'maxHeartrate']]);
  assert.deepEqual(Store.migrate(cleared.state), cleared.state);
  const again = Store.importHealthRuns(cleared.state, [row], {});
  assert.deepEqual([again.updated, again.unchanged], [0, 1]);
  assert.deepEqual(again.state.runHistory, cleared.state.runHistory);
  // a Strava copy of the same run keeps it cleared, and so does a re-sync of it
  const strava = { id: 'strava-8', source: 'strava', stravaActivityId: '8', date: '2026-11-29', startTime: '09:00', type: 'run', distance: 5, movingSeconds: 1500, averageHeartrate: 151, maxHeartrate: 230 };
  const withStrava = Store.importStravaRuns(again.state, [strava]).state;
  assert.deepEqual([withStrava.runHistory.length, withStrava.runHistory[0].averageHeartrate, withStrava.runHistory[0].maxHeartrate], [1, null, undefined]);
  assert.equal(Store.importStravaRuns(withStrava, [strava]).updated, 0);
  const typed = Store.updateRun(withStrava, 'strava-8', { maxHeartrate: 186 }, { today });
  assert.deepEqual([typed.run.maxHeartrate, typed.run.hrCleared], [186, ['averageHeartrate']]);
  assert.equal(Store.importStravaRuns(typed.state, [strava]).state.runHistory[0].maxHeartrate, 186);
  assert.deepEqual(Store.applyUndo(cleared.state, cleared.undo).state, first);
  // a run never imported has nothing to protect; a malformed list is reported and dropped
  const manual = Store.addRun(Store.DEFAULT_STATE(), { date: '2026-11-29', distance: 5, time: '25:00', maxHeartrate: 231 }, { today, id: 'm-1' }).state;
  assert.equal('hrCleared' in Store.updateRun(manual, 'm-1', { maxHeartrate: null }, { today }).run, false);
  const warnings = [];
  const odd = Store.normalizeRun(Object.assign({}, manual.runHistory[0], { hrCleared: 'x', hrOwn: ['maxHeartrate'] }), { warnings });
  assert.deepEqual([codes(warnings), 'hrCleared' in odd, 'hrOwn' in odd], [['run-field-invalid'], false, false]);
});

test('heart-rate provenance: what Apple Health filled is told apart from what the runner or Strava had', () => {
  const Runs = require('../src/core/runs-model.js');
  const row = { healthId: '6F1C2A90-4B7E-4D21-9C3A-0000000AA002', date: '2026-11-29', startTime: '09:00', distanceKm: 5, movingSeconds: 1500, averageHeartrate: 150, maxHeartrate: 181, sourceName: 'Watch' };
  const strava = { id: 'strava-8', source: 'strava', stravaActivityId: '8', date: '2026-11-29', startTime: '09:00', type: 'run', distance: 5, movingSeconds: 1500, averageHeartrate: 151 };
  const sources = run => [Runs.heartRateSource(run, 'averageHeartrate'), Runs.heartRateSource(run, 'maxHeartrate')];
  const health = Store.importHealthRuns(Store.DEFAULT_STATE(), [row], {}).state;
  assert.deepEqual(sources(health.runHistory[0]), ['health', 'health']);
  const onStrava = Store.importStravaRuns(Store.DEFAULT_STATE(), [strava]).state;
  assert.deepEqual(sources(onStrava.runHistory[0]), ['strava', null]);
  // either order: the average is Strava's own, the peak came from Apple Health
  for (const s of [Store.importHealthRuns(onStrava, [row], {}).state, Store.importStravaRuns(health, [strava]).state]) {
    assert.equal(s.runHistory.length, 1);
    assert.deepEqual([s.runHistory[0].id, s.runHistory[0].averageHeartrate, s.runHistory[0].maxHeartrate], ['strava-8', 151, 181]);
    assert.deepEqual(s.runHistory[0].hrOwn, ['averageHeartrate']);
    assert.deepEqual(sources(s.runHistory[0]), ['strava', 'health']);
    assert.deepEqual(Store.migrate(s), s);
    const typed = Store.updateRun(s, 'strava-8', { maxHeartrate: 184 }, { today: '2026-11-30' });
    assert.deepEqual(sources(typed.run), ['strava', 'strava'], 'a typed value is not Health data');
    assert.deepEqual(sources(Store.importHealthRuns(typed.state, [row], {}).state.runHistory[0]), ['strava', 'strava']);
  }
  // 0.5 merged the copies without recording it: the safe answer, until Strava confirms its own value
  const legacy = Store.migrate({ schemaVersion: 2, runHistory: [Object.assign({}, strava, { healthId: row.healthId })] });
  assert.deepEqual(sources(legacy.runHistory[0]), ['health', null]);
  assert.deepEqual(sources(Store.importStravaRuns(legacy, [strava]).state.runHistory[0]), ['strava', null]);
  assert.equal(sources({ id: 'm-1', source: 'manual', averageHeartrate: 140 })[0], 'manual');
});

test('a manual run with feedback merged with its Strava or Health twin keeps the feedback, in either order', () => {
  const manual = { id: 'm-1', source: 'manual', date: '2026-12-01', startTime: null, type: 'tempo', distance: 8, movingSeconds: 2700, effort: 7, note: '',
    feel: 'harder', planSessionId: 'plan-2026-12-01', completion: 'partial', pain: { area: 'calf', level: 3 } };
  const strava = { id: 'strava-77', source: 'strava', stravaActivityId: '77', date: '2026-12-01', startTime: '17:45', type: 'run', distance: 8.02, movingSeconds: 2710,
    effort: null, note: '', name: 'Tempo', averageHeartrate: 166, maxHeartrate: 181, elevationGain: 30 };
  for (const [a, b] of [[manual, strava], [strava, manual]]) {
    const r = Store.mergeRuns([a], [b]);
    assert.equal(r.runs.length, 1);
    const run = r.runs[0];
    assert.equal(run.id, 'strava-77');
    assert.equal(run.feel, 'harder');
    assert.equal(run.planSessionId, 'plan-2026-12-01');
    assert.equal(run.completion, 'partial');
    assert.deepEqual(run.pain, { area: 'calf', level: 3 });
    assert.equal(run.maxHeartrate, 181, 'the Strava peak comes along');
    assert.equal(run.movingSeconds, 2700, 'the typed time still wins');
  }
  const healthRow = { healthId: '6F1C2A90-4B7E-4D21-9C3A-000000051000', date: '2026-12-01', startTime: '17:46', distanceKm: 8.01, movingSeconds: 2705, averageHeartrate: 165, maxHeartrate: 182, sourceName: 'Garmin Connect' };
  const s1 = Store.importHealthRuns(Store.migrate({ schemaVersion: 3, runHistory: [manual] }), [healthRow], {}).state;
  assert.equal(s1.runHistory.length, 1);
  assert.deepEqual([s1.runHistory[0].feel, s1.runHistory[0].planSessionId, s1.runHistory[0].maxHeartrate], ['harder', 'plan-2026-12-01', 182]);
  const health = Store.healthRunFrom(healthRow);
  const s2 = Store.mergeRuns([health], [manual]).runs;
  assert.equal(s2.length, 1);
  assert.deepEqual([s2[0].id, s2[0].feel, s2[0].completion], ['m-1', 'harder', 'partial']);
});

test('run feedback fields: optional, validated, invalid values become null with run-field-invalid', () => {
  const base = { id: 'm-1', source: 'manual', date: '2026-12-01', startTime: null, type: 'easy', distance: 8, movingSeconds: 2900, effort: 4, note: '' };
  assert.deepEqual(Store.normalizeRun(base, { warnings: [] }), base, 'absent fields stay absent');
  const all = Object.assign({}, base, { feel: 'asPlanned', completion: 'full', pain: null, course: 'hard', allOut: false, planSessionId: 'plan-2026-12-01' });
  assert.deepEqual(Store.normalizeRun(all, { warnings: [] }), all);
  const warnings = [];
  const bad = Store.normalizeRun(Object.assign({}, base, { feel: 'meh', completion: 'half', pain: { area: 'back', level: 3 }, course: 'flat', allOut: 'yes', planSessionId: 'plan-2026-13-01', extra: { kept: true } }), { warnings });
  assert.deepEqual([bad.feel, bad.completion, bad.pain, bad.course, bad.allOut, bad.planSessionId], [null, null, null, null, null, null]);
  assert.deepEqual(warnings.filter(w => w.code === 'run-field-invalid').map(w => w.field).sort(), ['allOut', 'completion', 'course', 'feel', 'pain', 'planSessionId']);
  assert.deepEqual(bad.extra, { kept: true }, 'unknown extras are kept');
  assert.deepEqual(Store.normalizeRun(Object.assign({}, base, { pain: { area: 'knee', level: '' } }), {}).pain, { area: 'knee', level: null });

  const today = '2026-12-02';
  const ok = Store.validateRun({ date: '2026-12-01', distance: 8, time: '48:20', type: 'tempo', feel: 'harder', completion: 'partial', pain: { area: 'foot', level: 2 },
    course: 'normal', allOut: false, planSessionId: 'plan-2026-11-30', averageHeartrate: '162', maxHeartrate: 179 }, { today });
  assert.equal(ok.ok, true);
  assert.deepEqual([ok.run.feel, ok.run.planSessionId, ok.run.averageHeartrate, ok.run.maxHeartrate], ['harder', 'plan-2026-11-30', 162, 179], 'a moved session keeps its own id');
  const errs = input => Store.validateRun(Object.assign({ date: '2026-12-01', distance: 8, time: '48:20' }, input), { today }).errors;
  assert.deepEqual(errs({ feel: 'x' }), ['feel-invalid']);
  assert.deepEqual(errs({ completion: 1 }), ['completion-invalid']);
  assert.deepEqual(errs({ pain: { area: 'neck' } }), ['pain-invalid']);
  assert.deepEqual(errs({ course: 'steep' }), ['course-invalid']);
  assert.deepEqual(errs({ allOut: 'ano' }), ['all-out-invalid']);
  assert.deepEqual(errs({ planSessionId: 'plan-x' }), ['plan-session-invalid']);
  assert.deepEqual(errs({ averageHeartrate: 0 }), ['hr-invalid']);
  assert.deepEqual(errs({ averageHeartrate: 190, maxHeartrate: 180 }), ['hr-invalid']);
  assert.deepEqual(errs({ maxHeartrate: 301 }), ['hr-invalid']);

  const state = Store.migrate({ schemaVersion: 3, runHistory: [base] });
  const fed = Store.updateRun(state, 'm-1', { feel: 'easier', completion: 'full', planSessionId: 'plan-2026-12-01', maxHeartrate: 171 }, { today });
  assert.equal(fed.ok, true);
  assert.deepEqual([fed.run.feel, fed.run.completion, fed.run.maxHeartrate, fed.run.distance], ['easier', 'full', 171, 8]);
  const cleared = Store.updateRun(fed.state, 'm-1', { feel: null, maxHeartrate: null }, { today });
  assert.equal(cleared.run.feel, null);
  assert.equal('maxHeartrate' in cleared.run, false, 'a cleared manual HR is not stored');
  assert.deepEqual(Store.migrate(cleared.state), cleared.state, 'edited runs stay normalized');
  assert.deepEqual(Store.applyUndo(fed.state, fed.undo).state, state);
});

// ---------------------------------------------------------------- 6. recovery readiness fields

test('recovery logs: the four readiness fields, a log with only resting HR or readiness is kept', () => {
  const warnings = [];
  const s = Store.migrateWithReport({ schemaVersion: 3, recoveryLogs: [
    { date: '2026-11-28', restingHr: 52 }, { date: '2026-11-29', readiness: 4 }, { date: '2026-11-30', restingHr: 300, fatigue: 3 },
    { date: '2026-12-01', ill: 'yes', pain: false, readiness: 9, note: 'x' }, { date: '2026-12-02', ill: true }
  ] });
  warnings.push(...s.warnings);
  assert.deepEqual(s.state.recoveryLogs.map(l => [l.date, l.restingHr, l.readiness, l.ill, l.pain, l.fatigue]), [
    ['2026-11-28', 52, null, null, null, null], ['2026-11-29', null, 4, null, null, null], ['2026-11-30', null, null, null, null, 3],
    ['2026-12-01', null, null, null, false, null], ['2026-12-02', null, null, true, null, null]
  ]);
  assert.deepEqual(warnings.filter(w => w.code === 'recovery-field-invalid').map(w => w.field), ['restingHr', 'readiness', 'ill']);
  assert.equal(Store.migrateWithReport({ schemaVersion: 3, recoveryLogs: [{ date: '2026-11-30', restingHr: 300 }] }).warnings.some(w => w.code === 'recovery-dropped'), true);
  for (const log of s.state.recoveryLogs) assert.deepEqual(Object.keys(log).sort(), ['date', 'fatigue', 'ill', 'note', 'pain', 'readiness', 'restingHr', 'sleepHours', 'soreness']);

  const today = '2026-12-02';
  const first = Store.upsertRecovery(Store.DEFAULT_STATE(), { date: today, readiness: 2 }, { today });
  assert.equal(first.ok, true);
  assert.deepEqual(first.log, { date: today, sleepHours: null, fatigue: null, soreness: null, note: '', readiness: 2, ill: null, pain: null, restingHr: null });
  const second = Store.upsertRecovery(first.state, { date: today, ill: false, pain: true, restingHr: '55' }, { today });
  assert.deepEqual([second.log.readiness, second.log.ill, second.log.pain, second.log.restingHr], [2, false, true, 55], 'undefined fields keep their values');
  const errors = log => Store.upsertRecovery(first.state, Object.assign({ date: today }, log), { today }).errors;
  assert.deepEqual(errors({ readiness: 6 }), ['readiness-invalid']);
  assert.deepEqual(errors({ readiness: 2.5 }), ['readiness-invalid']);
  assert.deepEqual(errors({ ill: 'no', pain: 1 }), ['readiness-invalid']);
  assert.deepEqual(errors({ restingHr: 29 }), ['resting-hr-invalid']);
  assert.deepEqual(Store.upsertRecovery(Store.DEFAULT_STATE(), { date: today, ill: false }, { today }).ok, true, 'one answer is a check-in');
  assert.deepEqual(Store.applyUndo(second.state, second.undo).state, first.state);
});

// ---------------------------------------------------------------- 7. profile goal fields

test('setProfile: goalType, raceDate (not in the past) and birthYear', () => {
  const state = deepFreeze(Store.migrate(ownerState()));
  const today = '2026-11-27';
  assert.deepEqual(Store.setProfile(state, { raceDate: '2026-11-01' }, { today }).errors, ['race-date-past']);
  assert.equal(Store.setProfile(state, { raceDate: '2026-11-01' }).ok, true, 'without today only the date format is checked');
  const race = Store.setProfile(state, { goalDistanceKm: 21.098, raceDate: '2027-04-11', birthYear: '1991' }, { today });
  assert.deepEqual([race.profile.goalType, race.profile.raceDate, race.profile.birthYear], ['race', '2027-04-11', 1991]);
  const fit = Store.setProfile(race.state, { goalType: 'fitness', targetSeconds: 1200 }, { today });
  assert.equal(fit.ok, true, 'a fitness goal may keep its target (the planner ignores it)');
  assert.deepEqual([fit.profile.goalType, fit.profile.raceDate, fit.profile.targetSeconds], ['fitness', null, 1200]);
  const errs = patch => Store.setProfile(state, patch, { today }).errors;
  assert.deepEqual(errs({ goalType: 'marathon' }), ['goal-type-invalid']);
  assert.deepEqual(errs({ raceDate: '2027-02-30' }), ['race-date-invalid']);
  assert.deepEqual(errs({ birthYear: 2020 }), ['birth-year-invalid'], 'at least 10 years old');
  assert.deepEqual(errs({ birthYear: 1899 }), ['birth-year-invalid']);
  assert.deepEqual(errs({ birthYear: 1990.5 }), ['birth-year-invalid']);
  assert.equal(Store.setProfile(state, { birthYear: null, raceDate: '' }, { today }).ok, true);
  assert.deepEqual(Store.applyUndo(race.state, race.undo).state, state);
  assert.deepEqual(Store.migrate(fit.state), fit.state);
});

// ---------------------------------------------------------------- 8. plan-engine helpers and their undo

test('every plan-engine helper validates its input and its undo token restores the previous state', () => {
  const today = '2026-12-01';
  const half = F.halfRunner;
  const plan = half.training.plan;
  const owner = deepFreeze(Store.migrate(F.ownerV2));
  const steps = [
    [owner, s => Store.setIntake(s, { level: 'runner', weeklyKm: '15,8', longestKm: 10.8, weeklyHours: 'lt5', injury: false }, { today })],
    [owner, s => Store.recordScreening(s, { answers: [false, false, false, true, false, false, false] }, { today })],
    [owner, s => Store.recordFirstMarathonAdvice(s, { today })],
    [owner, s => Store.startPlan(s, plan, { today: '2026-11-27' })],
    [deepFreeze(F.halfRunner), s => Store.archivePlan(s, { today })],
    [deepFreeze(F.halfRunner), s => Store.acceptFitness(s, { score: 40.234, source: 'test', runIds: ['strava-16024697'] }, { today })],
    [deepFreeze(F.halfRunner), s => Store.declineProposal(s, 'anchor:strava-16024697', { today })],
    [deepFreeze(F.halfRunner), s => Store.addOverride(s, { date: '2026-12-03', kind: 'move', to: '2026-12-04' }, { today })],
    [deepFreeze(F.fitnessGoal), s => Store.removeOverride(s, '2026-12-05', 'move')],
    [owner, s => Store.setProfile(s, { goalType: 'fitness' }, { today })],
    [owner, s => Store.upsertRecovery(s, { date: today, readiness: 3, restingHr: 50 }, { today })]
  ];
  for (const [state, step] of steps) {
    const r = step(state);
    assert.equal(r.ok, true, step.toString() + ' ' + JSON.stringify(r.errors));
    assert.notDeepEqual(r.state, state, 'it changed something: ' + step.toString());
    assert.deepEqual(Store.migrate(r.state), r.state, 'the result is normalized: ' + step.toString());
    assert.deepEqual(Store.applyUndo(r.state, r.undo).state, state, 'undo restores: ' + step.toString());
  }

  const intake = Store.setIntake(owner, { weeklyKm: 15.8, level: 'runner' }, { today }).state.training.intake;
  assert.deepEqual(intake, { level: 'runner', weeklyKm: 15.8, longestKm: null, weeklyHours: null, injury: null, at: today });
  assert.deepEqual(Store.setIntake(owner, { weeklyKm: 301 }, { today }).errors, ['intake-invalid']);
  assert.deepEqual(Store.setIntake(owner, { level: 'pro' }, { today }).errors, ['intake-invalid']);
  assert.deepEqual(Store.setIntake(owner, {}, {}).errors, ['today-invalid']);

  const screened = Store.recordScreening(owner, { answers: [false, false, false, false, false, false, false] }, { today });
  assert.deepEqual(screened.state.training.safety.screening, { version: 1, at: today, answers: [false, false, false, false, false, false, false], cleared: true });
  assert.equal(Store.recordScreening(owner, { answers: [false, true, false, false, false, false, false] }, { today }).screening.cleared, false);
  for (const answers of [[], [false], Array(8).fill(false), [false, false, false, 'no', false, false, false], null]) {
    assert.deepEqual(Store.recordScreening(owner, { answers }, { today }).errors, ['screening-invalid'], JSON.stringify(answers));
  }

  const started = Store.startPlan(owner, plan, { today: '2026-11-27' });
  assert.deepEqual(started.state.training.plan, plan);
  const second = Object.assign(plain(plan), { id: 'pl-2026-12-01-new', createdAt: '2026-12-01', startDate: '2026-12-07', test: null,
    weeks: plain(plan.weeks).slice(1).map((w, i) => Object.assign(w, { start: F.addDays('2026-12-07', 7 * i) })) });
  second.weeks[second.weeks.length - 1].start = F.addDays('2026-12-07', 7 * (second.weeks.length - 1));
  const replaced = Store.startPlan(started.state, second, { today });
  assert.equal(replaced.ok, true, JSON.stringify(replaced.errors));
  assert.equal(replaced.state.training.plan.id, 'pl-2026-12-01-new');
  assert.deepEqual(replaced.state.training.history, [{ id: plan.id, goal: plan.goal, startDate: plan.startDate, endDate: today, status: 'archived', test: { kind: plan.test.kind, sessionId: plan.test.sessionId } }]);
  assert.deepEqual(Store.migrate(plain(replaced.state)).training.history, replaced.state.training.history, 'the test day of an archived plan is kept');
  // remaking a plan for the same goal on the same day: ids stay unique, the old plan is archived
  const again = Store.startPlan(replaced.state, second, { today });
  assert.equal(again.state.training.plan.id, second.id + '-2');
  const third = Store.startPlan(again.state, second, { today });
  assert.equal(third.state.training.plan.id, second.id + '-3');
  assert.deepEqual(third.state.training.history.map(e => e.id).slice(-2), [second.id, second.id + '-2']);
  assert.equal(second.id.endsWith('-2'), false, 'the input is not mutated');
  assert.deepEqual(Store.startPlan(owner, Object.assign(plain(plan), { weeks: [] }), { today }).errors, ['plan-invalid']);
  assert.deepEqual(Store.archivePlan(owner, { today }).errors, ['plan-not-found']);
  const finished = Store.archivePlan(F.halfRunner, { today: '2027-04-20' }).state.training.history[0];
  assert.deepEqual([finished.status, finished.endDate], ['finished', '2027-04-11'], 'a race plan past its race week is finished');

  const accepted = Store.acceptFitness(F.halfRunner, { score: 40.234, source: 'test', runIds: ['strava-16024697'] }, { today });
  assert.deepEqual(accepted.entry, { at: today, score: 40.23, source: 'test', runIds: ['strava-16024697'], fromScore: 38.31 });
  const reverted = Store.acceptFitness(accepted.state, { source: 'revert' }, { today: '2026-12-02' });
  assert.deepEqual([reverted.entry.score, reverted.entry.fromScore, reverted.entry.source], [38.31, 40.23, 'revert']);
  assert.deepEqual(Store.acceptFitness(F.halfRunner, { score: 'x', source: 'test' }, { today }).errors, ['fitness-invalid']);
  assert.deepEqual(Store.acceptFitness(F.halfRunner, { score: 40, source: 'guess' }, { today }).errors, ['fitness-invalid']);
  assert.deepEqual(Store.acceptFitness(F.ownerV2, { source: 'revert' }, { today }).errors, ['fitness-invalid'], 'nothing to revert to');

  const declined = Store.declineProposal(Store.declineProposal(F.halfRunner, 'trend:2026-11-30', { today }).state, 'trend:2026-11-30', { today: '2026-12-02' });
  assert.deepEqual(declined.state.training.dismissed, [{ key: 'trend:2026-11-30', at: '2026-12-02' }], 'one entry per key');
  assert.deepEqual(Store.declineProposal(F.halfRunner, '', { today }).errors, ['proposal-invalid']);

  const moved = Store.addOverride(F.fitnessGoal, { date: '2026-12-05', kind: 'move', to: '2026-12-07' }, { today: '2026-12-03' });
  assert.deepEqual(moved.state.training.overrides, [{ date: '2026-12-05', kind: 'move', to: '2026-12-07', at: '2026-12-03' }], 'the same date and kind is replaced');
  const shortened = Store.addOverride(moved.state, { date: '2026-12-05', kind: 'shorten', reason: 'readinessYellow' }, { today: '2026-12-03' });
  assert.equal(shortened.state.training.overrides.length, 2);
  for (const bad of [{ date: '2026-12-05', kind: 'move' }, { date: '2026-12-05', kind: 'move', to: '2026-12-05' }, { date: 'x', kind: 'skip' }, { date: '2026-12-05', kind: 'later' }, { date: '2026-12-05', kind: 'skip', reason: 'two words' }]) {
    assert.deepEqual(Store.addOverride(F.fitnessGoal, bad, { today }).errors, ['override-invalid'], JSON.stringify(bad));
  }
  assert.deepEqual(Store.removeOverride(F.fitnessGoal, '2026-12-06').errors, ['override-not-found']);
});

test('freezePrediction is idempotent by id; attachPredictionResult records the result once', () => {
  const entry = { id: '2027-04-11|21097.5', raceDate: '2027-04-11', meters: 21097.5, frozenAt: '2027-04-04', late: false, modelVersion: 'universal-2026-11-29', rulesVersion: 1,
    anchor: null, weeklyKm: 44, seconds: 7107, p50: [6929, 7391], p80: [6680, 7676], lowConfidence: false, outOfRange: false, flags: [], personalBias: 0,
    shadow: { riegel106: 6942, danielsGilbert: 6980 }, result: null };
  const first = Store.freezePrediction(F.halfRunner, entry);
  assert.equal(first.ok, true);
  assert.equal(first.added, true);
  assert.equal(first.undo, null, 'bookkeeping has no undo');
  assert.deepEqual(first.state.training.predictions, [entry]);
  const again = Store.freezePrediction(first.state, Object.assign({}, entry, { seconds: 1 }));
  assert.equal(again.added, false);
  assert.equal(again.state, first.state, 'unchanged state object');
  assert.deepEqual(Store.freezePrediction(F.halfRunner, Object.assign({}, entry, { p50: [1] })).errors, ['prediction-invalid']);
  const result = { runId: 'strava-1', seconds: 7060, residual: Math.log(7060 / 7107), course: 'normal', allOut: true };
  const attached = Store.attachPredictionResult(first.state, entry.id, result);
  assert.equal(attached.changed, true);
  assert.deepEqual(attached.state.training.predictions[0].result, result);
  assert.equal(Store.attachPredictionResult(attached.state, entry.id, result).changed, false);
  const corrected = Store.attachPredictionResult(attached.state, entry.id, Object.assign({}, result, { seconds: 7000 }));
  assert.deepEqual([corrected.changed, corrected.state.training.predictions[0].result.seconds], [true, 7000]);
  const gone = Store.attachPredictionResult(attached.state, entry.id, null);
  assert.equal(gone.changed, true);
  assert.deepEqual(gone.state.training.predictions, [entry], 'null clears the result');
  assert.equal(Store.attachPredictionResult(gone.state, entry.id, null).changed, false);
  assert.deepEqual(Store.attachPredictionResult(first.state, 'nope', null).errors, ['prediction-invalid']);
  assert.deepEqual(Store.attachPredictionResult(first.state, 'nope', result).errors, ['prediction-invalid']);
  assert.deepEqual(Store.attachPredictionResult(first.state, entry.id, { runId: 'x' }).errors, ['prediction-invalid']);
  assert.deepEqual(Store.migrate(attached.state), attached.state);
});

test('the "singles" choice: live on the plan, kept on the intake for the next plan, only with 5-8.5 hours', () => {
  const today = '2026-12-01';
  const base = Store.setIntake(F.halfRunner, { weeklyHours: '5to8' }, { today }).state;
  assert.equal('singles' in base.training.intake, false, 'absent until it is chosen');
  const on = Store.setIntake(base, { singles: true }, { today });
  assert.equal(on.intake.singles, true);
  assert.deepEqual(Store.migrate(on.state), on.state);
  assert.equal(Store.setIntake(on.state, { weeklyHours: 'lt5' }, { today }).intake.singles, false);
  assert.equal('singles' in Store.setIntake(on.state, { singles: null }, { today }).intake, false);
  assert.deepEqual(Store.setIntake(base, { singles: 'yes' }, { today }).errors, ['intake-invalid']);
  const plan = Object.assign(plain(F.halfRunner.training.plan), { id: 'pl-singles' });
  plan.inputs.weeklyHours = '5to8';
  plan.inputs.singles = true;
  const started = Store.startPlan(base, plan, { today });
  assert.equal(started.state.training.intake.singles, true, 'startPlan keeps the choice');
  // Settings edits the plan's inputs: the live switch is what the next plan gets
  const off = plain(started.state);
  off.training.plan.inputs.singles = false;
  const ended = Store.archivePlan(off, { today });
  assert.equal(ended.state.training.intake.singles, false);
  assert.deepEqual(Store.applyUndo(started.state, started.undo).state, base);
  assert.deepEqual(Store.migrate(ended.state), ended.state);
});

test('applyUndo op batch takes back one action only, all or nothing', () => {
  const today = '2026-12-01';
  const base = deepFreeze(F.halfRunner);
  const a = Store.setProfile(base, { name: 'Nové jméno' }, { today });
  const b = Store.updateRun(a.state, base.runHistory[0].id, { allOut: true }, { today });
  const c = Store.setIntake(b.state, { injury: true }, { today });
  const token = { op: 'batch', steps: [a.undo, b.undo, c.undo] };
  const meanwhile = Store.upsertRecovery(c.state, { date: today, readiness: 3 }, { today }).state;
  const undone = Store.applyUndo(meanwhile, token);
  assert.equal(undone.ok, true);
  assert.deepEqual(undone.state, Store.upsertRecovery(base, { date: today, readiness: 3 }, { today }).state, 'the check-in stays');
  for (const steps of [[a.undo, null], [a.undo, { op: 'x' }], [a.undo, token]]) {
    const r = Store.applyUndo(meanwhile, { op: 'batch', steps });
    assert.deepEqual([r.ok, r.state === meanwhile], [false, true]);
  }
});

// ---------------------------------------------------------------- 9. malformed training

test('a malformed plan is dropped with plan-dropped (record kept); the rest of training stays', () => {
  const base = F.halfRunner;
  const notMonday = plain(base); notMonday.training.plan.weeks[3].start = '2026-12-22';
  const tooLong = plain(base); tooLong.training.plan.weeks = Array.from({ length: 70 }, (_, i) => ({ start: F.addDays('2026-11-30', 7 * i), phase: 'base', kind: 'build', plannedKm: 30, plannedLongKm: 10 }));
  const badKind = plain(base); badKind.training.plan.weeks[0].kind = 'party';
  const badTest = plain(base); badTest.training.plan.test = { kind: 'vo2max', sessionId: 'plan-2026-11-29' };
  const notObject = plain(base); notObject.training.plan = 'my plan';
  const noMeters = plain(base); noMeters.training.plan.goal.meters = null;
  const tiny = plain(base); tiny.training.plan.goal.meters = 400;
  for (const [state, reason] of [[noMeters, 'goal-meters'], [tiny, 'goal-meters'], [notMonday, 'week-start'], [tooLong, 'weeks'], [badKind, 'week-kind'], [badTest, 'test'], [notObject, 'not-object']]) {
    const report = Store.migrateWithReport(state);
    const dropped = report.warnings.filter(w => w.code === 'plan-dropped');
    assert.equal(dropped.length, 1, reason);
    assert.equal(dropped[0].reason, reason);
    assert.deepEqual(dropped[0].record, state.training.plan, 'the dropped plan travels in the warning');
    assert.equal(report.state.training.plan, null);
    for (const key of ['intake', 'safety', 'fitness', 'history', 'dismissed', 'overrides', 'predictions']) assert.deepEqual(report.state.training[key], base.training[key], key);
    assert.deepEqual(report.state.runHistory, base.runHistory);
  }
  const junk = Store.migrateWithReport(Object.assign(plain(base), { training: { intake: 'x', safety: { screening: { answers: [true] } }, fitness: [{ at: 'x' }, base.training.fitness[0]],
    overrides: 5, dismissed: [{ key: 'a', at: '2026-12-01' }, { key: 'a', at: '2026-12-02' }], predictions: [{ id: 'x' }], coach: 1 } }));
  assert.deepEqual(junk.state.training.intake, Store.DEFAULT_TRAINING().intake);
  assert.equal(junk.state.training.safety.screening, null);
  assert.deepEqual(junk.state.training.fitness, base.training.fitness);
  assert.deepEqual(junk.state.training.overrides, []);
  assert.deepEqual(junk.state.training.dismissed, [{ key: 'a', at: '2026-12-02' }]);
  assert.deepEqual(junk.state.training.predictions, []);
  assert.deepEqual(codes(junk.warnings).sort(), ['list-invalid', 'screening-dropped', 'state-key-dropped', 'training-entry-dropped', 'training-entry-dropped', 'training-field-invalid'].sort());
  const caps = Store.migrateWithReport({ schemaVersion: 3, training: { dismissed: Array.from({ length: 250 }, (_, i) => ({ key: 'k' + i, at: '2026-12-01' })) } });
  assert.equal(caps.state.training.dismissed.length, 200);
  assert.equal(caps.state.training.dismissed[0].key, 'k50', 'the newest are kept');
  assert.ok(codes(caps.warnings).includes('training-list-truncated'));
  const screening = Store.migrate({ schemaVersion: 3, training: { safety: { screening: { version: 1, at: '2026-11-27', answers: [false, false, false, false, false, false, true], cleared: true } } } });
  assert.equal(screening.training.safety.screening.cleared, false, 'cleared always follows the answers');
});

// ---------------------------------------------------------------- texts

test('the new store codes have Czech and English texts', () => {
  const I18n = require('../src/core/i18n.js');
  I18n.register('store', Store.MESSAGES);
  assert.deepEqual(I18n.audit('store').missing, { cs: [], en: [] });
  const codesNeeded = ['goal-type-invalid', 'race-date-invalid', 'race-date-past', 'birth-year-invalid', 'intake-invalid', 'screening-invalid', 'plan-invalid',
    'plan-not-found', 'fitness-invalid', 'proposal-invalid', 'override-invalid', 'override-not-found', 'prediction-invalid', 'feel-invalid', 'completion-invalid',
    'pain-invalid', 'course-invalid', 'all-out-invalid', 'plan-session-invalid', 'hr-invalid', 'readiness-invalid', 'resting-hr-invalid',
    'planner-missing', 'planner-failed', 'test-date-invalid', 'test-date-blocked'];
  for (const code of codesNeeded) for (const loc of ['cs', 'en']) assert.ok(Store.MESSAGES[loc].error[code], loc + ' ' + code);
  for (const key of ['planCreated', 'planArchived', 'pacesUpdated', 'proposalDeclined', 'overrideSaved', 'trainingRestored', 'migrationBackupFailed', 'copiesDropped']) for (const loc of ['cs', 'en']) assert.ok(Store.MESSAGES[loc].notice[key], loc + ' ' + key);
  const all = JSON.stringify(Store.MESSAGES);
  for (const word of ['VDOT', 'výběh', 'PAR-Q']) assert.ok(!all.includes(word), word);
});

test('acceptFitness keeps the basis of the paces (fromMeters, weeklyKm); revert restores it (M12)', () => {
  const today = '2027-01-10';
  let s = Store.DEFAULT_STATE();
  s = Store.acceptFitness(s, { score: 38.31, source: 'initial', runIds: ['a'], fromMeters: 21097.5, weeklyKm: 41.5 }, { today: '2026-12-01' }).state;
  assert.deepEqual(s.training.fitness[0], { at: '2026-12-01', score: 38.31, source: 'initial', runIds: ['a'], fromScore: null, fromMeters: 21097.5, weeklyKm: 41.5 });
  s = Store.acceptFitness(s, { score: 40, source: 'race', runIds: ['b'], fromMeters: 10000, weeklyKm: 45 }, { today }).state;
  s = Store.acceptFitness(s, { source: 'revert' }, { today }).state;
  assert.deepEqual([s.training.fitness[2].score, s.training.fitness[2].fromMeters, s.training.fitness[2].weeklyKm], [38.31, 21097.5, 41.5]);
  assert.deepEqual(Store.migrate(s), s, 'fixed point');
  s.training.fitness[0].fromMeters = 'x';
  s.training.fitness[0].weeklyKm = -5;
  const clean = Store.migrate(s).training.fitness[0];
  assert.ok(!('fromMeters' in clean) && !('weeklyKm' in clean), 'invalid values are dropped, the entry stays');
});

test('updatePlan saves an applied proposal in place, with the running days and one undo', () => {
  const today = '2026-12-01';
  const s = F.halfRunner;
  const plan = JSON.parse(JSON.stringify(s.training.plan));
  plan.inputs.days = [1, 2, 3, 5, 6];
  plan.doseAt = today;
  const r = Store.updatePlan(s, plan, { today });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.deepEqual([r.state.training.plan.id, r.state.training.plan.doseAt, r.state.profile.days], [plan.id, today, [1, 2, 3, 5, 6]]);
  assert.deepEqual(r.state.training.history, s.training.history, 'no history entry: the same plan');
  const back = Store.applyUndo(r.state, r.undo);
  assert.deepEqual([back.state.profile.days, back.state.training.plan.inputs.days], [s.profile.days, s.training.plan.inputs.days]);
  assert.deepEqual(Store.updatePlan(s, Object.assign({}, plan, { id: 'other' }), { today }).errors, ['plan-invalid']);
  assert.deepEqual(Store.updatePlan(F.ownerV2, plan, { today }).errors, ['plan-not-found']);
  assert.deepEqual(Store.updatePlan(s, plan, {}).errors, ['today-invalid']);
});

test('startPlan drops the choices made for days ahead in the plan it replaces', () => {
  const today = '2026-12-10';
  const s = F.halfRunner;
  s.training.overrides = [{ date: '2026-12-01', kind: 'skip', at: '2026-12-01' }, { date: '2026-12-08', kind: 'move', to: '2026-12-11', at: '2026-12-08' }, { date: '2026-12-15', kind: 'easy', at: '2026-12-09' }];
  const r = Store.startPlan(s, s.training.plan, { today });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.state.training.overrides.map(o => o.date), ['2026-12-01']);
});

test('takeRawCopies / putRawCopies: delete all data leaves no raw copy behind, Undo brings them back', () => {
  const map = new Map([['veyvo-state', '{}'], ['veyvo-state-backup-v1', 'a'], ['veyvo-state-backup-v3-2', 'b'], ['veyvo-state-corrupt-2026', 'c'], ['veyvo-pre-run-v1', 'n']]);
  const storage = { get length() { return map.size; }, key: i => Array.from(map.keys())[i], getItem: k => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, v), removeItem: k => map.delete(k) };
  const copies = Store.takeRawCopies(storage);
  assert.deepEqual(Array.from(map.keys()), ['veyvo-state', 'veyvo-pre-run-v1']);
  Store.putRawCopies(storage, copies);
  assert.equal(map.get('veyvo-state-corrupt-2026'), 'c');
  assert.equal(map.size, 5);
  assert.deepEqual(Store.takeRawCopies(null), {});
});

// ---------------------------------------------------------------- B5: an Apple Health heart rate never becomes shareable
const HID = 'AAAAAAAA-0000-4000-8000-000000000001';
const healthRow = extra => Object.assign({ healthId: HID, startDate: '2026-11-27T06:15:00Z', date: '2026-11-27', startTime: '07:15', distanceKm: 5.01, movingSeconds: 1394, averageHeartrate: 167.6, maxHeartrate: 184.4, sourceName: 'Garmin Connect' }, extra);
const hrSources = run => { const Runs = require('../src/core/runs-model.js'); return [Runs.heartRateSource(run, 'averageHeartrate'), Runs.heartRateSource(run, 'maxHeartrate')]; };
function manualWithHealth(row) {
  const added = Store.addRun(Store.DEFAULT_STATE(), { date: '2026-11-27', type: 'test5k', distance: 5, movingSeconds: 1390, effort: 10 }, { today: '2026-12-02', nowMs: 1 });
  return Store.importHealthRuns(added.state, [healthRow(row)], { at: '2026-12-02T08:00:00Z' }).state;
}

test('B5: editing a run with Apple Health heart rate never makes it the runner\'s own', () => {
  const s = manualWithHealth();
  assert.deepEqual([s.runHistory.length, ...hrSources(s.runHistory[0])], [1, 'health', 'health']);
  // a form that shows whole beats sends them back: not a change
  for (const patch of [{ note: 'x' }, { note: 'x', averageHeartrate: 168, maxHeartrate: 184 }, { averageHeartrate: 167.6 }, { averageHeartrate: '168' }]) {
    const r = Store.updateRun(s, 'm-1', patch, { today: '2026-12-02' });
    assert.ok(r.ok, JSON.stringify(r.errors));
    assert.deepEqual([r.run.averageHeartrate, r.run.maxHeartrate, r.run.hrOwn, ...hrSources(r.run)], [167.6, 184.4, undefined, 'health', 'health'], JSON.stringify(patch));
  }
  // really typed: the runner's own, the other field stays Health's
  const typed = Store.updateRun(s, 'm-1', { averageHeartrate: 165 }, { today: '2026-12-02' });
  assert.deepEqual(hrSources(typed.run), ['manual', 'health']);
  // emptied and the same value typed back: provenance is uncertain, so it stays Health's
  const back = Store.updateRun(Store.updateRun(s, 'm-1', { averageHeartrate: null }, { today: '2026-12-02' }).state, 'm-1', { averageHeartrate: 168 }, { today: '2026-12-02' });
  assert.deepEqual(hrSources(back.run), ['health', 'health']);
  assert.deepEqual(Store.updateRun(s, 'm-1', { averageHeartrate: 190 }, { today: '2026-12-02' }).errors, ['hr-invalid'], 'an average above the stored maximum');
});

test('B5: imports, twins, backups, merges and a downgrade keep a Health heart rate Health\'s', () => {
  const s = manualWithHealth();
  const strava = { id: 'strava-9', stravaActivityId: '9', source: 'strava', date: '2026-11-27', startTime: '07:15', type: 'run', name: 'Test', distance: 5.02, movingSeconds: 1395, effort: null, note: '', averageHeartrate: null, elevationGain: 10 };
  const twin = Store.importStravaRuns(s, [strava]).state;
  assert.deepEqual([twin.runHistory.length, twin.runHistory[0].id, ...hrSources(twin.runHistory[0])], [1, 'strava-9', 'health', 'health'], 'a Strava twin without HR');
  const withHr = Store.importStravaRuns(s, [Object.assign({}, strava, { averageHeartrate: 166 })]).state;
  assert.deepEqual(hrSources(withHr.runHistory[0]), ['strava', 'health'], 'Strava\'s own average, Health\'s maximum');
  // the other order: Health first, then Strava, then Health again
  let h = Store.importHealthRuns(Store.DEFAULT_STATE(), [healthRow()], { at: '2026-12-02T08:00:00Z' }).state;
  h = Store.importStravaRuns(h, [strava]).state;
  h = Store.importHealthRuns(h, [healthRow()], { at: '2026-12-02T09:00:00Z' }).state;
  assert.deepEqual([h.runHistory.length, ...hrSources(h.runHistory[0])], [1, 'health', 'health']);
  // backups: replace, and merge in both directions with a copy that never saw Health
  const bare = Store.addRun(Store.DEFAULT_STATE(), { date: '2026-11-27', type: 'test5k', distance: 5, movingSeconds: 1390, effort: 10 }, { today: '2026-12-02', nowMs: 1 }).state;
  for (const [a, b] of [[bare, s], [s, bare], [bare, twin], [twin, bare], [s, twin], [twin, s]]) {
    const parsed = Store.parseBackup(Store.exportBackup(b, null, { appVersion: '0.6.0', exportedAt: '2026-12-02T08:00:00Z' }));
    const merged = Store.applyBackup(a, parsed, { mode: 'merge' }).state;
    assert.equal(merged.runHistory.length, 1);
    assert.deepEqual(hrSources(merged.runHistory[0]), ['health', 'health']);
  }
  // a 0.5 file and the restore of the 0.6 copy: no hrOwn recorded means Health
  const v2 = plain(s); v2.schemaVersion = 2; delete v2.training;
  const storage = memoryStorage({ 'veyvo-state': JSON.stringify(v2), 'veyvo-state-backup-v3': JSON.stringify(s) });
  assert.deepEqual(hrSources(Store.load(storage, { now: '2026-12-02T08:00:00Z' }).state.runHistory[0]), ['health', 'health']);
});

test('B5: a run whose Health workout id is lost or damaged counts as Health, also after a merge', () => {
  const base = { date: '2026-11-27', type: 'run', distance: 5, movingSeconds: 1390, averageHeartrate: 168 };
  const strava = { id: 'strava-9', stravaActivityId: '9', source: 'strava', date: '2026-11-27', startTime: null, type: 'run', distance: 5.02, movingSeconds: 1395 };
  for (const odd of [
    { id: 'm-1', source: 'health' }, { id: 'm-1', source: 'manual', healthId: 'broken' }, { id: 'health-x', source: 'manual' },
    { id: 'health-' + HID, source: 'manual' }, { id: 'm-1', source: 'manual', sourceName: 'Garmin Connect' }, { id: 'm-1', source: 'manual', hrUnsure: true }
  ]) {
    const state = Store.migrate(Object.assign(Store.DEFAULT_STATE(), { runHistory: [Object.assign({}, base, odd)] }));
    const run = state.runHistory[0];
    assert.equal(hrSources(run)[0], 'health', JSON.stringify(odd));
    assert.equal(hrSources(Store.migrate(plain(state)).runHistory[0])[0], 'health', 'after a save');
    assert.equal(hrSources(Store.updateRun(state, run.id, { note: 'x', averageHeartrate: 168 }, { today: '2026-12-02' }).run)[0], 'health');
    const merged = Store.importStravaRuns(state, [strava]).state.runHistory;
    assert.equal(merged.length, 1);
    assert.equal(hrSources(merged[0])[0], 'health', 'merged with Strava: ' + JSON.stringify(odd));
    assert.equal(hrSources(Store.updateRun(state, run.id, { averageHeartrate: 150 }, { today: '2026-12-02' }).run)[0], /^health-/.test(run.id) ? 'health' : 'manual', 'typed anew: ' + JSON.stringify(odd));
  }
  // an ordinary manual or Strava run is never touched
  for (const ok of [{ id: 'm-1', source: 'manual' }, { id: 'strava-5', stravaActivityId: '5', source: 'strava' }]) {
    const run = Store.migrate(Object.assign(Store.DEFAULT_STATE(), { runHistory: [Object.assign({}, base, ok)] })).runHistory[0];
    assert.deepEqual(['hrUnsure' in run, hrSources(run)[0]], [false, ok.source]);
  }
});

test('M4: separate says two similar runs are two runs; it is stored only when true', () => {
  const on = { today: '2026-12-02', nowMs: 5 };
  const a = Store.addRun(Store.DEFAULT_STATE(), { date: '2026-11-27', distance: 5, movingSeconds: 1500, separate: true }, on);
  assert.equal(a.run.separate, true);
  assert.equal(Store.migrate(plain(a.state)).runHistory[0].separate, true);
  const off = Store.updateRun(a.state, 'm-5', { separate: false }, on);
  assert.equal('separate' in off.run, false);
  assert.equal(Store.applyUndo(off.state, off.undo).state.runHistory[0].separate, true);
  assert.equal('separate' in Store.addRun(a.state, { date: '2026-11-28', distance: 5, movingSeconds: 1500 }, on).run, false);
});

test('confirmSafety: "the pain is gone" and "a doctor cleared me" are stored, undone and taken back by other answers', () => {
  const on = { today: '2026-12-02' };
  const no = [false, false, false, false, false, false, false], yes = [true, false, false, false, false, false, false];
  let s = Store.recordScreening(Store.DEFAULT_STATE(), { answers: yes }, on).state;
  const doc = Store.confirmSafety(s, 'doctor', on), pain = Store.confirmSafety(doc.state, 'pain', on);
  assert.deepEqual([doc.state.training.safety.doctorConfirmedAt, pain.state.training.safety.painClearedAt], ['2026-12-02', '2026-12-02']);
  assert.deepEqual(Store.applyUndo(pain.state, pain.undo).state.training, doc.state.training);
  assert.deepEqual(Store.migrate(plain(pain.state)).training.safety, pain.state.training.safety, 'survives a save');
  assert.equal(Store.recordScreening(pain.state, { answers: yes }, { today: '2026-12-09' }).state.training.safety.doctorConfirmedAt, '2026-12-02', 'the same answers: the engine compares the dates');
  const other = Store.recordScreening(pain.state, { answers: no }, { today: '2026-12-09' }).state.training.safety;
  assert.deepEqual(['doctorConfirmedAt' in other, other.painClearedAt], [false, '2026-12-02'], 'other answers take the doctor confirmation back');
  assert.deepEqual([Store.confirmSafety(s, 'x', on).errors, Store.confirmSafety(s, 'pain', {}).errors], [['input-invalid'], ['today-invalid']]);
  const bad = plain(pain.state); bad.training.safety.painClearedAt = 'soon';
  assert.equal('painClearedAt' in Store.migrate(bad).training.safety, false);
  // a merge never takes the confirmation of the other side's answers
  const parsed = Store.parseBackup(Store.exportBackup(pain.state, null, { appVersion: '0.6.0', exportedAt: '2026-12-02T08:00:00Z' }));
  assert.equal('doctorConfirmedAt' in Store.applyBackup(Store.recordScreening(Store.DEFAULT_STATE(), { answers: no }, on).state, parsed, { mode: 'merge' }).state.training.safety, false);
  assert.equal(Store.applyBackup(Store.DEFAULT_STATE(), parsed, { mode: 'merge' }).state.training.safety.doctorConfirmedAt, '2026-12-02');
});
