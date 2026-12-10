// VEYVO 0.6 plan generator (src/core/planner.js, docs/plan-engine.md §4-§6, §9): API surface, texts,
// goal / gates / length / layout, the reviewed golden half-marathon plan, and the invariant matrix:
// goals × level × days × weekly km × screening, each simulated with the runner completing every session
// exactly as planned, checked by validatePlan AND by an independent reading of each hard rule below.
const test = require('node:test');
const assert = require('node:assert/strict');

const F = require('./fixtures/plan-states.js');
const I18n = require('../src/core/i18n.js');
const W = require('../src/core/workouts.js');
const Fit = require('../src/core/fitness.js');
const P = require('../src/core/planner.js');

const addDays = F.addDays;
const msOf = key => Date.UTC(+key.slice(0, 4), +key.slice(5, 7) - 1, +key.slice(8, 10));
const daysBetween = (a, b) => Math.round((msOf(b) - msOf(a)) / 86400000);
const weekday = key => (new Date(msOf(key)).getUTCDay() + 6) % 7;
const sum = list => list.reduce((s, x) => s + x, 0);
const round2 = x => Math.round(x * 100) / 100;
const CLEARED = [false, false, false, false, false, false, false];
const NOT_CLEARED = [false, false, false, true, false, false, false];
const QUALITY = Object.keys(P.SESSION_TYPES).filter(t => P.SESSION_TYPES[t].family === 'quality');

function assessOf(state, today, training) {
  return Fit.assess({ runs: state.runHistory, profile: state.profile, training: training || state.training, today });
}
function materializeFixture(name, extra) {
  const s = F[name];
  const today = F.TODAY[name];
  const a = assessOf(s, today);
  return Object.assign({ s, a, today, m: P.materialize(Object.assign({ plan: s.training.plan, assessment: a, runs: s.runHistory, training: s.training,
    profile: s.profile, recoveryLogs: s.recoveryLogs, plannedWorkouts: s.plannedWorkouts, today, locale: s.language }, extra || {})) });
}
const allDays = m => (m.pre ? m.pre.days : []).concat(...m.weeks.map(w => w.days));
const sessionsOf = m => allDays(m).filter(d => d.session).map(d => d.session);

// ---------------------------------------------------------------- API and constants

test('API surface, versions and frozen tables follow the contract', () => {
  for (const fn of ['goalOf', 'gates', 'planLength', 'testWindow', 'generate', 'weekLayout', 'materialize', 'readiness', 'soften', 'classifyRun', 'adaptation', 'proposals', 'raceDay', 'validatePlan']) {
    assert.equal(typeof P[fn], 'function', fn);
  }
  assert.equal(P.RULES_VERSION, 1);
  assert.deepEqual(P.GOALS, { '5k': 5000, '10k': 10000, half: 21097.5, marathon: 42195, fitness: null });
  assert.ok(Object.isFrozen(P.PARAMS) && Object.isFrozen(P.PARAMS.longRun) && Object.isFrozen(P.SESSION_TYPES));
  assert.deepEqual(Object.keys(P.SESSION_TYPES).sort(), ['cruise', 'easy', 'fartlek', 'halfPace', 'hillSprints', 'hills', 'intervals', 'long', 'longFastFinish',
    'longMp', 'marathonPace', 'mediumLong', 'pyramid', 'race', 'recovery', 'reps', 'runWalk', 'subThreshold', 'talkTest', 'tempo', 'tenKPace', 'timeTrial', 'tuneUp']);
  // runType codes are VeyvoRuns RUN_TYPES; key flags as in the §6 table
  for (const [type, spec] of Object.entries(P.SESSION_TYPES)) assert.ok(['run', 'easy', 'long', 'tempo', 'intervals', 'test5k', 'race'].includes(spec.runType), type);
  assert.deepEqual(Object.keys(P.SESSION_TYPES).filter(t => P.SESSION_TYPES[t].key).sort(),
    ['cruise', 'fartlek', 'halfPace', 'hills', 'intervals', 'longFastFinish', 'longMp', 'marathonPace', 'pyramid', 'race', 'reps', 'subThreshold', 'talkTest', 'tempo', 'tenKPace', 'timeTrial', 'tuneUp']);
  // PARAMS values the contract fixes (§5.2)
  const PR = P.PARAMS;
  assert.deepEqual(PR.taper, { '5k': [0.60], '10k': [0.60], half: [0.75, 0.55], marathon: [0.75, 0.55, 0.40] });
  assert.equal(PR.longRun.recentFactor, 1.10);
  assert.deepEqual(PR.longRun.capMinutes, { '5k': 75, '10k': 105 });
  assert.deepEqual([PR.longRun.half.km, PR.longRun.half.noviceKm, PR.longRun.half.minutes], [23, 19, 135]);
  assert.deepEqual([PR.longRun.marathon.km, PR.longRun.marathon.minutes, PR.longRun.marathon.timeBasedAboveSeconds], [32, 180, 15300]);
  assert.deepEqual([PR.recoveryWeek.every, PR.recoveryWeek.everyCautious, PR.recoveryWeek.factor], [4, 3, 0.75]);
  assert.deepEqual([PR.qualityCap.T, PR.qualityCap.I.km, PR.qualityCap.I.share, PR.qualityCap.R.km, PR.qualityCap.R.share, PR.qualityCap.minWeekKm], [0.10, 10, 0.08, 8, 0.05, 30]);
  assert.equal(PR.easyShareMin, 0.75);
  assert.deepEqual(PR.tuneUp, { '10k': { meters: 5000, weeksBefore: 4 }, half: { meters: 10000, weeksBefore: 5 }, marathon: { meters: 21097.5, weeksBefore: 6 } });
  assert.deepEqual(PR.planWeeks.half.low, { min: 16, max: 22, def: 19 });
  assert.deepEqual(PR.planWeeks.marathon.low, { min: 24, max: 26, def: 25 });
  assert.equal(PR.readiness.signals, 'VeyvoFitness.SIGNALS');
  // NHS walk-to-run totals (contract §9) including the two 5-minute walks
  const totals = P.WALK_TO_RUN.map(week => week.map(run => 600 + (run.uniform ? (run.uniform[0] + run.uniform[1]) * run.uniform[2] + run.final
    : run.seq ? sum(run.seq.map(x => x[1])) : run.continuous)));
  assert.deepEqual(totals, [[1710], [1740], [1500], [1890], [1860, 1860, 1800], [2040, 1980, 2100], [2100], [2280], [2400]]);
});

