// VEYVO 0.6 plan sessions on the watch (src/core/planner.js, spec §4 "Watch export", WP-B acceptance):
// every plan session of every fixture state, plus every session type at its largest parameters (with
// and without pace zones / HR, cs and en), is a valid VeyvoWorkouts Workout that encodes through
// VeyvoFit (decoded with @garmin/fitsdk), VeyvoApple (decoded with @bibixx/workoutkit when present),
// VeyvoZwo (options from VeyvoFitness.legacyPaces) and VeyvoIntervals.convert (with maxHrBpm, so no
// hr_absolute_unsupported). Run-walk FIT files carry the walk steps as `recovery` labelled "Chůze".
const test = require('node:test');
const { before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const F = require('./fixtures/plan-states.js');
const W = require('../src/core/workouts.js');
const Fit = require('../src/core/fitness.js');
const P = require('../src/core/planner.js');
const FitFile = require('../src/core/export/fit.js');
const Apple = require('../src/core/export/apple.js');
const Zwo = require('../src/core/export/zwo.js');
const Intervals = require('../src/core/export/intervals.js');

const ROOT = path.join(__dirname, '..');
const APPLE_DECODE = [process.env.VEYVO_WORKOUTKIT_DECODE, path.join(ROOT, 'node_modules', '@bibixx', 'workoutkit', 'dist', 'decode.js')].find(p => p && fs.existsSync(p));
let SDK = null;
let appleDecode = null;
before(async () => {
  SDK = await import('@garmin/fitsdk');
  if (APPLE_DECODE) appleDecode = (await import(pathToFileURL(APPLE_DECODE).href)).decode;
});
const CREATED = new Date('2026-11-27T18:30:00Z');
const FALLBACK_ZWO = { referencePaceSecPerKm: 300, easyPaceSecPerKm: { fastSecPerKm: 330, slowSecPerKm: 390 } };

// ---------------------------------------------------------------- cases

const allDays = m => (m.pre ? m.pre.days : []).concat(...m.weeks.map(w => w.days)).concat(m.postRace ? m.postRace.days : []);

function fixtureCases() {
  const out = [];
  for (const name of F.NAMES) {
    const s = F[name];
    const today = F.TODAY[name];
    let plan = s.training.plan;
    let training = s.training;
    if (!plan) {   // ownerV2 has no plan yet: generate one ("Vytvořit plán")
      const a0 = Fit.assess({ runs: s.runHistory, profile: s.profile, training, today });
      plan = P.generate({ profile: s.profile, intake: training.intake, safety: training.safety, runs: s.runHistory, today, assessment: a0 }).plan;
      training = Object.assign({}, training, { plan, fitness: [{ at: today, score: a0.candidateScore, source: 'initial', runIds: [a0.anchor.primary.runId], fromScore: null }] });
    }
    const a = Fit.assess({ runs: s.runHistory, profile: s.profile, training, today });
    const m = P.materialize({ plan, assessment: a, runs: s.runHistory, training, profile: s.profile, recoveryLogs: s.recoveryLogs, plannedWorkouts: s.plannedWorkouts, today, locale: s.language });
    const paces = a.zones ? Fit.legacyPaces(a.zones) : null;
    const hr = a.zones ? a.zones.hr : a.hr && a.hr.caps;
    for (const d of allDays(m)) if (d.session) out.push({ label: name + ' ' + d.date + ' ' + d.session.type, session: d.session, locale: s.language, paces, hr });
  }
  return out;
}

// Every type at its largest parameters, with pace zones + HR (reference runner 25:00, HRmax 189) and by feel.
const BIG = {
  easy: { km: 16, strides: 8 }, recovery: { min: 40 }, long: { km: 32 }, longFastFinish: { km: 23, finishKm: 5 }, longMp: { km: 32, reps: 4, segKm: 5 },
  mediumLong: { min: 120 }, hillSprints: { km: 12, reps: 8 }, hills: { reps: 10, m: 300 }, fartlek: { min: 24 }, tempo: { min: 40 },
  subThreshold: { reps: 10, km: 1 }, cruise: { reps: 6, km: 2 }, intervals: { reps: 6, m: 1000 }, reps: { reps: 12, m: 400 }, tenKPace: { reps: 8, km: 1 },
  halfPace: { reps: 3, km: 3 }, marathonPace: { reps: 4, km: 5 }, pyramid: {}, timeTrial: {}, talkTest: {}, tuneUp: { meters: 21097.5 }, race: { meters: 42195 }
};
function catalogueCases() {
  const out = [];
  const zones = Fit.zones(38.31, { weeklyKm: 40, hr: { maxHr: 189, lthr: 174 } });
  const paces = Fit.legacyPaces(zones);
  for (const locale of ['cs', 'en']) {
    for (const withZones of [true, false]) {
      const ctx = withZones ? P.makeCtx(zones, zones.hr, 382, locale, { racePace: { 21097.5: 337, 42195: 374 } }) : P.makeCtx(null, null, 480, locale, { level: 'beginner' });
      const extra = Object.assign({}, BIG, withZones ? {} : { long: { min: 210 }, halfPace: { km: 10, continuous: true }, race: { meters: 5000 }, tuneUp: { meters: 10000 } });
      for (const [type, params] of Object.entries(extra)) {
        const session = P.buildSession(type, params, ctx, { date: '2026-12-10', phase: 'build' });
        out.push({ label: 'catalogue ' + type + ' ' + locale + (withZones ? '' : ' by feel'), session, locale, paces: withZones ? paces : null, hr: withZones ? zones.hr : null });
      }
      P.WALK_TO_RUN.forEach((week, wk) => week.forEach((x, run) => {
        const session = P.buildSession('runWalk', { week: wk, run }, ctx, { date: '2026-12-10', phase: 'walkToRun' });
        out.push({ label: 'runWalk w' + (wk + 1) + ' r' + (run + 1) + ' ' + locale, session, locale, paces: null, hr: null, runWalk: true });
      }));
    }
  }
  return out;
}

/** Generated plans that use the rarer types (gt8 medium-long runs, marathon-pace long runs, pyramids). */
function generatedCases() {
  const out = [];
  const created = '2026-11-27';
  const runs = [];
  for (let w = 0; w < 9; w++) {
    const monday = F.addDays('2026-09-28', 7 * w);
    [0, 1, 3, 4, 6].forEach(d => {
      const date = F.addDays(monday, d);
      if (date >= created) return;
      const long = d === 6;
      runs.push({ id: 'g-' + date, source: 'manual', date, type: long ? 'long' : 'easy', distance: long ? 20 : 11, movingSeconds: long ? 20 * 380 : 11 * 370, effort: long ? 6 : 4, note: '', averageHeartrate: 145, maxHeartrate: 160 });
    });
  }
  runs.push({ id: 'g-race', source: 'manual', date: '2026-11-01', type: 'race', distance: 21.1, movingSeconds: 6000, effort: 10, note: '', allOut: true, course: 'normal', averageHeartrate: 168, maxHeartrate: 186 });
  for (const goal of [{ goalDistanceKm: 42.195 }, { goalDistanceKm: 21.098 }]) {
    const profile = Object.assign({ name: 'G', days: [0, 1, 3, 4, 6], onboarded: true, goalType: 'race', raceDate: null, targetSeconds: null, birthYear: 1985 }, goal);
    const intake = { level: 'runner', weeklyKm: 75, longestKm: 20, weeklyHours: 'gt8', injury: false, at: created };
    const safety = { screening: { version: 1, at: created, answers: [false, false, false, false, false, false, false], cleared: true }, firstMarathonAdvice: null };
    const training = Object.assign(F.emptyTraining(), { intake, safety });
    const a0 = Fit.assess({ runs, profile, training, today: created });
    const plan = P.generate({ profile, intake, safety, runs, today: created, assessment: a0 }).plan;
    training.plan = plan;
    training.fitness = [{ at: created, score: a0.candidateScore, source: 'initial', runIds: ['g-race'], fromScore: null }];
    // the runner follows the plan, so the later weeks unlock (long runs, MP segments)
    const sim = runs.slice();
    let m = P.materialize({ plan, assessment: Fit.assess({ runs: sim, profile, training, today: '2026-11-28' }), runs: sim, training, profile, recoveryLogs: [], plannedWorkouts: [], today: '2026-11-28', locale: 'cs' });
    for (const d of allDays(m)) if (d.session && d.date > created) sim.push({ id: 's-' + d.date, source: 'manual', date: d.date, type: d.session.runType, distance: d.session.plannedKm, movingSeconds: d.session.plannedMinutes * 60, effort: 5, note: '' });
    const today = plan.weeks[plan.weeks.length - 1].start;
    const a = Fit.assess({ runs: sim, profile, training, today });
    m = P.materialize({ plan, assessment: a, runs: sim, training, profile, recoveryLogs: [], plannedWorkouts: [], today, locale: 'cs' });
    for (const d of allDays(m)) if (d.session) out.push({ label: 'generated ' + goal.goalDistanceKm + ' ' + d.date + ' ' + d.session.type, session: d.session, locale: 'cs', paces: Fit.legacyPaces(a.zones), hr: a.zones.hr });
  }
  return out;
}

const CASES = fixtureCases().concat(catalogueCases(), generatedCases());

// ---------------------------------------------------------------- helpers

function decodeFit(bytes) {
  const stream = SDK.Stream.fromByteArray(bytes);
  const decoder = new SDK.Decoder(stream);
  assert.equal(decoder.isFIT(), true);
  assert.equal(decoder.checkIntegrity(), true, 'header + file CRC and sizes');
  const { messages, errors } = decoder.read();
  assert.deepEqual(errors, []);
  return messages;
}
const stepsOf = w => w.steps.flatMap(x => (x.kind === 'repeat' ? x.steps : [x]));

// ---------------------------------------------------------------- tests

test('coverage: every session type appears, as a valid Workout with a plan id, <= 50 FIT steps and a name <= 40 characters', () => {
  assert.ok(CASES.length > 300, 'cases: ' + CASES.length);
  const types = new Set(CASES.map(c => c.session.type));
  assert.deepEqual(Array.from(types).sort(), Object.keys(P.SESSION_TYPES).sort());
  for (const c of CASES) {
    const w = c.session.workout;
    const v = W.validate(w);
    assert.equal(v.ok, true, c.label + ' ' + JSON.stringify(v.errors));
    assert.ok(v.fitStepCount <= 50, c.label);
    assert.ok(Array.from(w.name).length <= 40, c.label + ' ' + w.name);
    assert.equal(w.source, 'plan');
    assert.match(w.id, /^plan-\d{4}-\d{2}-\d{2}$/);
    assert.equal(w.id, c.session.id);
    assert.equal(w.date, c.session.date);
    assert.doesNotMatch(w.name + ' ' + w.description, /undefined|NaN|\{[a-zA-Z]+\}|planner\./, c.label);
    for (const line of W.toLines(w, c.locale)) assert.doesNotMatch(line, /undefined|NaN|null|\{|\}/, c.label + ': ' + line);
  }
  // fixture plans in English carry no Czech step words
  for (const c of CASES.filter(x => x.locale === 'en')) {
    for (const s of stepsOf(c.session.workout)) if (s.label) assert.doesNotMatch(s.label, /[ěščřžýáíéůúň]/i, c.label + ' ' + s.label);
  }
});

test('FIT: every plan session encodes and decodes with @garmin/fitsdk, step for step, HR and pace targets kept', () => {
  for (const c of CASES) {
    const w = c.session.workout;
    const bytes = FitFile.encodeWorkout(w, { timeCreated: CREATED, locale: c.locale });
    assert.equal(FitFile.crc16(bytes), 0, c.label);
    const messages = decodeFit(bytes);
    const flat = W.flatten(w);
    assert.equal(messages.workoutMesgs[0].numValidSteps, flat.length, c.label);
    assert.equal(messages.workoutMesgs[0].sport, 'running');
    const decoded = messages.workoutStepMesgs;
    assert.equal(decoded.length, flat.length, c.label);
    flat.forEach((f, i) => {
      if (f.kind === 'repeat') { assert.equal(decoded[i].durationType, 'repeatUntilStepsCmplt', c.label); assert.equal(decoded[i].repeatSteps, f.count); return; }
      assert.equal(decoded[i].intensity, f.intensity, c.label + ' step ' + i);
      if (f.target.type === 'hr') {
        assert.equal(decoded[i].targetType, 'heartRate', c.label);
        assert.equal(decoded[i].customTargetValueHigh - 100, Math.round(f.target.highBpm), c.label);
      }
      if (f.target.type === 'pace') assert.equal(decoded[i].targetType, 'speed', c.label);
      if (f.label) assert.equal(decoded[i].wktStepName, f.label, c.label);
    });
    // run-walk: the walk steps are recovery steps labelled "Chůze" / "Walk"
    if (c.runWalk) {
      const walks = decoded.filter(m => m.wktStepName === (c.locale === 'cs' ? 'Chůze' : 'Walk'));
      assert.ok(walks.length >= 2, c.label);
      const inner = flat.filter(f => f.kind === 'step' && f.intensity === 'recovery');
      for (const f of inner) assert.equal(decoded[f.index].wktStepName, c.locale === 'cs' ? 'Chůze' : 'Walk', c.label);
      assert.equal(decoded[0].wktStepName, c.locale === 'cs' ? 'Chůze' : 'Walk', c.label + ' warm-up walk');
    }
  }
});

test('Apple Watch: every plan session encodes (and decodes when the dev decoder is installed)', { skip: !Apple.isAvailable() && 'workoutkit encoder not available' }, () => {
  for (const c of CASES) {
    const w = c.session.workout;
    const bytes = Apple.encodeWorkout(w, { locale: c.locale });
    assert.ok(bytes && bytes.length > 0, c.label);
    if (appleDecode) {
      const plan = appleDecode(bytes).toJSON();
      assert.deepEqual(plan, Apple.toPlanJson(w, { locale: c.locale }), c.label);
      assert.equal(plan.custom.displayName, w.name.trim(), c.label);
      // HR caps survive as heartRateRange alerts
      if (stepsOf(w).some(s => s.target.type === 'hr')) assert.match(JSON.stringify(plan), /heartRateRange/, c.label);
    }
  }
});

test('Zwift .zwo: every plan session converts with options from VeyvoFitness.legacyPaces', () => {
  for (const c of CASES) {
    const opts = Object.assign({ locale: c.locale }, Zwo.optionsFromPaces(c.paces) || FALLBACK_ZWO);
    assert.equal(Zwo.check(c.session.workout, opts).ok, true, c.label + ' ' + JSON.stringify(Zwo.check(c.session.workout, opts)));
    const result = Zwo.convert(c.session.workout, opts);
    assert.match(result.xml, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<workout_file>/, c.label);
    assert.ok(result.blockCount >= 1, c.label);
  }
});

test('intervals.icu: every plan session converts with maxHrBpm (no hr_absolute_unsupported) and plan ids upsert in place', () => {
  for (const c of CASES) {
    const maxHrBpm = c.hr && c.hr.maxHr ? c.hr.maxHr : 189;
    const { text, warnings } = Intervals.convert(c.session.workout, { locale: c.locale, maxHrBpm, includeDescription: true });
    assert.ok(text.length > 0, c.label);
    assert.equal(warnings.some(x => x.code === 'hr_absolute_unsupported'), false, c.label + ' ' + JSON.stringify(warnings));
    if (stepsOf(c.session.workout).some(s => s.target.type === 'hr')) assert.match(text, /% HR|% LTHR/, c.label);
  }
  // one fixture plan as a calendar payload: external ids from the stable 'plan-<date>' ids, all unique
  const half = CASES.filter(c => c.label.startsWith('halfRunner')).map(c => c.session.workout);
  const payload = Intervals.toEventsPayload(half, { locale: 'cs', maxHrBpm: 189 });
  assert.equal(payload.length, half.length);
  assert.equal(new Set(payload.map(e => e.external_id)).size, payload.length);
  payload.forEach((e, i) => assert.ok(e.external_id.endsWith(half[i].id), e.external_id));
});
