// "Do hodinek" workout sheet (src/ui/workout-sheet.js): i18n completeness and the pure helpers
// exported as VeyvoUI.workoutSheet (workout resolution, ids, brand list, profile, error wording,
// clipboard text, Garmin paths, remembered brand). The DOM side is checked with screenshots.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src');
globalThis.VeyvoFormat = require('../src/core/format.js');
globalThis.VeyvoI18n = require('../src/core/i18n.js');
globalThis.VeyvoRuns = require('../src/core/runs-model.js');
globalThis.VeyvoStore = require('../src/core/store.js');
globalThis.VeyvoWorkouts = require('../src/core/workouts.js');
globalThis.VeyvoFit = require('../src/core/export/fit.js');
globalThis.VeyvoIntervals = require('../src/core/export/intervals.js');
globalThis.VeyvoTraining = require('../src/training-context.js');
globalThis.VeyvoPlatform = require('../src/platform.js');
for (const file of ['dom.js', 'icons.js', 'motion.js', 'charts.js', 'app.js', 'workout-sheet.js']) require(path.join(SRC, 'ui', file));
const Sheet = globalThis.VeyvoUI.workoutSheet;
const app = globalThis.VeyvoUI.app;
const I18n = globalThis.VeyvoI18n;
const Workouts = globalThis.VeyvoWorkouts;

const paces = Workouts.derivePaces({ best5kSeconds: 1262, targetSeconds: 1200 });
function derived(locale) {
  const library = Workouts.library(paces, { locale: locale || 'cs' });
  const lib = id => library.find(x => x.id === id);
  const dated = (tpl, date) => Object.assign(JSON.parse(JSON.stringify(tpl.workout)), { id: tpl.workout.id + '-' + date, date });
  const nextRun = { kind: 'easy', date: '2026-11-29', distanceKm: 3, paceFast: 305, paceSlow: 365 };
  return {
    paces, library,
    planned: [{ date: '2026-12-01', templateId: 'intervals400', template: lib('intervals400'), workout: dated(lib('intervals400'), '2026-12-01') }],
    nextWorkout: Workouts.fromNextRun(nextRun, {}, { locale: locale || 'cs' })
  };
}

test('workout namespace is complete in Czech and English', () => {
  assert.deepEqual(I18n.audit('workout'), { missing: { cs: [], en: [] }, incompletePlurals: [], placeholderMismatch: [] });
});

test('both dialog names are registered (plan uses workoutExport, home and the run dialog use workout)', () => {
  assert.ok(app.dialogs.has('workout'));
  assert.ok(app.dialogs.has('workoutExport'));
});

test('brands: every brand has a flow, a name and a method label in both languages', () => {
  const flows = new Set(['fit', 'apple', 'intervals', 'zwo', 'text']);
  assert.equal(Sheet.BRANDS.length, 13);
  for (const b of Sheet.BRANDS) {
    assert.ok(flows.has(b.flow), b.id);
    for (const loc of ['cs', 'en']) {
      assert.ok(I18n.has('workout.brand.' + b.id, loc), b.id + ' ' + loc);
      if (b.flow === 'intervals') {
        assert.ok(I18n.has('workout.intervals.account.' + b.id, loc), 'account ' + b.id);
        assert.ok(I18n.has('workout.intervals.note.' + b.id, loc), 'note ' + b.id);
      }
    }
  }
  assert.deepEqual(Sheet.BRANDS.filter(b => b.flow === 'intervals').map(b => b.id), ['garminCloud', 'coros', 'suunto', 'huawei', 'amazfit']);
  assert.deepEqual(Sheet.BRANDS.filter(b => b.flow === 'text').map(b => b.id), ['polar', 'samsung', 'pixel', 'other']);
});

test('resolveWorkout: a passed workout is copied, never mutated', () => {
  const d = derived();
  const original = d.nextWorkout;
  const r = Sheet.resolveWorkout({ workout: original }, d);
  assert.equal(r.source, 'param');
  assert.notEqual(r.workout, original);
  assert.equal(r.workout.id, 'plan-2026-11-29');
  assert.equal(r.date, '2026-11-29');
  r.workout.name = 'x';
  assert.equal(original.name, 'Lehký běh 3 km');
});