test('i18n: planner namespace complete in cs + en, names <= 40 characters at their largest, no banned words', () => {
  const report = I18n.audit('planner');
  assert.deepEqual(report.missing, { cs: [], en: [] });
  assert.deepEqual(report.incompletePlurals, []);
  assert.deepEqual(report.placeholderMismatch, []);
  const BIG = { km: 32.5, min: 120, reps: 12, m: 1000, run: '90 s–3 min', walk: '90 s–2,5 min', duration: '3 h 30 min', distance: '42,2 km', finish: 5 };
  for (const locale of ['cs', 'en']) {
    for (const key of I18n.keys('planner')) {
      if (!/^planner\.session\.[A-Za-z]+\.name/.test(key) || key.indexOf('planner.session.runWalk.') === 0) continue;
      const text = I18n.t(key, BIG, locale);
      assert.ok(Array.from(text).length <= 40, locale + ' ' + key + ': ' + text + ' (' + Array.from(text).length + ')');
      assert.doesNotMatch(text, /\{/, key);
    }
    for (const key of I18n.keys('planner')) {
      const text = I18n.t(key, { n: 2 }, locale);
      assert.doesNotMatch(text, /výběh|indiánsk|VDOT/i, key);
    }
  }
  // run-walk names: every NHS session as built (the parameters are fixed by the table)
  for (const locale of ['cs', 'en']) {
    P.WALK_TO_RUN.forEach((week, wk) => week.forEach((x, run) => {
      const name = P.buildSession('runWalk', { week: wk, run }, P.makeCtx(null, null, 600, locale), { date: '2026-12-01' }).workout.name;
      assert.ok(Array.from(name).length <= 40, name);
    }));
  }
  assert.equal(I18n.t('planner.session.tenKPace.name', { reps: 5, km: 1 }, 'cs'), 'Úseky 5× 1 km v tempu na 10 km');
  assert.equal(I18n.t('planner.count.strides', { n: 4 }, 'cs'), '4 rovinky');
  assert.equal(I18n.t('planner.count.strides', { n: 6 }, 'cs'), '6 rovinek');
  assert.equal(I18n.t('planner.phase.walkToRun', null, 'cs'), 'Od chůze k běhu');
  assert.equal(I18n.t('planner.zone.z4', null, 'cs'), 'Práh');
  // every session type has a name and a purpose
  for (const type of Object.keys(P.SESSION_TYPES)) {
    assert.ok(I18n.has('planner.session.' + type + '.name', 'en') && I18n.has('planner.session.' + type + '.purpose', 'en'), type);
  }
});

// ---------------------------------------------------------------- goal, gates, length, layout

test('goalOf maps the profile to the nearest standard distance in log distance', () => {
  assert.deepEqual(P.goalOf({ goalType: 'fitness', goalDistanceKm: 10 }), { type: 'fitness', key: 'fitness', meters: null, raceDate: null, targetSeconds: null, custom: false });
  const half = P.goalOf(F.halfRunner.profile);
  assert.deepEqual([half.key, half.meters, half.raceDate, half.targetSeconds, half.custom], ['half', 21097.5, '2027-04-11', 7200, false]);
  assert.equal(P.goalOf({ goalDistanceKm: 13 }).key, '10k');      // ln(13/10) < ln(21.1/13)
  assert.equal(P.goalOf({ goalDistanceKm: 15 }).key, 'half');     // ln(21.1/15) < ln(15/10)
  assert.equal(P.goalOf({ goalDistanceKm: 13 }).custom, true);
  assert.equal(P.goalOf({ goalDistanceKm: 30 }).key, 'marathon');
  assert.equal(P.goalOf({ goalDistanceKm: 7 }).key, '5k');
});

test('gates: continuous30, weekly16, weekly30, long90 and the bridge weeks', () => {
  const g = P.gates;
  assert.deepEqual(g({ goal: { key: 'half' }, intake: { level: 'runner' }, weeklyKm: 20, longest30: { km: 10, seconds: 3600 } }).failed, []);
  assert.deepEqual(g({ goal: { key: 'half' }, intake: { level: 'runner' }, weeklyKm: 15, longest30: null }).failed, ['weekly16']);
  assert.equal(g({ goal: { key: 'half' }, intake: {}, weeklyKm: 15 }).bridgeWeeks, 8);
  assert.deepEqual(g({ goal: { key: '5k' }, intake: { level: 'beginner' }, weeklyKm: 6 }).failed, ['continuous30']);
  assert.equal(g({ goal: { key: '5k' }, intake: { level: 'beginner' }, weeklyKm: 6 }).bridgeWeeks, 0);
  assert.deepEqual(g({ goal: { key: 'marathon' }, intake: {}, weeklyKm: 35, longest30: { km: 18, seconds: 6600 } }).failed, []);
  // marathonLowVolume: 22 km/week fails weekly30 and its 12 km longest run (84 min) fails long90 (EXPECT.failedGates)
  const s = F.marathonLowVolume;
  const a = assessOf(s, F.TODAY.marathonLowVolume);
  const r = g({ goal: P.goalOf(s.profile), intake: s.training.intake, weeklyKm: a.weeklyKm, longest30: a.longest30 });
  assert.deepEqual(r.failed.slice().sort(), F.EXPECT.marathonLowVolume.failedGates.slice().sort());
  assert.equal(r.bridgeWeeks, 8);
});

test('planLength: weeks to the race week, default length without a date, rolling fitness blocks', () => {
  const pl = P.planLength;
  assert.deepEqual(pl({ goal: { key: 'half', raceDate: '2027-04-11' }, today: '2026-11-27', level: 'runner' }),
    { weeks: 19, min: 12, max: 16, preWeeks: 3, status: 'long', raceDate: '2027-04-11', startDate: '2026-11-30' });
  assert.equal(pl({ goal: { key: 'marathon', raceDate: '2027-05-30' }, today: '2026-11-28', level: 'runner', lowBase: true }).weeks, 26);
  assert.equal(pl({ goal: { key: 'marathon', raceDate: '2027-05-30' }, today: '2026-11-28', level: 'runner', lowBase: true }).status, 'ok');
  assert.equal(pl({ goal: { key: '10k', raceDate: '2027-01-10' }, today: '2026-11-27' }).status, 'short');
  const noDate = pl({ goal: { key: '10k' }, today: '2026-11-27', level: 'runner' });
  assert.deepEqual([noDate.weeks, noDate.status, noDate.raceDate], [10, 'ok', '2027-02-07']);
  assert.equal(pl({ goal: { key: 'fitness' }, today: '2026-11-27' }).status, 'rolling');
  assert.equal(pl({ goal: { key: 'fitness' }, today: '2026-11-27' }).weeks, 12);
  assert.equal(pl({ goal: { key: '5k', raceDate: '2027-03-07' }, today: '2026-11-27', level: 'beginner' }).weeks, 14);
  assert.equal(pl({ goal: { key: '5k', raceDate: '2027-03-07' }, today: '2026-11-27', level: 'beginner' }).status, 'ok');
});

test('weekLayout: long run on Sunday, quality >= 48 h apart (also across weeks), recovery after the long run', () => {
  const slots = (days, q) => P.weekLayout(days, { quality: q }).filter(x => x.slot !== 'rest').map(x => x.weekday + ':' + x.slot).join(' ');
  assert.equal(slots([1, 3, 6], 1), '1:easy 3:q1 6:long');                         // Thu: 72 h before Sun, 96 h after
  assert.equal(slots([1, 3, 5, 6], 2), '1:q1 3:q2 5:easy 6:long');
  assert.equal(slots([0, 1, 3, 5, 6], 2), '0:recovery 1:q1 3:q2 5:easy 6:long');
  assert.equal(slots([1, 6], 1), '1:q1 6:long');                                    // D2: two days -> 1 quality + long
  assert.equal(slots([5, 6], 1), '5:easy 6:long');                                  // Sat + Sun: no 48 h gap -> no quality
  assert.equal(slots([0, 2, 5], 1), '0:easy 2:q1 5:long');
  assert.equal(slots([3], 1), '3:long');
  // three run-walk sessions on non-consecutive days out of five
  const w2r = P.weekLayout([0, 1, 3, 5, 6], { runsPerWeek: 3, quality: 0 }).filter(x => x.slot !== 'rest').map(x => x.weekday);
  assert.equal(w2r.length, 3);
  for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) assert.ok(Math.min(Math.abs(w2r[i] - w2r[j]), 7 - Math.abs(w2r[i] - w2r[j])) >= 2, w2r.join(','));
});

// ---------------------------------------------------------------- golden plan (reviewed snapshot)