test('resolveWorkout: templateId + date picks the planned session, else the library, re-dated', () => {
  const d = derived();
  const planned = Sheet.resolveWorkout({ templateId: 'intervals400', date: '2026-12-01' }, d);
  assert.equal(planned.source, 'planned');
  assert.equal(planned.workout.id, 'lib-intervals400-2026-12-01');
  const lib = Sheet.resolveWorkout({ templateId: 'threshold', date: '2026-12-06' }, d);
  assert.equal(lib.source, 'library');
  assert.equal(lib.workout.id, 'lib-threshold-2026-12-06');
  assert.equal(lib.workout.date, '2026-12-06');
  const undated = Sheet.resolveWorkout({ templateId: 'test5k' }, d);
  assert.equal(undated.workout.id, 'lib-test5k');
  assert.equal(undated.date, null);
  assert.equal(Sheet.resolveWorkout({ templateId: 'nope' }, d), null);
});

test('resolveWorkout: no params falls back to the next workout; nothing to send gives null', () => {
  const d = derived();
  assert.equal(Sheet.resolveWorkout({}, d).source, 'next');
  assert.equal(Sheet.resolveWorkout({}, { library: [], planned: [], nextWorkout: null }), null);
  assert.equal(Sheet.resolveWorkout(null, null), null);
});

test('idForDate: a trailing date is replaced, never doubled', () => {
  assert.equal(Sheet.idForDate('lib-easy', '2026-12-01'), 'lib-easy-2026-12-01');
  assert.equal(Sheet.idForDate('plan-2026-11-29', '2026-11-30'), 'plan-2026-11-30');
  assert.equal(Sheet.idForDate('plan-next', '2026-11-30'), 'plan-next-2026-11-30');
  assert.ok(Sheet.idForDate('x'.repeat(200), '2026-11-30').length <= 100);
});

test('groupOf: template ids map to the chart series, other workouts by shape', () => {
  const d = derived();
  assert.equal(Sheet.groupOf(d.nextWorkout, null), 'easy');
  assert.equal(Sheet.groupOf(null, 'intervals400'), 'quality');
  assert.equal(Sheet.groupOf(null, 'test5k'), 'fast');
  assert.equal(Sheet.groupOf(d.library.find(x => x.id === 'intervals1k').workout, null), 'quality');
  assert.equal(Sheet.groupOf(d.library.find(x => x.id === 'test5k').workout, null), 'fast');
});

test('profileBlocks: repeats expanded, widths from the prescription, reps taller than jogs', () => {
  const w = derived().library.find(x => x.id === 'intervals400').workout;
  const blocks = Sheet.profileBlocks(w, { easyPace: Sheet.easyPaceOf(paces), refPace: paces.goalSecPerKm });
  assert.equal(blocks.length, 1 + 6 * 2 + 1);
  assert.equal(blocks[0].intensity, 'warmup');
  assert.equal(blocks[0].seconds, 900);
  const rep = blocks[1], jog = blocks[2];
  assert.equal(rep.intensity, 'active');
  assert.ok(rep.level > jog.level);
  assert.ok(Math.abs(rep.seconds - 0.4 * (230 + 237) / 2) < 0.01, 'distance step at the middle of its pace range');
  assert.deepEqual(Sheet.profileBlocks(null), []);
});

test('errorEntries: codes are worded with the step position, duplicates dropped', () => {
  I18n.setLocale('cs');
  const w = derived().library.find(x => x.id === 'intervals400').workout;
  const broken = JSON.parse(JSON.stringify(w));
  broken.name = '';
  broken.steps[1].count = 120;
  broken.steps[1].steps[0].target = { type: 'pace', fastSecPerKm: 240, slowSecPerKm: 230 };
  const entries = Sheet.errorEntries(Workouts.validate(broken));
  const byCode = Object.fromEntries(entries.map(e => [e.code, e]));
  assert.equal(byCode.name_required.where, null);
  assert.deepEqual(byCode.repeat_count_range.where, { key: 'errors.repeat', params: { n: 2 } });
  assert.deepEqual(byCode.pace_order.where, { key: 'errors.repeatStep', params: { n: 2, m: 1 } });
  assert.equal(app.t('workout.' + byCode.repeat_count_range.key, byCode.repeat_count_range.params), 'Opakování musí být 1× až 99×.');
  const many = Sheet.errorEntries({ errors: [{ code: 'too_many_steps', path: 'steps', count: 52, max: 50 }, { code: 'weird_new_code', path: '' }] });
  assert.equal(app.t('workout.' + many[0].key, many[0].params), 'Trénink má 52\u00a0kroků, hodinky Garmin zvládnou nejvýš 50.');
  assert.equal(many[1].key, 'errors.code.workout_invalid', 'unknown codes still get a sentence');
});