// halfRunner, generated on 2026-11-27 from the runs before it: 19 weeks 2026-11-30 .. 2027-04-11, 4 days,
// 40 km/week. Base 3 / build 7 / specific 7 (1:2:2 of 17), taper 0.75, race week 0.55; recovery every
// 4th week at 0.75; tune-up 10 km in week 14 (5 weeks before, the long run replaced, plannedKm without
// the race) and no quality for 6 days after it (M8); the volume levels off at 47 km = 5 h at the easy pace
// (weeklyHours 'lt5'); long run <= 35 % of the week (the share already run: 14 of 40 km), <= 45 % in the specific
// phase and <= 135 min (4 runs, M11). The tune-up
// week's target is what its sessions hold (the race not counted); the taper follows the km really planned. The threshold
// work keeps growing in the specific phase and what the easy share takes from the fast sessions goes back as easy running
// (coaching review), so week 17 fills its 47 km; the race-pace work starts again at 3 x 1 km there (tune-up week 22.5 km). Session types: materialized at 2026-12-01 with the accepted 38.31.
const GOLDEN_HALF = {
  weeks: [['base', 'build', 40, 14], ['base', 'build', 42, 14.5], ['base', 'build', 44, 15], ['build', 'recovery', 33, 11.5],
    ['build', 'build', 46, 16], ['build', 'build', 47, 16], ['build', 'build', 47, 16], ['build', 'recovery', 35, 12],
    ['build', 'build', 47, 16], ['build', 'build', 47, 16], ['specific', 'build', 47, 17.5], ['specific', 'recovery', 35, 13],
    ['specific', 'build', 47, 19], ['specific', 'build', 37, null, true], ['specific', 'build', 47, 20], ['specific', 'build', 47, 20],
    ['specific', 'build', 47, 20], ['taper', 'taper', 35.5, 15], ['race', 'race', 26, null]],
  sessions: [[40, ',fartlek,,tempo,,easy,long'], [42, ',hills,,tempo,,easy,long'], [44, ',fartlek,,tempo,,easy,long'], [33, ',cruise,,intervals,,easy,long'],
    [46, ',cruise,,intervals,,easy,long'], [47, ',tempo,,subThreshold,,easy,long'], [47, ',cruise,,intervals,,easy,long'], [35, ',tempo,,subThreshold,,easy,long'],
    [47, ',tempo,,subThreshold,,easy,long'], [47, ',cruise,,intervals,,easy,long'], [47, ',halfPace,,tempo,,easy,long'], [35, ',halfPace,,cruise,,easy,long'],
    [47, ',halfPace,,cruise,,easy,longFastFinish'], [22.5, ',halfPace,,easy,,recovery,tuneUp'], [38.5, ',easy,,easy,,easy,longFastFinish'], [47, ',halfPace,,tempo,,easy,long'],
    [47, ',halfPace,,cruise,,easy,longFastFinish'], [35, ',halfPace,,tempo,,easy,long'], [25.5, ',halfPace,,easy,,recovery,race']]
};

test('golden plan: halfRunner generated on 2026-11-27 (19 weeks, 4 days, 40 km/week)', () => {
  const s = F.halfRunner;
  const created = '2026-11-27';
  const runs = s.runHistory.filter(r => r.date < created);
  const training = Object.assign(F.emptyTraining(), { intake: s.training.intake, safety: s.training.safety });
  const a0 = Fit.assess({ runs, profile: s.profile, training, today: created });
  const g = P.generate({ profile: s.profile, intake: s.training.intake, safety: s.training.safety, runs, today: created, assessment: a0 });
  assert.equal(g.ok, true, JSON.stringify(g.errors));
  const plan = g.plan;
  assert.deepEqual(Object.keys(plan).sort(), ['createdAt', 'goal', 'id', 'inputs', 'rulesVersion', 'startDate', 'status', 'test', 'weeks']);
  assert.deepEqual([plan.createdAt, plan.startDate, plan.rulesVersion, plan.status], [created, '2026-11-30', 1, 'active']);
  assert.deepEqual(plan.goal, { type: 'race', meters: 21097.5, raceDate: '2027-04-11', targetSeconds: 7200 });
  assert.deepEqual(plan.test, { kind: 'timeTrial', sessionId: 'plan-2026-11-29' });      // R12, D10: Thu tempo -> not Sat
  assert.deepEqual(plan.inputs.days, [1, 3, 5, 6]);
  assert.equal(plan.weeks.length, F.EXPECT.halfRunner.planWeeks);
  assert.equal(plan.weeks.findIndex(w => w.tuneUp) + 1, F.EXPECT.halfRunner.tuneUpWeek);
  assert.deepEqual(plan.weeks.map(w => [w.phase, w.kind, w.plannedKm, w.plannedLongKm].concat(w.tuneUp ? [true] : [])), GOLDEN_HALF.weeks);
  plan.weeks.forEach((w, i) => assert.equal(w.start, addDays('2026-11-30', 7 * i)));
  // the same skeleton materialized with the fixture's runs and accepted score
  const st = Object.assign({}, s.training, { plan });
  const a = assessOf(s, '2026-12-01', st);
  const m = P.materialize({ plan, assessment: a, runs: s.runHistory, training: st, profile: s.profile, recoveryLogs: s.recoveryLogs, plannedWorkouts: [], today: '2026-12-01', locale: 'cs' });
  assert.deepEqual(m.weeks.map(w => [w.targetKm, w.days.map(d => (d.session ? d.session.type : '')).join(',')]), GOLDEN_HALF.sessions);
  assert.equal(P.validatePlan(m, { runs: s.runHistory }).ok, true);
  assert.equal(m.weeks[13].days[6].session.workout.name, 'Přípravný závod 10 km');
  assert.equal(m.weeks[18].days[6].session.workout.name, 'Závod 21,1 km');
});

test('fixtures: stored plans materialize, validate, and the derived status follows R7 / R9', () => {
  for (const name of ['halfRunner', 'beginner', 'fitnessGoal', 'marathonLowVolume']) {
    const { s, m } = materializeFixture(name);
    assert.equal(m.status, 'active', name);
    assert.equal(m.weeks.length >= s.training.plan.weeks.length, true, name);
    assert.equal(m.currentWeek, 0, name);
    const v = P.validatePlan(m, { runs: s.runHistory });
    assert.equal(v.ok, true, name + ' ' + JSON.stringify(v.violations.slice(0, 5)));
    const ids = sessionsOf(m).map(x => x.id);
    assert.equal(new Set(sessionsOf(m).map(x => x.date)).size, ids.length, name + ' one session per date');
  }
  // halfRunner: the pre-week time trial was run (R12), today's key session is Tuesday's quality
  const half = materializeFixture('halfRunner').m;
  assert.equal(half.pre.days.find(d => d.date === '2026-11-29').session.type, 'timeTrial');
  assert.equal(half.pre.days.find(d => d.date === '2026-11-29').status, 'done');
  assert.equal(half.today.date, '2026-12-01');
  assert.equal(half.today.key, true);
  assert.equal(half.today.workout.id, 'plan-2026-12-01');
  // beginner: the talk test on 2026-11-28 activates the plan (R7); week 1 is NHS week 1 in English
  const beg = materializeFixture('beginner').m;
  assert.equal(beg.today.type, 'runWalk');
  assert.equal(beg.today.workout.name, 'Run-walk 8× 60 s / 90 s');
  assert.equal(beg.weeks.slice(0, 9).every(w => w.phase === 'walkToRun' && w.days.filter(d => d.session).length === 3), true);
  assert.equal(beg.weeks[13].days.find(d => d.date === '2027-03-07').session.type, 'race');
  assert.ok(beg.weeks[13].days.find(d => d.date === '2027-03-07').session.reasons.some(r => r.code === 'screeningNotCleared'));
  // fitnessGoal: the move override puts Saturday's long run on Sunday (id kept), Monday was done
  const fit = materializeFixture('fitnessGoal').m;
  const w1 = fit.weeks[0].days;
  assert.equal(w1[0].status, 'done');
  assert.equal(w1[5].session, null);
  assert.equal(w1[5].note.code, 'moved');
  assert.equal(w1[6].session.type, 'long');
  assert.equal(w1[6].session.id, 'plan-2026-12-05');
  // rolling fitness plan (R9, M13): a re-test is derived 6 weeks after the last fitness entry, the week count goes on
  const fs = F.fitnessGoal;
  const m0 = materializeFixture('fitnessGoal').m;
  for (const d of allDays(m0)) if (d.session && d.date > '2026-12-02') logSession(d.session, fs.runHistory);
  const later = P.materialize({ plan: fs.training.plan, assessment: assessOf(fs, '2027-02-24'), runs: fs.runHistory, training: fs.training, profile: fs.profile, recoveryLogs: [], plannedWorkouts: [], today: '2027-02-24', locale: 'cs' });
  assert.equal(later.status, 'active');
  assert.ok(later.weeks.length > 12, 'continues after the stored blocks');
  assert.deepEqual(later.progress, { week: 13, of: null, rolling: true, block: 4, blockWeek: 1 });
  const retest = sessionsOf(later).find(x => x.type === 'timeTrial');
  assert.ok(retest && retest.date >= addDays('2026-11-27', 42), 'retest ' + (retest && retest.date));
  // marathonLowVolume: 8 bridge weeks, time-based long runs (prediction slower than 4:15), recovery every 3rd week
  const mar = materializeFixture('marathonLowVolume').m;
  assert.equal(mar.weeks.filter(w => w.phase === 'bridge').length, 8);
  assert.equal(mar.weeks[0].days[6].session.params.min > 0, true);
  assert.equal(mar.weeks[0].days[6].session.workout.steps[0].duration.type, 'time');
});