test('every VeyvoWorkouts.validate error code has a sentence', () => {
  const src = require('node:fs').readFileSync(path.join(SRC, 'core', 'workouts.js'), 'utf8');
  const doc = src.slice(src.indexOf('Codes (stable'), src.indexOf('function validate('));
  const codes = doc.match(/[a-z]+(?:_[a-z]+)+|[a-z]+_[a-z]+/g).filter(c => c.indexOf('_') > 0);
  assert.ok(codes.length >= 20);
  for (const code of new Set(codes)) assert.ok(I18n.has('workout.errors.code.' + code, 'en'), code);
});

test('textFor: name, date, the step lines in the chosen language, description', () => {
  const w = derived('en').library.find(x => x.id === 'intervals400').workout;
  const text = Sheet.textFor(w, 'en', 'Tuesday 1 December');
  const lines = text.split('\n');
  assert.equal(lines[0], 'Reps 6× 400 m');
  assert.equal(lines[1], 'Tuesday 1 December');
  assert.equal(lines[3], 'Warm-up 15 min');
  assert.match(lines[4], /^6× \(400 m at 3:50–3:57 \/km, 200 m jog\)$/);
  assert.equal(lines[5], 'Cool-down 10 min');
  assert.match(lines[lines.length - 1], /^Warm up for 15 min/);
});

test('newFilesPath: Windows drive roots and POSIX mounts', () => {
  assert.equal(Sheet.newFilesPath('E:\\'), 'E:\\GARMIN\\NewFiles');
  assert.equal(Sheet.newFilesPath('F:'), 'F:\\GARMIN\\NewFiles');
  assert.equal(Sheet.newFilesPath('/media/pepa/GARMIN/'), '/media/pepa/GARMIN/GARMIN/NewFiles');
});

test('lastBrand: state.ui first, then the local fallback, unknown ids ignored', () => {
  assert.equal(Sheet.lastBrand({ ui: { lastExportBrand: 'coros' } }, () => 'garmin'), 'coros');
  assert.equal(Sheet.lastBrand({ ui: {} }, k => (k === Sheet.LS_BRAND ? 'apple' : null)), 'apple');
  assert.equal(Sheet.lastBrand({ ui: { lastExportBrand: 'nokia' } }, () => null), null);
  assert.equal(Sheet.lastBrand(null, () => { throw new Error('blocked'); }), null);
});

test('state.ui keeps lastExportBrand and every export format code passes VeyvoStore.logExport', () => {
  const Store = globalThis.VeyvoStore;
  const state = Store.migrate({ schemaVersion: 2, ui: { lastSeenVersion: null, lastExportBrand: 'garmin' } });
  assert.equal(state.ui.lastExportBrand, 'garmin');
  for (const format of Object.values(Sheet.FORMAT)) {
    const r = Store.logExport(state, { at: '2026-11-27T10:00:00.000Z', workoutId: 'plan-2026-11-29', format });
    assert.ok(r.ok, format);
  }
});