test('awaitingTest until the first test: runner time trial (fitness entry) vs beginner talk test (logged run)', () => {
  const s = F.halfRunner;
  const st = Object.assign({}, s.training, { fitness: [] });
  const runs = s.runHistory.filter(r => r.date < '2026-11-29');
  const a = Fit.assess({ runs, profile: s.profile, training: st, today: '2026-11-28' });
  const m = P.materialize({ plan: s.training.plan, assessment: a, runs, training: st, profile: s.profile, recoveryLogs: [], plannedWorkouts: [], today: '2026-11-28', locale: 'cs' });
  assert.equal(m.status, 'awaitingTest');
  assert.equal(m.next.type, 'timeTrial');
  assert.equal(m.next.date, '2026-11-29');
  assert.equal(m.next.workout.name, 'Kontrolní test 5 km');
  // paces wait for the confirmed test: every plan session is by feel / HR, no pace targets
  const paced = sessionsOf(m).filter(x => JSON.stringify(x.workout.steps).includes('"pace"'));
  assert.equal(paced.length, 0);
  // the test run logged but not accepted: still awaiting, and the proposal is 'initial'
  const withRun = s.runHistory.filter(r => r.date <= '2026-11-29');
  const m2 = P.materialize({ plan: s.training.plan, assessment: a, runs: withRun, training: st, profile: s.profile, recoveryLogs: [], plannedWorkouts: [], today: '2026-11-30', locale: 'cs' });
  assert.equal(m2.status, 'awaitingTest');
  const props = P.proposals({ assessment: Fit.assess({ runs: withRun, profile: s.profile, training: st, today: '2026-11-30' }), training: st, runs: withRun, plan: s.training.plan, today: '2026-11-30' });
  const initial = props.find(p => p.kind === 'initial');
  assert.ok(initial);
  assert.equal(initial.toScore, 38.31);
  assert.equal(initial.fromScore, null);
  // a missed test of a runner whose runs are imported: asked first (a late sync), then it moves to the next runner day (not before today)
  const ask = P.materialize({ plan: s.training.plan, assessment: a, runs, training: st, profile: s.profile, recoveryLogs: [], plannedWorkouts: [], today: '2026-12-02', locale: 'cs' });
  assert.deepEqual([ask.status, ask.test.state, ask.test.confirm, ask.test.missed, ask.test.date], ['awaitingTest', 'needsConfirm', 'missed', '2026-11-29', null]);
  const answered = Object.assign({}, st, { dismissed: [{ key: 'testMissed:2026-11-29', at: '2026-12-02' }] });
  const m3 = P.materialize({ plan: s.training.plan, assessment: a, runs, training: answered, profile: s.profile, recoveryLogs: [], plannedWorkouts: [], today: '2026-12-02', locale: 'cs' });
  assert.equal(m3.status, 'awaitingTest');
  assert.ok(m3.test.date >= '2026-12-02' && [1, 3, 5, 6].includes(weekday(m3.test.date)), m3.test.date);
  assert.ok(m3.events.includes('testRescheduled'));
  // beginner without the talk-test run: awaitingTest (R7)
  const b = F.beginner;
  const bRuns = b.runHistory.filter(r => !r.planSessionId);
  const mb = P.materialize({ plan: b.training.plan, assessment: Fit.assess({ runs: bRuns, profile: b.profile, training: b.training, today: '2026-11-28' }), runs: bRuns, training: b.training, profile: b.profile, recoveryLogs: [], plannedWorkouts: [], today: '2026-11-28', locale: 'en' });
  assert.equal(mb.status, 'awaitingTest');
  assert.equal(mb.today.type, 'talkTest');
  assert.equal(mb.today.workout.name, '20 min conversation test');
});

test('generate: screening "yes" never schedules an all-out test or a tune-up race; beginners get the talk test', () => {
  const s = F.halfRunner;
  const created = '2026-11-27';
  const runs = s.runHistory.filter(r => r.date < created);
  const safety = { screening: { version: 1, at: created, answers: NOT_CLEARED.slice(), cleared: false }, firstMarathonAdvice: null };
  const a0 = Fit.assess({ runs, profile: s.profile, training: Object.assign(F.emptyTraining(), { intake: s.training.intake, safety }), today: created });
  const g = P.generate({ profile: s.profile, intake: s.training.intake, safety, runs, today: created, assessment: a0 });
  assert.equal(g.plan.test.kind, 'talkTest');
  assert.ok(g.warnings.some(w => w.code === 'screeningNotCleared'));
  assert.equal(g.plan.weeks.some(w => w.tuneUp), false);
  // an expired screening (> 12 months) counts as not answered
  assert.equal(P.screeningStatus({ screening: { version: 1, at: '2025-11-27', answers: CLEARED, cleared: true } }, '2026-11-27').cleared, false);
  assert.equal(P.screeningStatus({ screening: { version: 1, at: '2025-11-28', answers: CLEARED, cleared: true } }, '2026-11-27').cleared, true);
  assert.equal(P.screeningStatus({ screening: { version: 0, at: '2026-11-01', answers: CLEARED, cleared: true } }, '2026-11-27').cleared, false);
  // materializing a stored tune-up with a screening that is no longer cleared drops it (R13)
  const st = Object.assign({}, s.training, { safety });
  const m = P.materialize({ plan: s.training.plan, assessment: assessOf(s, '2026-12-01'), runs: s.runHistory, training: st, profile: s.profile, recoveryLogs: [], plannedWorkouts: [], today: '2026-12-01', locale: 'cs' });
  assert.equal(sessionsOf(m).some(x => x.type === 'tuneUp' || x.type === 'timeTrial' && x.date > '2026-11-29'), false);
  assert.ok(m.weeks[13].reasons.some(r => r.code === 'tuneUpDropped'));
  assert.equal(m.weeks[18].days[6].session.type, 'race');
  // ownerV2 (2 days, anchored by a confirmed 21:02): no test needed, a third day suggested (D2)
  const o = F.ownerV2;
  const go = P.generate({ profile: o.profile, intake: o.training.intake, safety: o.training.safety, runs: o.runHistory, today: F.TODAY.ownerV2, assessment: assessOf(o, F.TODAY.ownerV2) });
  assert.equal(go.ok, true);
  assert.equal(go.plan.test, null);
  assert.ok(go.warnings.some(w => w.code === 'addThirdDay'));
  assert.equal(go.plan.goal.raceDate, addDays(go.plan.startDate, 7 * go.plan.weeks.length - 1));
  // errors
  assert.equal(P.generate({ profile: Object.assign({}, o.profile, { days: [] }), intake: {}, runs: [], today: '2026-11-27', assessment: {} }).errors[0].code, 'noDays');
  assert.equal(P.generate({ profile: Object.assign({}, o.profile, { raceDate: '2026-11-01' }), intake: {}, runs: [], today: '2026-11-27', assessment: {} }).errors[0].code, 'raceDatePast');
  assert.equal(P.generate({ profile: Object.assign({}, o.profile, { raceDate: '2028-06-01' }), intake: {}, runs: [], today: '2026-11-27', assessment: {} }).errors[0].code, 'raceTooFar');
});

test('generate: the runner\'s first-test day and kind, singles and the edited inputs of the replaced plan', () => {
  const s = F.halfRunner;
  const today = '2026-11-27';
  const runs = s.runHistory.filter(r => r.date < today && r.type !== 'test5k');
  const safety = { screening: { version: 1, at: today, answers: CLEARED.slice(), cleared: true }, firstMarathonAdvice: null };
  const training = Object.assign(F.emptyTraining(), { intake: s.training.intake, safety });
  const a = Fit.assess({ runs, profile: s.profile, training, today });
  const base = { profile: s.profile, intake: s.training.intake, safety, runs, today, assessment: a };
  // the test window: tomorrow up to the Sunday of plan week 1 (and never more than 14 days)
  assert.deepEqual(P.testWindow(today), { from: '2026-11-28', to: '2026-12-06', startDate: '2026-11-30' });
  assert.deepEqual(P.testWindow('2026-11-23'), { from: '2026-11-24', to: '2026-12-06', startDate: '2026-11-30' });
  assert.deepEqual(P.testWindow('2026-11-29'), { from: '2026-11-30', to: '2026-12-06', startDate: '2026-11-30' });
  assert.throws(() => P.testWindow('27. 11.'), TypeError);
  const auto = P.generate(base);
  assert.equal(auto.plan.test.kind, 'timeTrial');
  // a chosen day inside the window is kept, also a rest day; the kind may only soften to a talk test
  const chosen = P.generate(Object.assign({}, base, { testDate: '2026-12-02' }));
  assert.deepEqual(chosen.plan.test, { kind: 'timeTrial', sessionId: 'plan-2026-12-02' });
  assert.equal(chosen.warnings.some(w => w.code === 'testDateIgnored'), false);
  assert.deepEqual(P.generate(Object.assign({}, base, { testDate: '2026-11-29', testKind: 'talkTest' })).plan.test, { kind: 'talkTest', sessionId: 'plan-2026-11-29' });
  const noClear = Object.assign({}, base, { safety: null, testKind: 'timeTrial' });
  assert.equal(P.generate(noClear).plan.test.kind, 'talkTest', 'testKind never upgrades to an all-out test');
  // outside the window: the planner's own day and a warning
  for (const bad of ['2026-11-27', '2026-12-07', 'zítra']) {
    const g = P.generate(Object.assign({}, base, { testDate: bad }));
    assert.equal(g.plan.test.sessionId, auto.plan.test.sessionId, bad);
    assert.ok(g.warnings.some(w => w.code === 'testDateIgnored'), bad);
  }
  // materialized with the chosen day, the plan validates
  const m = P.materialize({ plan: chosen.plan, assessment: a, runs, training: Object.assign({}, training, { plan: chosen.plan }), profile: s.profile, recoveryLogs: [], plannedWorkouts: [], today, locale: 'cs' });
  assert.equal(m.status, 'awaitingTest');
  assert.equal(m.next.date, '2026-12-02');
  assert.equal(P.validatePlan(m, { runs }).ok, true);
  // singles: the explicit switch, else intake.singles, else the replaced plan's inputs; only in the 5-8.5 h family
  const mid = Object.assign({}, s.training.intake, { weeklyHours: '5to8' });
  assert.equal(P.generate(Object.assign({}, base, { intake: mid, singles: true })).plan.inputs.singles, true);
  assert.equal(P.generate(Object.assign({}, base, { intake: Object.assign({}, mid, { singles: true }) })).plan.inputs.singles, true);
  assert.equal(P.generate(Object.assign({}, base, { intake: s.training.intake, singles: true })).plan.inputs.singles, false, 'lt5: no singles');
  const previous = Object.assign({}, s.training.plan, { inputs: Object.assign({}, s.training.plan.inputs, { weeklyHours: '5to8', singles: true }) });
  const regen = P.generate(Object.assign({}, base, { intake: Object.assign({}, s.training.intake, { weeklyHours: null }), previous }));
  assert.deepEqual([regen.plan.inputs.weeklyHours, regen.plan.inputs.singles], ['5to8', true], 'Settings edits on plan.inputs carry over');
  assert.equal(P.generate(Object.assign({}, base, { intake: mid, previous, singles: false })).plan.inputs.singles, false, 'the explicit switch wins');
  assert.equal(P.generate(Object.assign({}, base, { previous })).plan.inputs.weeklyHours, 'lt5', 'the intake wins over the replaced plan');
});

test('a short log: the declared weekly km and longest run carry the first weeks (new runner who logged only the test)', () => {
  const today = '2026-11-27';
  const profile = Object.assign({}, F.halfRunner.profile);
  const intake = { level: 'runner', weeklyKm: 40, longestKm: 14, weeklyHours: 'lt5', injury: false, at: today };
  const safety = { screening: { version: 1, at: today, answers: CLEARED.slice(), cleared: true }, firstMarathonAdvice: null };
  const training = Object.assign(F.emptyTraining(), { intake, safety });
  const gen = (runs, day, extra) => P.generate(Object.assign({ profile, intake, safety, runs, today: day, testDate: '2026-11-29',
    assessment: Fit.assess({ runs, profile, training, today: day }) }, extra || {}));
  const plan = gen([], today).plan;
  assert.equal(plan.inputs.longestKm, 14);
  const testRun = { id: 'tt', source: 'manual', date: '2026-11-29', type: 'test5k', distance: 5, movingSeconds: 1500, effort: 10, note: '', allOut: true, planSessionId: 'plan-2026-11-29' };
  const tr = Object.assign({}, training, { plan, fitness: [{ at: '2026-11-29', score: 38.31, source: 'initial', runIds: ['tt'], fromScore: null }] });
  const at = (day, runs) => P.materialize({ plan, assessment: Fit.assess({ runs, profile, training: tr, today: day }), runs, training: tr, profile, recoveryLogs: [], plannedWorkouts: [], today: day, locale: 'cs' });
  const m = at('2026-12-01', [testRun]);
  assert.equal(m.weeks[0].targetKm, 40, 'the plan week is not capped by 1.1 x the test');
  assert.ok(m.weeks[0].days[6].session.plannedKm >= 10, 'long run from the declared 14 km: ' + m.weeks[0].days[6].session.plannedKm);
  assert.ok(m.weeks[0].days.some(d => d.session && QUALITY.includes(d.session.type)), 'quality is kept');
  assert.deepEqual(m.meta.declaredLongest, { date: '2026-11-26', km: 14 });
  assert.equal(P.validatePlan(m, { runs: [testRun] }).ok, true);
  // remade after the test: the declared longest run still counts while it is younger than 30 days, not later
  assert.equal(gen([testRun], '2026-12-01', { testDate: null }).plan.inputs.longestKm, 14);
  // a month later only the 5 km test is left as the longest run: half a year of +10 % does not reach a half marathon (C5)
  const stale = gen([testRun], '2026-12-29', { testDate: null });
  assert.deepEqual([stale.ok, stale.errors[0].code], [false, 'raceUnsafe']);
  const fit = P.generate({ profile: Object.assign({}, profile, { goalType: 'fitness', raceDate: null }), intake, safety, runs: [testRun], today: '2026-12-29', assessment: Fit.assess({ runs: [testRun], profile, training, today: '2026-12-29' }) });
  assert.equal(fit.plan.inputs.longestKm, 5);
  // a missed plan week (7 days, ladder 'continue') is a light week (C2): the next one starts at 0.75 x the level
  const later = at('2026-12-07', [testRun]);
  assert.equal(P.adaptation({ plan, runs: [testRun], training: tr, today: '2026-12-07', materialized: later }).ladder, 'continue');
  assert.equal(later.weeks[1].targetKm, 30, 'week 2 target ' + later.weeks[1].targetKm);
  assert.equal(later.weeks[1].reasons.filter(r => r.code === 'lightWeek').length, 1);
  assert.equal(P.validatePlan(later, { runs: [testRun] }).ok, true);
});