test('iPhone: WorkoutKit when the platform supports it, the .workout file otherwise; Garmin via intervals.icu', () => {
  const ios = (supported) => ({ kind: 'ios', watch: { supported } });
  assert.equal(Sheet.appleNative(ios(true)), true);
  assert.equal(Sheet.appleNative(ios(false)), false, 'below iOS 17 the file flow stays');
  assert.equal(Sheet.appleNative({ kind: 'android', watch: { supported: true } }), false);
  assert.equal(Sheet.appleNative({ kind: 'desktop' }), false);
  assert.equal(Sheet.appleNative(null), false);
  assert.equal(Sheet.watchDate({ date: '2026-11-29' }, '2026-11-27'), '2026-11-29', 'a planned day is scheduled on its day');
  assert.equal(Sheet.watchDate({ date: '2026-11-20' }, '2026-11-27'), '2026-11-27', 'a past date becomes today');
  assert.equal(Sheet.watchDate({}, '2026-11-27'), '2026-11-27');
  assert.equal(Sheet.garminViaIntervals('ios', { channel: 'appstore', store: true }), true, 'an iPhone has no USB route to a Garmin watch');
  assert.equal(Sheet.garminViaIntervals('ios', { channel: 'github', store: false }), true);
  assert.equal(Sheet.FORMAT.appleWatch, 'apple-watch');
  assert.equal(Sheet.FORMAT.appleSchedule, 'apple-schedule');
  for (const locale of ['cs', 'en']) {
    for (const key of ['lead', 'plan', 'planned', 'planLead', 'closed', 'official', 'file', 's1', 's2', 's3']) {
      const text = I18n.t('workout.apple.native.' + key, { day: 'x' }, locale);
      assert.ok(text && !/workout\.apple/.test(text), key + ' ' + locale);
      assert.doesNotMatch(text, /Android|Windows|GitHub|\bAPK\b/, key + ' ' + locale);
    }
    assert.ok(I18n.has('workout.last.format.apple-watch', locale));
    assert.ok(I18n.has('workout.intervals.key.plainIos', locale));
    assert.doesNotMatch(I18n.t('workout.intervals.key.plainIos', null, locale), /Android/);
  }
  assert.equal(I18n.t('workout.apple.add', null, 'cs'), 'Přidat do Apple Watch');
  assert.equal(I18n.t('workout.apple.native.plan', { day: 'dnešek' }, 'cs'), 'Naplánovat na dnešek');
});

test('iPhone / App Store build hides the Samsung and Pixel tiles (guideline 2.3.10); other builds show every brand', () => {
  const ids = platform => Sheet.visibleBrands(platform).map(b => b.id);
  for (const platform of [{ kind: 'ios', build: { channel: 'appstore' } }, { kind: 'web', build: { channel: 'appstore' } }]) {
    const visible = ids(platform);
    assert.ok(!visible.includes('samsung') && !visible.includes('pixel'), JSON.stringify(platform));
    assert.ok(visible.includes('apple') && visible.includes('garmin') && visible.includes('other'));
  }
  for (const platform of [{ kind: 'android', build: { channel: 'play' } }, { kind: 'desktop', build: { channel: 'github' } }, undefined]) {
    assert.deepEqual(ids(platform), Sheet.BRAND_IDS, JSON.stringify(platform));
  }
});

// ---------------------------------------------------------------- 0.6: HR targets of plan sessions and intervals.icu
globalThis.VeyvoFitness = require('../src/core/fitness.js');
globalThis.VeyvoPlanner = require('../src/core/planner.js');
const PLANS = require('./fixtures/plan-states.js');

test('intervals.icu options carry maxHrBpm / lthrBpm from runs outside Apple Health, so bpm targets are not dropped', () => {
  const runs = [{ id: 'strava-1', source: 'strava', averageHeartrate: 172, maxHeartrate: 189 }, { id: 'm-1', source: 'manual', averageHeartrate: 172, maxHeartrate: 189 },
    { id: 'health-1', source: 'health', healthId: '1', averageHeartrate: 172, maxHeartrate: 189 }];
  const of = (max, lthr) => Sheet.intervalsHrOptions({ runs, fitness: { hr: { max, lthr } } });
  const peak = runId => ({ bpm: 189, source: 'observed', runId }), lt = source => ({ bpm: 171, low: 168, high: 174, source });
  assert.deepEqual(of(peak('strava-1'), lt('m-1')), { lthrBpm: 171, maxHrBpm: 189 });
  assert.deepEqual(of({ bpm: 183, source: 'tanaka', plusMinus: 11 }, null), { maxHrBpm: 183 }, 'the age formula');
  // Apple Health, an anchor that cannot be found, nothing known: strip
  for (const private_ of [of(peak('health-1'), lt('m-1')), of(peak('m-1'), lt('health-1')), of(peak('gone'), null), of({ bpm: 189 }, null),
    Sheet.intervalsHrOptions({}), Sheet.intervalsHrOptions(null), Sheet.intervalsHrOptions({ runs, fitness: { hr: null, zones: { hr: { maxHr: 183 } } } })]) {
    assert.deepEqual(private_, { stripHeartRate: true });
  }
  assert.deepEqual(of({ bpm: 400, source: 'tanaka' }, null), {}, 'implausible values are not passed on');
  // the plan's easy run capped at a bpm range converts to % HR with maxHrBpm, and the warning is gone
  const easy = {
    id: 'plan-2026-12-03', name: 'Lehký běh 6 km', date: '2026-12-03', source: 'plan', sport: 'running',
    steps: [{ kind: 'step', intensity: 'active', duration: { type: 'distance', meters: 6000 }, target: { type: 'hr', lowBpm: 60, highBpm: 151 } }]
  };
  const I = globalThis.VeyvoIntervals;
  assert.ok(I.convert(easy, { locale: 'cs' }).warnings.some(w => w.code === 'hr_absolute_unsupported'), 'without anchors the bpm target is dropped');
  const withHr = I.convert(easy, Object.assign({ locale: 'cs' }, of(peak('strava-1'), null)));
  assert.deepEqual(withHr.warnings, []);
  assert.match(withHr.text, /%\s?HR/);
});