test('paces never come from the goal: changing targetSeconds leaves every planned pace identical', () => {
  const s = F.halfRunner;
  const base = materializeFixture('halfRunner').m;
  const profile = Object.assign({}, s.profile, { targetSeconds: 5400 });
  const a = Fit.assess({ runs: s.runHistory, profile, training: s.training, today: '2026-12-01' });
  const plan = Object.assign({}, s.training.plan, { goal: Object.assign({}, s.training.plan.goal, { targetSeconds: 5400 }) });
  const other = P.materialize({ plan, assessment: a, runs: s.runHistory, training: s.training, profile, recoveryLogs: s.recoveryLogs, plannedWorkouts: [], today: '2026-12-01', locale: 'cs' });
  const steps = m => JSON.stringify(sessionsOf(m).map(x => x.workout.steps));
  assert.equal(steps(other), steps(base));
  // and the paces are the accepted score's zones: T 5:17 single value -> 5:11-5:17 (100-102 %)
  const tempo = sessionsOf(base).find(x => x.type === 'tempo');
  const main = tempo.workout.steps.find(st => st.kind === 'step' && st.target.type === 'pace');
  assert.deepEqual([main.target.fastSecPerKm, main.target.slowSecPerKm], [Math.round(Fit.pctOfPace(base.weeks[0].days[3].session.ctx.zones.threshold, 1.02)), 317]);
});

// ---------------------------------------------------------------- invariant matrix

const GOAL_PROFILES = {
  '5k': { goalDistanceKm: 5, goalType: 'race', targetSeconds: 1500 },
  '10k': { goalDistanceKm: 10, goalType: 'race', targetSeconds: 3300 },
  half: { goalDistanceKm: 21.098, goalType: 'race', targetSeconds: 7200 },
  marathon: { goalDistanceKm: 42.195, goalType: 'race', targetSeconds: 15600 },
  fitness: { goalDistanceKm: 10, goalType: 'fitness', targetSeconds: null }
};
const CREATED = '2026-11-27';

/** 8 weeks of synthetic history before CREATED: a runner at `km` a week, or a beginner's run-walk outings. */
function history(level, days, km) {
  const runs = [];
  const firstMonday = addDays('2026-11-23', -7 * 8);
  for (let w = 0; w < 9; w++) {
    const monday = addDays(firstMonday, 7 * w);
    if (level === 'beginner') {
      days.slice(0, 3).forEach((d, i) => {
        const date = addDays(monday, d);
        if (date < CREATED) runs.push({ id: 'h-' + date, source: 'manual', date, type: 'run', distance: 2.5, movingSeconds: 1200, effort: 6, note: '' });
      });
      continue;
    }
    const n = days.length;
    const longKm = Math.round(km * (n >= 4 ? 0.3 : 0.38) * 2) / 2;
    const restKm = Math.round((km - longKm) / (n - 1) * 10) / 10;
    days.forEach(d => {
      const date = addDays(monday, d);
      if (date >= CREATED) return;
      const long = d === days[n - 1];
      const dist = long ? longKm : restKm;
      runs.push({ id: 'h-' + date, source: 'manual', date, type: long ? 'long' : 'easy', distance: dist, movingSeconds: Math.round(dist * (long ? 410 : 400)), effort: long ? 6 : 4, note: '',
        averageHeartrate: long ? 146 : 142, maxHeartrate: long ? 158 : 154 });
    });
  }
  return runs;
}

/** Logs the runs a session would produce if it were run exactly as planned. */
function logSession(session, runs) {
  const base = { source: 'manual', startTime: '18:00', note: '', planSessionId: session.id, feel: 'asPlanned', completion: 'full', effort: P.SESSION_TYPES[session.type].rpe };
  if (session.type === 'timeTrial') {
    runs.push(Object.assign({}, base, { id: 'r-' + session.date, date: session.date, type: 'test5k', distance: 5, movingSeconds: 1500, effort: 10, allOut: true, course: 'normal' }));
    const rest = Math.round((session.plannedKm - 5) * 10) / 10;
    if (rest > 0.05) runs.push({ id: 'r-' + session.date + '-wu', source: 'manual', date: session.date, type: 'easy', distance: rest, movingSeconds: Math.round(rest * 420), effort: 2, note: '' });
    return;
  }
  if (session.raceKm) {
    runs.push(Object.assign({}, base, { id: 'r-' + session.date, date: session.date, type: 'race', distance: session.raceKm, movingSeconds: Math.round(session.raceKm * 330), effort: 10, allOut: true, course: 'normal' }));
    const rest = Math.round((session.plannedKm - session.raceKm) * 10) / 10;
    if (rest > 0.05) runs.push({ id: 'r-' + session.date + '-wu', source: 'manual', date: session.date, type: 'easy', distance: rest, movingSeconds: Math.round(rest * 420), effort: 2, note: '' });
    return;
  }
  runs.push(Object.assign({}, base, { id: 'r-' + session.date, date: session.date, type: session.runType, distance: session.plannedKm, movingSeconds: Math.max(60, session.plannedMinutes * 60) }));
}

/**
 * Generates a plan and runs it exactly as planned. Materializing is deterministic and a session run as
 * planned equals its projection, so one materialization covers every week up to the first test; after
 * the test is accepted the rest is materialized again with the new zones.
 */
function simulate(goalKey, level, days, km, cleared) {
  const profile = Object.assign({ name: 'Test', days, onboarded: true, raceDate: null, birthYear: 1986 }, GOAL_PROFILES[goalKey]);
  // (under 5 hours a week, or at 10:00 /km, the beginner's marathon is refused: its longest run stays below 45 % of the race, C5)
  const intake = { level, weeklyKm: km, longestKm: null, weeklyHours: level === 'beginner' && goalKey === 'marathon' ? '5to8' : 'lt5', injury: false, at: CREATED };
  const safety = { screening: { version: 1, at: CREATED, answers: (cleared ? CLEARED : NOT_CLEARED).slice(), cleared }, firstMarathonAdvice: null };
  const runs = history(level, days, km);
  const training = Object.assign(F.emptyTraining(), { intake, safety });
  const a0 = Fit.assess({ runs, profile, training, today: CREATED });
  const g = P.generate({ profile, intake, safety, runs, today: CREATED, assessment: a0 });
  assert.equal(g.ok, true, JSON.stringify(g.errors));
  const plan = g.plan;
  training.plan = plan;
  const end = addDays(plan.weeks[plan.weeks.length - 1].start, 6 + 11);
  const logged = new Set();
  const runThrough = (m, until) => {
    for (const day of allDays(m).concat(m.postRace ? m.postRace.days : [])) {
      if (!day.session || day.date > until || logged.has(day.date) || day.date <= CREATED) continue;
      logSession(day.session, runs);
      logged.add(day.date);
    }
  };
  let today = addDays(CREATED, 1);
  let a = Fit.assess({ runs, profile, training, today });
  let m = P.materialize({ plan, assessment: a, runs, training, profile, recoveryLogs: [], plannedWorkouts: [], today, locale: 'cs' });
  const checkpoints = [m];
  if (plan.test) {
    const testDate = plan.test.sessionId.slice(5);
    runThrough(m, testDate);
    if (plan.test.kind === 'timeTrial') training.fitness = [{ at: testDate, score: round2(Fit.dgScore(1500, 5000)), source: 'initial', runIds: ['r-' + testDate], fromScore: null }];
    today = addDays(testDate, 1);
    a = Fit.assess({ runs, profile, training, today });
    m = P.materialize({ plan, assessment: a, runs, training, profile, recoveryLogs: [], plannedWorkouts: [], today, locale: 'cs' });
    checkpoints.push(m);
  }
  runThrough(m, end);
  const final = P.materialize({ plan, assessment: Fit.assess({ runs, profile, training, today: end }), runs, training, profile, recoveryLogs: [], plannedWorkouts: [], today: end, locale: 'cs' });
  return { plan, warnings: g.warnings, runs, final, checkpoints, cleared, level, goalKey, days, km };
}

/** The contract's hard rules, read independently of validatePlan. */
function checkRules(sim, label) {
  const { plan, runs, final, level, goalKey, days, cleared } = sim;
  const m = final;
  const fail = msg => assert.fail(label + ': ' + msg);
  const longest30 = date => Math.max(0, ...runs.filter(r => r.date >= addDays(date, -30) && r.date < date).map(r => r.distance));
  const weekRunKm = start => sum(runs.filter(r => r.date >= start && r.date <= addDays(start, 6)).map(r => r.distance));
  const novice = level === 'beginner' || plan.weeks.some(w => w.phase === 'bridge');
  const cadence = level === 'beginner' ? 3 : 4;
  const qMax = level === 'beginner' ? 0 : Math.min(3, P.PARAMS.qualityByDays[days.length], 2);
  const sessions = sessionsOf(m).concat(m.postRace ? m.postRace.days.map(d => d.session) : []);
  // workouts, ids, one session per date
  const dates = new Set();
  for (const s of sessions) {
    const v = W.validate(s.workout);
    if (!v.ok) fail('invalid workout ' + s.date + ' ' + JSON.stringify(v.errors));
    if (v.fitStepCount > 50) fail('FIT steps ' + v.fitStepCount);
    if (Array.from(s.workout.name).length > 40) fail('name ' + s.workout.name);
    if (!/^plan-\d{4}-\d{2}-\d{2}$/.test(s.id) || s.workout.id !== s.id) fail('id ' + s.id);
    if (dates.has(s.date)) fail('two sessions on ' + s.date);
    dates.add(s.date);
    if (!cleared && (s.type === 'timeTrial' || s.type === 'tuneUp')) fail('all-out session with screening "yes": ' + s.type + ' ' + s.date);
    if (level === 'beginner' && !['runWalk', 'easy', 'recovery', 'long', 'hillSprints', 'talkTest', 'timeTrial', 'race'].includes(s.type)) fail('beginner got ' + s.type);
  }
  // long run <= 1.10 x the longest run of the 30 days before it (runs as logged), and the absolute caps
  for (const s of sessions) {
    if (!['long', 'longFastFinish', 'longMp'].includes(s.type)) continue;
    const recent = longest30(s.date);
    if (recent > 0 && s.plannedKm > 1.1 * recent + 0.15) fail('long ' + s.date + ' ' + s.plannedKm + ' > 1.1 x ' + recent);
    // (a long run already run every week is kept, at most 150 min: second review, M10)
    const keeps = plan.inputs.habit && plan.inputs.habit.longKm && s.plannedKm <= plan.inputs.habit.longKm + 0.15 && s.plannedMinutes <= 151;
    if (goalKey === '5k' && s.plannedMinutes > 76 && !keeps) fail('5 km long run over 75 min');
    if (goalKey === '10k' && s.plannedMinutes > 106 && !keeps) fail('10 km long run over 105 min');
    if (goalKey === 'half' && (s.plannedKm > (novice ? 19 : 23) + 0.15 || s.plannedMinutes > 136) && !keeps) fail('half long cap');
    if (goalKey === 'marathon' && (s.plannedKm > 32.15 || s.plannedMinutes > 181)) fail('marathon long cap');
  }
  // the skeleton: recovery cadence (after walkToRun), tune-up only when cleared, taper weeks
  let run = 0;
  plan.weeks.forEach((w, i) => {
    if (w.phase === 'walkToRun') { if (w.kind !== 'build' || w.plannedKm !== null) fail('walkToRun week ' + i); return; }
    if (w.kind === 'recovery') { if (run > cadence) fail('recovery cadence at week ' + (i + 1)); run = 0; }
    else if (w.tuneUp) { if (run > cadence) fail('recovery cadence at week ' + (i + 1)); run = 0; }       // the tune-up week takes the recovery week's place (M9)
    else if (w.kind === 'build') { run += 1; if (run > cadence) fail('no recovery week by week ' + (i + 1)); }
  });
  if (!cleared && plan.weeks.some(w => w.tuneUp)) fail('tune-up with screening "yes"');
  if (goalKey !== 'fitness') {
    const nTaper = P.PARAMS.taper[goalKey].length;
    assert.deepEqual(plan.weeks.slice(-nTaper).map(w => w.kind), Array(nTaper - 1).fill('taper').concat(['race']), label + ' taper kinds');
    assert.ok(plan.weeks[plan.weeks.length - 1].start <= plan.goal.raceDate && plan.goal.raceDate <= addDays(plan.weeks[plan.weeks.length - 1].start, 6), label + ' race in the race week');
  }
  // weekly targets, recovery and taper factors, quality and easy share per week
  // the reverse taper after a tune-up (M2); also a week whose days were cut back right after the tune-up (shown as
  // 'weekLimited': the easy days after the race), which holds the plan's target, so the next week may return to it
  const afterRace = x => x.reasons.some(r => r.code === 'afterRaceWeek')
    || (x.reasons.some(r => r.code === 'weekLimited') && m.weeks.some((y, i) => y.tuneUp && m.weeks[i + 1] === x));
  let peak = 0;
  m.weeks.forEach((w, k) => {
    const ss = w.days.filter(d => d.session).map(d => d.session);
    const quality = ss.filter(s => QUALITY.includes(s.type));
    if (quality.length > qMax) fail('week ' + (k + 1) + ' has ' + quality.length + ' quality sessions');
    if (w.phase === 'walkToRun') {
      if (ss.some(s => !['runWalk', 'talkTest'].includes(s.type))) fail('walkToRun week with ' + ss.map(s => s.type));
      if (ss.length > 3) fail('walkToRun week with more than 3 sessions');
      return;
    }
    if (typeof w.targetKm !== 'number') fail('no target in week ' + (k + 1));
    const trainingKm = sum(ss.filter(s => !['race', 'tuneUp'].includes(s.type)).map(s => s.plannedKm));
    if (trainingKm > w.targetKm + 1.0) fail('week ' + (k + 1) + ' sessions ' + trainingKm.toFixed(1) + ' > target ' + w.targetKm);
    // reference: last week's actual; a completed recovery / taper / tune-up week is skipped (see planner.js)
    let j = k - 1;
    const asked = x => sum(x.days.filter(d => d.session).map(d => d.session.plannedKm));
    while (j >= 0 && (m.weeks[j].kind === 'recovery' || m.weeks[j].kind === 'taper' || m.weeks[j].tuneUp || afterRace(m.weeks[j])) && weekRunKm(m.weeks[j].start) >= 0.9 * asked(m.weeks[j])) j -= 1;
    const refKm = j >= 0 ? (m.weeks[j].phase === 'walkToRun' ? weekRunKm(m.weeks[j].start) : weekRunKm(m.weeks[j].start)) : weekRunKm(addDays(m.weeks[0].start, -7));
    if (w.kind === 'build' && k > 0 && refKm > 0 && w.targetKm > 1.1 * refKm + 0.5) fail('week ' + (k + 1) + ' target ' + w.targetKm + ' > 1.1 x ' + refKm.toFixed(1));
    if (novice && w.kind === 'build' && k > 1 && j >= 1) {
      let j2 = j - 1;
      while (j2 >= 0 && (m.weeks[j2].kind === 'recovery' || m.weeks[j2].kind === 'taper' || m.weeks[j2].tuneUp || afterRace(m.weeks[j2])) && weekRunKm(m.weeks[j2].start) >= 0.9 * asked(m.weeks[j2])) j2 -= 1;
      const ref2 = j2 >= 0 ? weekRunKm(m.weeks[j2].start) : 0;
      if (ref2 > 0 && w.targetKm > 1.3 * ref2 + 0.5) fail('novice week ' + (k + 1) + ' > 1.3 x two weeks back');
    }
    if (w.kind === 'build' && !w.tuneUp) peak = Math.max(peak, w.targetKm);
    if (w.kind === 'recovery') {
      const prev = m.weeks.slice(0, k).reverse().find(x => x.kind === 'build' && !x.tuneUp && x.phase !== 'walkToRun');
      if (prev && w.targetKm > 0.75 * prev.targetKm + 0.5) fail('recovery week ' + (k + 1) + ' ' + w.targetKm + ' > 0.75 x ' + prev.targetKm);
      const prevQ = prev ? prev.days.filter(d => d.session && QUALITY.includes(d.session.type)).length : 0;
      if (prev && Math.abs(daysBetween(prev.start, w.start)) === 7 && quality.length < prevQ && w.targetKm >= 30 && !(w.longKm > 0.4 * w.targetKm)) fail('recovery week ' + (k + 1) + ' dropped quality');
    }
    if (w.kind === 'taper' || w.kind === 'race') {
      const f = P.PARAMS.taper[goalKey];
      const pos = m.weeks.filter(x => x.kind === 'taper' || x.kind === 'race').indexOf(w);
      const factor = f[f.length - m.weeks.filter(x => x.kind === 'taper' || x.kind === 'race').length + pos];
      if (Math.abs(w.targetKm - factor * peak) > 0.5 && w.targetKm > factor * peak) fail('taper week ' + (k + 1) + ' ' + w.targetKm + ' vs ' + factor + ' x ' + peak);
      const trainingDays = w.days.filter(d => d.session).length;
      if (w.kind === 'taper' && trainingDays < days.length) fail('taper week dropped frequency');
    }
    // per-session T / I / R caps, easy share
    // (D4: weeks below 30 km count as 30 km; for T and I a build week of the build / specific phase as up to 40 km - qualityCap.progress)
    const floor = w.qualityFloorKm;
    if (!(floor >= 30 && floor <= 40)) fail('quality floor ' + floor + ' in week ' + (k + 1));
    if (floor > 30 && !(w.kind === 'build' && ['build', 'specific'].includes(w.phase) && level !== 'beginner')) fail('quality floor ' + floor + ' in a ' + w.kind + ' / ' + w.phase + ' week');
    const W30 = Math.max(floor, w.targetKm);
    for (const s of ss) {
      if (s.work.T > 0.10 * W30 + 0.05) fail('T cap ' + s.date + ' ' + s.type + ' ' + s.work.T);
      if (s.work.I > Math.min(10, 0.08 * W30) + 0.05) fail('I cap ' + s.date + ' ' + s.type + ' ' + s.work.I);
      if (s.work.R > Math.min(8, 0.05 * Math.max(30, w.targetKm)) + 0.05) fail('R cap ' + s.date + ' ' + s.type + ' ' + s.work.R);
    }
    const trainingSessions = ss.filter(s => !['race', 'tuneUp', 'timeTrial', 'talkTest'].includes(s.type));
    const minutes = sum(trainingSessions.map(s => s.plannedMinutes));
    const hard = sum(trainingSessions.map(s => s.hardMinutes));
    if (minutes > 0 && hard > 0.25 * minutes + 0.5) fail('easy share week ' + (k + 1) + ': hard ' + hard + ' of ' + minutes);
  });
  // key sessions >= 48 h apart, everywhere (tests and races included)
  const keys = sessions.filter(s => s.key).sort((x, y) => x.date.localeCompare(y.date));
  for (let i = 1; i < keys.length; i++) if (daysBetween(keys[i - 1].date, keys[i].date) < 2) fail('key sessions ' + keys[i - 1].date + ' / ' + keys[i].date);
  // post-race: easy only, first quality >= 10 days after the goal race
  if (m.postRace) for (const d of m.postRace.days) if (d.session.key) fail('quality after the race');
}