test('nothing sent to intervals.icu holds a heart rate from Apple Health: every plan session, both languages', () => {
  const I = globalThis.VeyvoIntervals;
  const sessionsOf = plan => [plan.pre].concat(plan.weeks, [plan.postRace]).filter(Boolean).flatMap(w => w.days).filter(d => d.session).map(d => d.session.workout);
  const sent = (state, today, locale) => {
    I18n.setLocale(locale);
    try {
      const d = app.deriveFrom(state, today);
      assert.equal(d.planError, null);
      const opts = Object.assign({ locale }, Sheet.intervalsHrOptions(d));
      const workouts = sessionsOf(d.plan).filter(w => w.date >= today);
      assert.ok(workouts.length > 10);
      return { hr: d.fitness.hr, opts, texts: workouts.map(w => JSON.parse(I.buildRequest(I.toEventsPayload([w], opts), 'key').body)[0]).map(e => e.name + '\n' + e.description) };
    } finally { I18n.setLocale('cs'); }
  };
  // halfRunner's HR anchors come from a Strava run; the same run as an Apple Health run, or one Health filled
  const strava = PLANS.halfRunner, today = PLANS.TODAY.halfRunner;
  const anchorId = app.deriveFrom(strava, today).fitness.hr.max.runId;
  const health = JSON.parse(JSON.stringify(strava).split(anchorId).join('health-6F1C2A90-4B7E-4D21-9C3A-0000000AA009'));
  const anchor = health.runHistory.find(r => r.id.startsWith('health-'));
  Object.assign(anchor, { source: 'health', healthId: '6F1C2A90-4B7E-4D21-9C3A-0000000AA009' });
  delete anchor.stravaActivityId;
  const filled = PLANS.halfRunner;
  filled.runHistory.find(r => r.id === anchorId).healthId = '6F1C2A90-4B7E-4D21-9C3A-0000000AA009';
  for (const locale of ['cs', 'en']) {
    for (const state of [health, filled]) {
      const { hr, opts, texts } = sent(globalThis.VeyvoStore.migrate(state), today, locale);
      assert.deepEqual([opts.stripHeartRate, opts.lthrBpm, opts.maxHrBpm], [true, undefined, undefined]);
      const bpm = [hr.max.bpm, hr.lthr.bpm, hr.caps.easyMax, hr.caps.recoveryMax, hr.caps.marathonMax];
      for (const text of texts) {
        for (const n of bpm) assert.doesNotMatch(text, new RegExp('(^|\\D)' + n + '(\\D|$)'), n + ' in ' + text);
        assert.doesNotMatch(text, /% (HR|LTHR)|bpm|[Tt]ep do|[Hh]eart rate up/, text);
      }
    }
    const open = sent(strava, today, locale);
    assert.equal(open.opts.stripHeartRate, undefined);
    assert.ok(open.texts.some(text => /% LTHR/.test(text)), 'a Strava anchor keeps the targets');
    assert.ok(open.texts.some(text => text.includes(String(open.hr.caps.easyMax))), 'and the description');
  }
});