const MATRIX = [];
for (const goalKey of ['5k', '10k', 'half', 'marathon', 'fitness']) {
  for (const level of ['runner', 'beginner']) {
    for (const days of [[1, 3, 6], [1, 3, 5, 6], [0, 1, 3, 5, 6]]) {
      for (const km of [15, 25, 40, 60]) for (const cleared of [true, false]) if (cleared || km === 25 || km === 40) MATRIX.push([goalKey, level, days, km, cleared]);
    }
  }
}

for (const goalKey of ['5k', '10k', 'half', 'marathon', 'fitness']) {
  test('invariant matrix: ' + goalKey + ' (level × days × km × screening, run exactly as planned)', () => {
    for (const [g, level, days, km, cleared] of MATRIX.filter(x => x[0] === goalKey)) {
      const label = [g, level, days.length + 'd', km + 'km', cleared ? 'cleared' : 'screening-yes'].join(' ');
      const sim = simulate(g, level, days, km, cleared);
      for (const m of sim.checkpoints.concat([sim.final])) {
        const v = P.validatePlan(m, { runs: sim.runs.filter(r => r.date < m.meta.asOf) });
        assert.equal(v.ok, true, label + ' @' + m.meta.asOf + ': ' + JSON.stringify(v.violations.slice(0, 4)));
      }
      checkRules(sim, label);
      // the first test follows the screening, the level and what the runner has run (M1: no 5 km all-out when the longest run is under 6 km)
      if (level === 'beginner' || !cleared || km === 15) assert.equal(sim.plan.test && sim.plan.test.kind, 'talkTest', label);
      else assert.equal(sim.plan.test && sim.plan.test.kind, 'timeTrial', label);
      if (goalKey !== 'fitness') assert.equal(sim.final.status, 'finished', label);
      else assert.equal(sim.final.status, 'active', label);
      // volume follows the runner who follows the plan: no downward spiral, the planned peak is (mostly) reached
      // (the < 5 h family and the 75 min 5 km long-run cap are what keep a few cases near 0.75)
      const built = sim.final.weeks.filter(w => typeof w.targetKm === 'number' && w.kind === 'build' && !w.tuneUp).map(w => w.targetKm);
      const storedPeak = Math.max(...sim.plan.weeks.filter(w => w.kind === 'build' && !w.tuneUp && w.plannedKm).map(w => w.plannedKm));
      // (a target is never more than the running days hold: easy runs up to 70 min and the long-run cap)
      const holds = (days.length - 1) * 10 + sim.final.meta.longCaps.km;
      if (built.length) assert.ok(Math.max(...built) >= 0.7 * Math.min(storedPeak, holds), label + ' reached ' + Math.max(...built) + ' of ' + storedPeak);
    }
  });
}

test('session text: the warm-up and cool-down minutes are the steps\' own (extended, compact, both languages)', () => {
  const has = (text, part) => assert.ok(text.includes(part), part + ' in: ' + text);
  for (const locale of ['cs', 'en']) {
    const cs = locale === 'cs';
    const ctx = P.makeCtx(null, null, 360, locale);
    const ext = P.buildSession('intervals', { reps: 3, m: 800, ext: 120, extCd: 60 }, ctx);
    const st = ext.workout.steps;
    assert.equal(st[0].duration.seconds, 720);
    assert.equal(st[st.length - 1].duration.seconds, 660);
    has(ext.workout.description, cs ? 'Rozklus 12 min · běžecká cvičení · 4 rovinky.' : 'Warm-up 12 min · running drills · 4 strides.');
    has(ext.workout.description, cs ? 'Výklus 11 min.' : 'Cool-down 11 min.');
    const plain = P.buildSession('intervals', { reps: 3, m: 800 }, ctx).workout.description;
    has(plain, cs ? 'Rozklus 10 min · běžecká cvičení' : 'Warm-up 10 min · running drills');
    has(plain, cs ? 'Výklus 10 min.' : 'Cool-down 10 min.');
    const compact = P.buildSession('tempo', { min: 15, compact: true }, ctx).workout.description;
    has(compact, cs ? 'Rozklus 10 min · 4 rovinky.' : 'Warm-up 10 min · 4 strides.');
    has(compact, cs ? 'Výklus 5 min.' : 'Cool-down 5 min.');
  }
});
