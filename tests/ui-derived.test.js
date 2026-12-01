// VeyvoUI.app derived data (integration rules shared by Přehled, Můj plán and the nav badge):
// the next run keeps today in play until a run is logged that day, and derived.nextSession picks
// whatever comes first - a booked library session, the active plan's session (0.6) or the engine's
// run. Uses the real computeDerived() through VeyvoUI.app.deriveFrom(state, today), with the real
// VeyvoFitness and VeyvoPlanner on the contract fixtures (docs/plan-engine.md §7.4, §10).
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
// 0.6 plan engine (WP-A / WP-B): loaded like the page does, before the UI runtime.
globalThis.VeyvoFitness = require('../src/core/fitness.js');
try { globalThis.VeyvoPlanner = require('../src/core/planner.js'); } catch (err) { if (err.code !== 'MODULE_NOT_FOUND') throw err; }
for (const file of ['dom.js', 'icons.js', 'motion.js', 'charts.js', 'app.js']) require(path.join(SRC, 'ui', file));
const F = require('./fixtures/plan-states.js');
const { ownerState } = require('./fixtures/owner-seed.cjs');
const app = globalThis.VeyvoUI.app;
const { typo } = globalThis.VeyvoUI.fmt;
const NB = ' ';

const BASE = [
  ['2026-10-27', 'easy', 5.2, 1830, 4], ['2026-10-31', 'intervals', 6.0, 1890, 8], ['2026-11-03', 'long', 10.4, 3650, 6],
  ['2026-11-07', 'tempo', 7.0, 2180, 7], ['2026-11-10', 'run', 5.0, 1290, 9], ['2026-11-14', 'easy', 6.1, 2140, 4],
  ['2026-11-17', 'intervals', 6.5, 2010, 8], ['2026-11-21', 'long', 12.0, 4180, 6], ['2026-11-24', 'run', 5.0, 1262, 9]
];
function state({ runs = BASE, planned = [], days = [1, 6] } = {}) {
  const s = globalThis.VeyvoStore.defaultState ? globalThis.VeyvoStore.defaultState() : globalThis.VeyvoStore.load({ getItem: () => null, setItem() {}, removeItem() {} }).state;
  return Object.assign({}, s, {
    profile: { name: 'Pepa', goalDistanceKm: 5, targetSeconds: 1200, days, onboarded: true },
    runHistory: runs.map(([date, type, distance, movingSeconds, effort], i) => ({ id: 'm-' + (i + 1), source: 'manual', date, startTime: null, type, distance, movingSeconds, effort, note: '' })),
    plannedWorkouts: planned
  });
}

test('next run: Sunday is a running day, so on Sunday (nothing logged yet) the run is today', () => {
  const fri = app.deriveFrom(state(), '2026-11-27');
  assert.equal(fri.nextRun.date, '2026-11-29');
  const sun = app.deriveFrom(state(), '2026-11-29');
  assert.equal(sun.nextRun.date, '2026-11-29', 'today stays in play until a run is logged');
  assert.equal(sun.nextRun.distanceKm, 3, 'same prescription as planned on Friday');
  assert.equal(sun.nextSession.date, '2026-11-29');
  assert.equal(sun.weekStrip.find(d => d.date === '2026-11-29').status, 'planned', 'the week strip shows today as planned');
  const logged = app.deriveFrom(state({ runs: BASE.concat([['2026-11-29', 'easy', 3.1, 1080, 4]]) }), '2026-11-29');
  assert.equal(logged.nextRun.date, '2026-12-01', 'after logging today the next run is Tuesday');
});

test('next run: a rest day today does not pull the run forward, a return after a break starts today', () => {
  const sat = app.deriveFrom(state(), '2026-11-28');
  assert.equal(sat.nextRun.date, '2026-11-29', 'Saturday is not a running day');
  const breakRuns = BASE.slice(0, 8); // last run Sat 21. 11.
  const back = app.deriveFrom(state({ runs: breakRuns }), '2026-12-01'); // Tue, 10 days later
  assert.equal(back.nextRun.returnAfterBreak, true);
  assert.equal(back.nextRun.date, '2026-12-01');
});

test('nextSession: a library session booked before the engine run comes first; a tie goes to the booking', () => {
  const sat = app.deriveFrom(state({ planned: [{ date: '2026-11-28', templateId: 'intervals400' }] }), '2026-11-27');
  assert.equal(sat.nextRun.date, '2026-11-29', 'the engine still plans Sunday');
  assert.deepEqual([sat.nextSession.source, sat.nextSession.date, sat.nextSession.templateId], ['planned', '2026-11-28', 'intervals400']);
  assert.equal(sat.nextSession.workout.date, '2026-11-28');
  const tie = app.deriveFrom(state({ planned: [{ date: '2026-11-29', templateId: 'threshold' }] }), '2026-11-27');
  assert.deepEqual([tie.nextSession.source, tie.nextSession.templateId], ['planned', 'threshold']);
  assert.equal(tie.nextWorkout.id, tie.nextSession.workout.id, 'nextWorkout is the booked session on the engine date');
  const later = app.deriveFrom(state({ planned: [{ date: '2026-12-03', templateId: 'long' }] }), '2026-11-27');
  assert.deepEqual([later.nextSession.source, later.nextSession.date], ['engine', '2026-11-29']);
  const past = app.deriveFrom(state({ planned: [{ date: '2026-11-24', templateId: 'easy' }] }), '2026-11-27');
  assert.equal(past.nextSession.source, 'engine', 'a booking on a day with a logged run (or in the past) is not next');
  assert.equal(app.deriveFrom(state({ runs: [] }), '2026-11-27').nextSession, null, 'no runs, nothing booked: no next session');
});

test('typo: a separator only binds between digits, so "21:02, zpět" keeps a normal space after the comma', () => {
  assert.equal(typo('za 21:02, zpět domů', 'cs'), 'za 21:02, zpět domů');
  assert.equal(typo('5,0 km a 1:09:40 h', 'cs'), '5,0' + NB + 'km a' + NB + '1:09:40' + NB + 'h');
  assert.equal(typo('út 24. 11. v 7:30', 'cs'), 'út 24.' + NB + '11.' + NB + 'v' + NB + '7:30', 'ordinal dates bind to the next word');
  assert.equal(typo('3 runs, 12 km', 'en'), '3' + NB + 'runs, 12' + NB + 'km');
});

test('errorText: Strava auth and HTTP codes are translated and keep the status', () => {
  globalThis.VeyvoI18n.setLocale('cs');
  assert.match(app.errorText(Object.assign(new Error('Synchronizace Stravy selhala (401).'), { code: 'auth_required' })), /\(401\)/);
  globalThis.VeyvoI18n.setLocale('en');
  assert.match(app.errorText(Object.assign(new Error('Synchronizace Stravy selhala (503).'), { code: 'strava_http' })), /^Strava answered with error 503.\sTry again later.$/);
  assert.deepEqual(globalThis.VeyvoI18n.audit('ui').missing, { cs: [], en: [] });
  globalThis.VeyvoI18n.setLocale('cs');
});

test('a 5 km test logged at 5.08 km (GPS) keeps a next run, and is the pace baseline; an 8 km test session is not', () => {
  const gps = BASE.slice(0, 8).concat([['2026-11-24', 'test5k', 5.08, 1262, 9]]);
  const d = app.deriveFrom(state({ runs: gps }), '2026-11-27');
  assert.ok(d.nextRun && d.nextRun.kind === 'easy', 'the engine plans the next run');
  assert.equal(d.nextRun.date, '2026-12-01');
  assert.ok(d.nextSession && d.nextWorkout, 'next session and workout exist');
  assert.equal(d.baselineRun.id, 'm-9');
  assert.equal(d.records.fastest5k.runId, 'm-9', 'the records agree');
  // a later easy run gets its paces from that 5,08 km test, not from its own pace
  const easy = app.deriveFrom(state({ runs: gps.concat([['2026-11-26', 'easy', 6, 2160, 4]]) }), '2026-11-27');
  assert.equal(easy.baselineRun.id, 'm-9');
  assert.deepEqual([easy.nextRun.paceFast, easy.nextRun.paceSlow], [Math.round(1262 / 5.08 * 1.2 / 5) * 5, Math.round(1262 / 5.08 * 1.45 / 5) * 5]);
  // a test logged as the whole 8 km session is not a 5 km reference: the latest real 5 km is
  const whole = app.deriveFrom(state({ runs: BASE.concat([['2026-11-26', 'test5k', 8, 2700, 8]]) }), '2026-11-27');
  assert.equal(whole.baselineRun.id, 'm-9');
  assert.ok(whole.nextRun && whole.nextRun.kind === 'easy' && whole.nextRun.date === '2026-11-29');
});

// ---------------------------------------------------------------- 0.6 plan engine fields (docs/plan-engine.md §7.4)

const Store = globalThis.VeyvoStore;
const planner = () => { assert.ok(globalThis.VeyvoPlanner, 'src/core/planner.js (WP-B) is loaded'); return globalThis.VeyvoPlanner; };
const quiet = fn => { const original = console.error; console.error = () => {}; try { return fn(); } finally { console.error = original; } };

// What 0.5.0 (b6ad0b7) derived for the owner seed on Friday 2026-11-27: with no plan, 0.6 must give the same.
const OWNER_05 = {
  nextSession: { source: 'engine', date: '2026-11-29', templateId: null, workout: { id: 'plan-2026-11-29', name: 'Lehký běh 3 km', sport: 'running', source: 'plan',
    description: 'Lehký běh v tempu 5:05–6:05 /km podle tvých posledních výsledků.',
    steps: [{ kind: 'step', intensity: 'active', duration: { type: 'distance', meters: 3000 }, target: { type: 'pace', fastSecPerKm: 305, slowSecPerKm: 365 } }], date: '2026-11-29' } },
  paces: { goalSecPerKm: 240, currentSecPerKm: 250, easy: { fastSecPerKm: 305, slowSecPerKm: 365 }, rep400: { fastSecPerKm: 230, slowSecPerKm: 237 }, rep1k: { fastSecPerKm: 240, slowSecPerKm: 245 },
    threshold: { fastSecPerKm: 258, slowSecPerKm: 265 }, basis: { best5kSeconds: 1262, targetSeconds: 1200, currentFromGoal: false, goalFromBest: false }, goalReached: false }
};

test('no plan: the owner 0.5 seed (migrated to v3) derives what 0.5 did, but the library runs by feel', () => {
  globalThis.VeyvoI18n.setLocale('cs');
  const d = app.deriveFrom(Store.migrate(ownerState()), '2026-11-27');
  const ns = d.nextSession;
  assert.deepEqual({ source: ns.source, date: ns.date, templateId: ns.templateId, workout: ns.workout }, OWNER_05.nextSession);
  assert.equal(d.paces, null, 'no accepted score: by feel, never the goal pace');
  assert.ok(d.library.every(tpl => !JSON.stringify(tpl.workout.steps).includes('"pace"')), 'no pace in any library session');
  assert.equal(d.testAdvice.allowed, false, 'the all-out test waits for the health questions');
  assert.equal(d.plan, null);
  assert.equal(d.planError, null);
  assert.equal(d.fitness.accepted, null);
  assert.deepEqual(d.proposals.filter(p => p.kind !== 'initial'), [], 'no pace changes without a plan or an accepted score');
  assert.ok(d.weekStrip.every(day => day.planSession === null));
  const booked = app.deriveFrom(Store.migrate(ownerState({ plannedWorkouts: [{ date: '2026-11-28', templateId: 'intervals400' }] })), '2026-11-27');
  assert.deepEqual([booked.nextSession.source, booked.nextSession.date, booked.nextSession.templateId, booked.nextSession.workout.id], ['planned', '2026-11-28', 'intervals400', 'lib-intervals400-2026-11-28']);
});

test('halfRunner: fitness, the materialized plan and nextSession from the plan', () => {
  planner();
  const d = app.deriveFrom(F.halfRunner, F.TODAY.halfRunner);
  assert.equal(d.fitnessError, null);
  assert.equal(d.planError, null);
  assert.equal(d.fitness.status, 'anchored');
  assert.equal(d.fitness.accepted.score, 38.31);
  assert.equal(d.fitness.weeklyKm.km, 40);
  assert.equal(d.plan.status, 'active');
  assert.equal(d.plan.weeks.length, 19);
  assert.ok(d.plan.today && d.plan.today.date === '2026-12-01', 'Tuesday is a plan day');
  assert.equal(d.plan.today.id, 'plan-2026-12-01');
  assert.deepEqual([d.nextSession.source, d.nextSession.date], ['plan', '2026-12-01']);
  assert.equal(d.nextSession.session.id, 'plan-2026-12-01');
  assert.equal(d.nextSession.workout.id, 'plan-2026-12-01');
  assert.equal(d.nextSession.workout.source, 'plan');
  assert.equal(d.weekStrip.find(day => day.date === '2026-12-01').planSession.id, 'plan-2026-12-01');
  assert.ok(d.nextRun, 'the engine run stays for legacy consumers');
  // paces now come from the accepted score, in the derivePaces shape
  assert.deepEqual(Object.keys(d.paces).sort(), Object.keys(OWNER_05.paces).sort());
  assert.deepEqual([d.paces.easy.fastSecPerKm, d.paces.easy.slowSecPerKm], [Math.round(d.fitness.zones.easy.fast), Math.round(d.fitness.zones.easy.slow)]);
  assert.ok(d.prediction && d.prediction.meters === 21097.5, 'the goal prediction');
  assert.ok(d.readinessToday && ['green', 'yellow', 'red'].includes(d.readinessToday.level), 'readiness on a plan day');
  assert.deepEqual(d.accuracy, { n: 0, mape: null, medianBias: null, coverage50: null, coverage80: null, shadow: { riegel106: null, danielsGilbert: null }, entries: [] });
  assert.ok(Array.isArray(d.proposals));
  // the frozen derived() snapshot is JSON-safe (pages and tests serialize it)
  assert.doesNotThrow(() => JSON.stringify(d));
});

test('a booked library session on the plan date wins; on a later date the plan comes first', () => {
  planner();
  const same = F.halfRunner;
  same.plannedWorkouts = [{ date: '2026-12-01', templateId: 'intervals400' }];
  const d = app.deriveFrom(same, F.TODAY.halfRunner);
  assert.deepEqual([d.nextSession.source, d.nextSession.date, d.nextSession.templateId], ['planned', '2026-12-01', 'intervals400']);
  const later = F.halfRunner;
  later.plannedWorkouts = [{ date: '2026-12-02', templateId: 'intervals400' }];
  assert.equal(app.deriveFrom(later, F.TODAY.halfRunner).nextSession.source, 'plan');
  // a run logged today moves nextSession to the next plan session
  const ran = F.halfRunner;
  ran.runHistory.push({ id: 'm-today', source: 'manual', date: '2026-12-01', startTime: '07:00', type: 'easy', distance: 8, movingSeconds: 3000, effort: 4, note: '' });
  const after = app.deriveFrom(ran, F.TODAY.halfRunner);
  assert.equal(after.nextSession.source, 'plan');
  assert.ok(after.nextSession.date > '2026-12-01');
});

test('every contract fixture derives without a planner or fitness error', () => {
  planner();
  for (const name of F.NAMES) {
    const d = app.deriveFrom(F[name], F.TODAY[name]);
    assert.equal(d.fitnessError, null, name);
    assert.equal(d.planError, null, name);
    assert.equal(d.fitness.status, F.EXPECT[name].status, name);
    if (F[name].training.plan) assert.ok(d.plan && Array.isArray(d.plan.weeks), name + ' materialized');
    else assert.equal(d.plan, null, name);
  }
  const beginner = app.deriveFrom(F.beginner, F.TODAY.beginner);
  assert.equal(beginner.fitness.zones, null, 'beginners get no pace zones');
  assert.equal(beginner.prediction, null);
});

test('a corrupt training subtree or a throwing engine never bricks derived()', () => {
  const corrupt = F.halfRunner;
  corrupt.training = { plan: { id: 'x', weeks: 'broken' }, fitness: 'x', overrides: [null] };
  const d = app.deriveFrom(corrupt, F.TODAY.halfRunner);
  assert.equal(d.plan, null);
  assert.equal(d.planError, null, 'an invalid plan is no plan');
  assert.equal(d.nextSession.source, 'engine');
  assert.equal(app.deriveFrom(Object.assign(F.halfRunner, { training: 'junk' }), F.TODAY.halfRunner).plan, null);

  const P = planner(), Fit = globalThis.VeyvoFitness; // the modules may be frozen: swap in wrappers
  try {
    globalThis.VeyvoPlanner = Object.assign({}, P, { materialize: () => { throw new Error('boom'); } });
    const broken = quiet(() => app.deriveFrom(F.halfRunner, F.TODAY.halfRunner));
    assert.equal(broken.plan, null);
    assert.equal(broken.planError, 'planner-failed');
    assert.equal(broken.nextSession.source, 'engine', 'the engine takes over');
    assert.ok(broken.totals.count > 0);
    globalThis.VeyvoPlanner = P;
    globalThis.VeyvoFitness = Object.assign({}, Fit, { assess: () => { throw new Error('boom'); } });
    const noFitness = quiet(() => app.deriveFrom(F.halfRunner, F.TODAY.halfRunner));
    assert.equal(noFitness.fitness, null);
    assert.equal(noFitness.fitnessError, 'fitness-failed');
    assert.equal(noFitness.paces, null, 'with a plan everything runs by feel until a score is accepted, never by the goal (M3)');
    const noPlan = quiet(() => app.deriveFrom(Object.assign(F.ownerV2, {}), F.TODAY.ownerV2));
    assert.equal(noPlan.paces, null, 'nor without a plan');
  } finally {
    globalThis.VeyvoPlanner = P;
    globalThis.VeyvoFitness = Fit;
  }
  const withoutPlanner = globalThis.VeyvoPlanner;
  try {
    delete globalThis.VeyvoPlanner;
    const d2 = app.deriveFrom(F.halfRunner, F.TODAY.halfRunner);
    assert.equal(d2.plan, null);
    assert.equal(d2.planError, 'planner-missing');
  } finally { globalThis.VeyvoPlanner = withoutPlanner; }
});

test('predictionsDue: nothing at T−8, one frozen prediction at T−7, a late one for a race logged without it', () => {
  planner();
  const race = '2027-04-11';
  const s = F.halfRunner;
  assert.deepEqual(app.predictionsDue(s, F.addDays(race, -8)), { freeze: [], attach: [] }, 'T−8: nothing due');
  const due = app.predictionsDue(s, F.addDays(race, -7));
  assert.equal(due.freeze.length, 1, 'T−7: the goal race');
  const entry = due.freeze[0];
  assert.deepEqual([entry.id, entry.raceDate, entry.meters, entry.frozenAt, entry.late, entry.result], [race + '|21097.5', race, 21097.5, '2027-04-04', false, null]);
  assert.equal(entry.rulesVersion, 1);
  assert.deepEqual(due.attach, []);
  // stored -> nothing due any more; the race run then attaches its result
  const frozen = Store.freezePrediction(s, entry).state;
  assert.deepEqual(app.predictionsDue(frozen, F.addDays(race, -6)).freeze, []);
  const raced = JSON.parse(JSON.stringify(frozen));
  raced.runHistory.push({ id: 'strava-99', source: 'strava', stravaActivityId: '99', date: race, startTime: '09:00', type: 'race', distance: 21.2, movingSeconds: 7020, effort: 10, note: '', averageHeartrate: 176, elevationGain: 40, course: 'normal', allOut: true });
  const result = app.predictionsDue(raced, F.addDays(race, 1));
  assert.deepEqual(result.freeze, []);
  assert.deepEqual(result.attach, [{ id: entry.id, result: { runId: 'strava-99', seconds: 7020, residual: Math.log(7020 / entry.seconds), course: 'normal', allOut: true } }]);
  // the same race logged when nothing was frozen (the app was not opened that week): a late entry
  const late = F.halfRunner;
  late.runHistory.push({ id: 'm-race', source: 'manual', date: race, startTime: null, type: 'race', distance: 21.1, movingSeconds: 7100, effort: 10, note: '', planSessionId: 'plan-' + race });
  const lateDue = app.predictionsDue(late, F.addDays(race, 2));
  assert.equal(lateDue.freeze.length, 1);
  assert.equal(lateDue.freeze[0].late, true, 'excluded from the honest metrics');
  assert.equal(lateDue.attach[0].result.runId, 'm-race');
  // a passed race with no run logged gets no entry; a fitness plan has no races; no plan, nothing
  assert.deepEqual(app.predictionsDue(F.halfRunner, F.addDays(race, 3)).freeze, []);
  assert.deepEqual(app.predictionsDue(F.fitnessGoal, F.TODAY.fitnessGoal), { freeze: [], attach: [] });
  assert.deepEqual(app.predictionsDue(F.ownerV2, F.TODAY.ownerV2), { freeze: [], attach: [] });
  // applying a due set through the store is idempotent
  let next = late;
  for (const e of lateDue.freeze) next = Store.freezePrediction(next, e).state;
  for (const a of lateDue.attach) next = Store.attachPredictionResult(next, a.id, a.result).state;
  assert.deepEqual(app.predictionsDue(next, F.addDays(race, 2)), { freeze: [], attach: [] });
  assert.equal(next.training.predictions[0].result.seconds, 7100);
});

test('predictionsDue: a result follows its run - corrected, deleted, replaced by the linked race', () => {
  planner();
  const race = '2027-04-11', km = 21.0975;
  const tick = (s, today) => {
    const due = app.predictionsDue(s, today);
    let next = s;
    for (const e of due.freeze) next = Store.freezePrediction(next, e).state;
    for (const a of due.attach) next = Store.attachPredictionResult(next, a.id, a.result).state;
    assert.deepEqual(app.predictionsDue(next, today), { freeze: [], attach: [] }, 'a second pass has nothing to do');
    return next;
  };
  const frozen = tick(F.halfRunner, F.addDays(race, -5));
  const after = F.addDays(race, 1);
  const logged = Store.addRun(frozen, { date: race, distance: km, movingSeconds: 9999, type: 'race', allOut: true }, { today: after });
  const s1 = tick(logged.state, after);
  assert.equal(s1.training.predictions[0].result.seconds, 9999);
  const s2 = tick(Store.updateRun(s1, logged.run.id, { movingSeconds: 7000, course: 'hard' }, { today: after }).state, after);
  assert.deepEqual([s2.training.predictions[0].result.seconds, s2.training.predictions[0].result.course], [7000, 'hard'], 'a corrected time');
  assert.equal(app.accuracyOf(s2.training.predictions).n, 1);
  for (const gone of [Store.deleteRun(s2, logged.run.id).state, Store.applyUndo(s2, logged.undo).state, Store.updateRun(s2, logged.run.id, { distance: 10 }, { today: after }).state]) {
    const s3 = tick(gone, after);
    assert.equal(s3.training.predictions[0].result, null, 'no such race run any more');
    assert.equal(app.accuracyOf(s3.training.predictions).n, 0);
    assert.deepEqual(Store.migrate(s3), s3);
  }
  // the Strava twin takes over the id and the result keeps pointing at it
  const twin = tick(Store.importStravaRuns(s2, [{ id: 'strava-77', source: 'strava', stravaActivityId: '77', date: race, startTime: '09:00', type: 'run', distance: 21.1, movingSeconds: 7010 }]).state, after);
  assert.deepEqual([twin.training.predictions[0].result.runId, twin.training.predictions[0].result.seconds], ['strava-77', 7000]);
  // a wrong run first, then the race linked to the plan session
  const wrong = tick(Store.addRun(frozen, { date: F.addDays(race, -3), distance: km, movingSeconds: 9000, type: 'race' }, { today: after }).state, F.addDays(race, -3));
  const real = Store.addRun(wrong, { date: race, distance: km, movingSeconds: 7050, type: 'race', planSessionId: 'plan-' + race }, { today: after });
  assert.equal(tick(real.state, after).training.predictions[0].result.runId, real.run.id);
});

test('plan.createState: one write, one error shape, one undo that keeps what came after', () => {
  planner();
  const today = F.TODAY.marathonLowVolume;
  const base = F.marathonLowVolume;
  base.training = F.emptyTraining();
  const cleared = [false, false, false, false, false, false, false];
  const intake = { level: 'runner', weeklyKm: 22, longestKm: 12, weeklyHours: '5to8', injury: false };
  const input = { profile: { name: 'Nový' }, intake, screening: cleared, firstMarathonAdvice: true, singles: true, acceptInitial: true };
  const before = JSON.stringify(base);
  const r = app.plan.createState(base, input, today);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(JSON.stringify(base), before, 'the input is not mutated');
  assert.deepEqual(r.errors, []);
  assert.equal(r.plan.id, r.state.training.plan.id);
  assert.deepEqual([r.state.training.plan.inputs.singles, r.state.training.intake.singles], [true, true]);
  assert.deepEqual([r.state.training.fitness.length, r.state.training.fitness[0].source], [1, 'initial'], 'the race anchors the plan');
  assert.deepEqual(Store.migrate(r.state), r.state);
  const later = Store.upsertRecovery(r.state, { date: today, readiness: 2 }, { today }).state;
  assert.deepEqual(Store.applyUndo(later, r.undo).state, Store.upsertRecovery(base, { date: today, readiness: 2 }, { today }).state, 'Undo takes back the plan, not the check-in');
  // errors: always { code, params }, and nothing changes
  const bad = [
    [{ profile: { name: 5 } }, 'name-invalid'], [{ intake: { weeklyKm: -1 } }, 'intake-invalid'], [{ intake, screening: [true] }, 'screening-invalid'],
    [{ intake, profile: { days: [] } }, 'days-invalid'], [{ intake, plan: { id: 'x' } }, 'plan-invalid'],
    [{ intake, allOut: { [base.runHistory[0].id]: 'ano' } }, 'all-out-invalid'], [{ intake, profile: { raceDate: F.addDays(today, 3), goalType: 'race' } }, 'raceTooSoon'],
    [{ intake, acceptInitial: { score: 'x' } }, 'fitness-invalid']
  ];
  for (const [i, code] of bad) {
    const f = app.plan.createState(base, i, today);
    assert.equal(f.ok, false, code);
    assert.equal(f.errors[0].code, code, JSON.stringify(f.errors));
    assert.ok(f.errors.every(e => typeof e.code === 'string' && e.params && typeof e.params === 'object'));
    assert.deepEqual([f.state === base, f.plan, f.undo], [true, null, null]);
  }
  const P = globalThis.VeyvoPlanner;
  try {
    globalThis.VeyvoPlanner = Object.assign({}, P, { generate: () => { throw new Error('boom'); } });
    assert.deepEqual(quiet(() => app.plan.createState(base, { intake }, today)).errors, [{ code: 'planner-failed', params: {} }]);
    globalThis.VeyvoPlanner = Object.assign({}, P, { generate: () => ({ ok: false, errors: ['x', { code: 'y' }, 3] }) });
    assert.deepEqual(app.plan.createState(base, { intake }, today).errors, [{ code: 'x', params: {} }, { code: 'y', params: {} }]);
    delete globalThis.VeyvoPlanner;
    assert.deepEqual(app.plan.createState(base, { intake }, today).errors, [{ code: 'planner-missing', params: {} }]);
  } finally { globalThis.VeyvoPlanner = P; }
});

test('plan.createState: "Nemám závod" and the all-out answers', () => {
  planner();
  const today = F.TODAY.marathonLowVolume;
  const base = F.marathonLowVolume;
  base.training = F.emptyTraining();
  const raceRun = base.runHistory.find(r => r.type === 'race');
  raceRun.allOut = true;
  const input = { intake: { level: 'runner', weeklyKm: 22, longestKm: 12, weeklyHours: 'lt5', injury: false }, screening: [false, false, false, false, false, false, false], acceptInitial: true };
  const none = app.plan.createState(base, Object.assign({ noRace: true, allOut: { [raceRun.id]: false } }, input), today);
  assert.equal(none.ok, true, JSON.stringify(none.errors));
  assert.deepEqual(none.state.runHistory, base.runHistory, 'no run is rewritten');
  assert.equal(none.plan.test.kind, 'timeTrial', 'this plan starts with a test');
  assert.deepEqual(none.state.training.fitness, [], 'no paces from the race');
  const said = app.plan.createState(base, Object.assign({ allOut: { [raceRun.id]: false, gone: true } }, input), today);
  assert.equal(said.state.runHistory.find(r => r.id === raceRun.id).allOut, false, "the runner's own answer is stored");
  assert.deepEqual(Store.applyUndo(said.state, said.undo).state, base, 'and taken back with the plan');
});

test('plan.createState checks the test day the runner picked; checkTestDate', () => {
  const P = planner();
  const today = F.TODAY.marathonLowVolume;
  const base = F.marathonLowVolume;
  base.training = F.emptyTraining();
  base.runHistory = base.runHistory.filter(r => r.type !== 'race' && r.allOut !== true && r.date < F.addDays(today, -3));
  base.runHistory.push({ id: 'm-hard', source: 'manual', date: today, startTime: null, type: 'intervals', distance: 6, movingSeconds: 2100, effort: 9, note: '' });
  const range = P.testWindow(today);
  const make = testDate => app.plan.createState(base, { noRace: true, intake: { level: 'runner', weeklyKm: 22, longestKm: 12, weeklyHours: 'lt5', injury: false }, screening: [false, false, false, false, false, false, false], testDate }, today);
  const good = F.addDays(today, 3);
  assert.ok(good >= range.from && good <= range.to);
  const ok = make(good);
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(ok.plan.test.sessionId, 'plan-' + good);
  for (const date of [today, F.addDays(today, -1), F.addDays(range.to, 1), '2026-02-30', 'x', 5]) {
    assert.deepEqual(make(date).errors, [{ code: 'test-date-invalid', params: { from: range.from, to: range.to } }], String(date));
  }
  for (const date of [F.addDays(today, 1), F.addDays(today, 2)]) assert.deepEqual(make(date).errors, [{ code: 'test-date-blocked', params: { date } }], date);
  assert.equal(app.plan.checkTestDate(good, { runs: base.runHistory, today }), null);
  const foreign = JSON.parse(JSON.stringify(ok.plan));
  foreign.test.sessionId = 'plan-' + F.addDays(range.to, 5);
  assert.equal(app.plan.createState(base, { plan: foreign }, today).errors[0].code, 'test-date-invalid', 'a given plan is checked too');
  // no test due (a race anchors the plan): the day does not matter
  const anchored = F.marathonLowVolume;
  anchored.training = F.emptyTraining();
  assert.equal(app.plan.createState(anchored, { intake: { level: 'runner', weeklyKm: 22, longestKm: 12, weeklyHours: 'lt5', injury: false }, screening: [false, false, false, false, false, false, false], testDate: today }, today).ok, true);
});

test('accuracyOf: honest results only (late excluded), MAPE, median bias, 50 % / 80 % coverage, shadow predictors', () => {
  const entry = (id, seconds, actual, late, shadow) => ({ id, raceDate: id.slice(0, 10), meters: 10000, frozenAt: '2026-01-01', late, seconds, p50: [seconds * 0.97, seconds * 1.035], p80: [seconds * 0.93, seconds * 1.08],
    shadow: shadow || { riegel106: seconds * 0.98, danielsGilbert: seconds * 1.01 }, result: actual === null ? null : { runId: 'r-' + id, seconds: actual, residual: Math.log(actual / seconds), course: 'normal', allOut: true } });
  const list = [entry('2026-03-01|10000', 3000, 3060, false), entry('2026-05-01|10000', 3000, 2850, false), entry('2026-09-01|10000', 3000, 3600, true), entry('2026-10-01|10000', 3000, null, false)];
  const a = app.accuracyOf(list);
  assert.equal(a.n, 2);
  assert.equal(a.entries.length, 3, 'every entry with a result is listed, late ones flagged');
  assert.equal(a.entries.find(e => e.late).actual, 3600);
  assert.ok(Math.abs(a.mape - (60 / 3060 + 150 / 2850) / 2 * 100) < 1e-9);
  assert.ok(Math.abs(a.medianBias - ((3060 / 3000 - 1) + (2850 / 3000 - 1)) / 2 * 100) < 1e-9);
  assert.equal(a.coverage50, 0.5, '3060 inside the 50 % range, 2850 outside it');
  assert.equal(a.coverage80, 1);
  assert.ok(Math.abs(a.shadow.riegel106 - (Math.abs(3060 - 2940) / 3060 + Math.abs(2850 - 2940) / 2850) / 2 * 100) < 1e-9);
  assert.deepEqual(app.accuracyOf([]), { n: 0, mape: null, medianBias: null, coverage50: null, coverage80: null, shadow: { riegel106: null, danielsGilbert: null }, entries: [] });
  assert.deepEqual(app.accuracyOf('x').entries, []);
});

// ---------------------------------------------------------------- second review: health states, predictions, duplicates
const withPlan = (patch, body) => {
  const P = planner();
  try {
    globalThis.VeyvoPlanner = Object.assign({}, P, { materialize: o => { const m = P.materialize(o); return m ? Object.assign({}, m, patch(m)) : m; } });
    return body();
  } finally { globalThis.VeyvoPlanner = P; }
};

test('after a "yes" no prediction and no "realistic" verdict reach the UI', () => {
  planner();
  const s = Store.recordScreening(F.halfRunner, { answers: [false, true, false, false, false, false, false] }, { today: '2026-12-01' }).state;
  const d = app.deriveFrom(s, '2026-12-01');
  assert.deepEqual([d.safety.doctor, d.predictionHidden, d.prediction, d.fitness.goal, d.fitness.realism, d.fitness.predictions], [true, true, null, null, null, {}]);
  assert.equal(app.deriveFrom(F.halfRunner, '2026-12-01').predictionHidden, false);
});

test('plan.health stop offers nothing (no engine run, no booked session); ill offers nothing today', () => {
  const booked = JSON.parse(JSON.stringify(F.halfRunner));
  booked.plannedWorkouts = [{ date: '2026-12-01', templateId: 'easy' }, { date: '2026-12-04', templateId: 'easy' }];
  withPlan(() => ({ today: null, next: null, health: { state: 'stop', code: 'persistentPain', confirm: 'painClear' } }), () => {
    assert.equal(app.deriveFrom(F.halfRunner, '2026-12-01').nextSession, null);
    assert.equal(app.deriveFrom(booked, '2026-12-01').nextSession, null);
  });
  withPlan(m => ({ today: null, next: m.next, health: { state: 'ill', code: 'ill' } }), () => {
    const d = app.deriveFrom(booked, '2026-12-01');
    assert.ok(d.nextSession.date > '2026-12-01', 'not the session booked for today');
  });
});

test('M4: the engine and the statistics read each run once, the log keeps every record', () => {
  planner();
  const s = JSON.parse(JSON.stringify(F.halfRunner));
  const real = app.deriveFrom(s, '2026-12-01');
  s.runHistory = s.runHistory.concat(s.runHistory.map((r, i) => Object.assign({}, r, { id: 'strava-' + (900 + i), stravaActivityId: String(900 + i), source: 'strava', distance: Math.round(r.distance * 0.98 * 100) / 100, type: 'run', effort: null, planSessionId: undefined })));
  const d = app.deriveFrom(Store.migrate(s), '2026-12-01');
  assert.equal(d.runs.length, real.runs.length);
  assert.equal(d.allRuns.length, s.runHistory.length);
  assert.equal(d.runsDesc.length, s.runHistory.length);
  assert.ok(Object.keys(d.duplicates).length > 0);
  assert.deepEqual([d.totals.distanceKm, d.fitness.weeklyKm.km], [real.totals.distanceKm, real.fitness.weeklyKm.km]);
});

test('app.plan.confirmTestRun: the test run is linked, a longer recording is split without losing a kilometre', () => {
  const base = Store.addRun(Store.DEFAULT_STATE(), { date: '2026-12-03', type: 'run', distance: 10.3, movingSeconds: 3600, effort: 10, note: 'x' }, { today: '2026-12-03', nowMs: 7 }).state;
  const o = { sessionId: 'plan-2026-12-03', kind: 'timeTrial', today: '2026-12-03', nowMs: 9 };
  assert.deepEqual(app.confirmTestRunState(base, 'm-7', o).errors, ['test-time-required']);
  assert.deepEqual(app.confirmTestRunState(base, 'm-7', Object.assign({ seconds: 3500 }, o)).errors, ['test-time-invalid']);
  const r = app.confirmTestRunState(base, 'm-7', Object.assign({ seconds: 1500 }, o));
  assert.ok(r.ok, JSON.stringify(r.errors));
  const test = r.state.runHistory.find(x => x.type === 'test5k'), rest = r.state.runHistory.find(x => x.id === 'm-7');
  assert.deepEqual([test.distance, test.movingSeconds, test.allOut, test.planSessionId, test.separate], [5, 1500, true, 'plan-2026-12-03', true]);
  assert.deepEqual([rest.distance, rest.movingSeconds, rest.type, rest.note], [5.3, 2100, 'easy', 'x']);
  assert.deepEqual(Store.applyUndo(r.state, r.undo).state.runHistory, base.runHistory, 'one Undo');
  const exact = Store.addRun(Store.DEFAULT_STATE(), { date: '2026-12-03', type: 'run', distance: 5.02, movingSeconds: 1500 }, { today: '2026-12-03', nowMs: 7 }).state;
  const e = app.confirmTestRunState(exact, 'm-7', o);
  assert.deepEqual([e.state.runHistory.length, e.run.type, e.run.allOut, e.run.planSessionId], [1, 'test5k', true, 'plan-2026-12-03']);
  const short = Store.addRun(Store.DEFAULT_STATE(), { date: '2026-12-03', type: 'run', distance: 3, movingSeconds: 1000 }, { today: '2026-12-03', nowMs: 7 }).state;
  assert.deepEqual(app.confirmTestRunState(short, 'm-7', o).errors, ['test-too-short']);
});

// ---------------------------------------------------------------- the engine inputs of the second review (docs/plan-engine.md §14.11–14.13)
const CLEAR = [false, false, false, false, false, false, false];
const setup2 = (extra, changes) => {
  planner();
  const s = Store.migrate(Object.assign(Store.DEFAULT_STATE(), extra));
  Object.assign(s.profile, { name: 'J', onboarded: true, days: [1, 3, 5, 6], goalDistanceKm: 10, goalType: 'race', raceDate: '2027-03-14', birthYear: 1990 });
  return Object.assign({ state: s, input: { intake: { level: 'runner', weeklyKm: 40, longestKm: 14, weeklyHours: 'lt5', injury: false }, screening: CLEAR, noRace: true } }, changes);
};
const easyRuns = (from, n, last, km) => {
  const out = [];
  for (let i = 0; i < n; i++) { const date = F.addDays(from, 2 * i); if (date <= last) out.push({ id: 'm-e' + i, source: 'manual', date, startTime: null, type: 'easy', distance: km || 9, movingSeconds: (km || 9) * 356, effort: 3, note: '' }); }
  return out;
};

test('checkTestDate / createState: the planner\'s own test day behind the window (testAfterBreak) is accepted, others are not', () => {
  const today = '2026-11-27';
  const { state, input } = setup2({ runHistory: easyRuns('2026-09-10', 40, '2026-11-07', 14) });
  const made = app.plan.createState(state, input, today);
  assert.ok(made.ok, JSON.stringify(made.errors));
  const own = made.plan.test.sessionId.slice(5);
  assert.ok(made.warnings.some(w => w.code === 'testAfterBreak'), JSON.stringify(made.warnings.map(w => w.code)));
  assert.ok(own > globalThis.VeyvoPlanner.testWindow(today, made.plan.startDate).to, own);
  const picked = app.plan.createState(state, Object.assign({ testDate: own }, input), today);
  assert.deepEqual([picked.ok, picked.ok && picked.plan.test.sessionId], [true, 'plan-' + own]);
  assert.equal(app.plan.createState(state, Object.assign({ testDate: F.addDays(own, 9) }, input), today).errors[0].code, 'test-date-invalid');
  const given = app.plan.createState(state, Object.assign({ plan: JSON.parse(JSON.stringify(made.plan)) }, input), today);
  assert.deepEqual([given.ok, given.errors], [true, []], 'a plan handed over with that day');
});

test('generateInput: recovery logs, denied test runs and the last plan of the history reach the planner', () => {
  const today = '2026-12-01';
  const { state, input } = setup2({ runHistory: easyRuns('2026-10-01', 40, '2026-11-26') });
  const first = app.plan.createState(state, Object.assign({ testDate: '2026-11-29' }, input), '2026-11-27');
  assert.ok(first.ok, JSON.stringify(first.errors));
  const ran = Store.addRun(first.state, { date: '2026-11-29', type: 'run', distance: 10.3, movingSeconds: 3600 }, { today, nowMs: 5 }).state;
  const archived = Store.archivePlan(ran, { today });
  assert.ok(archived.ok);
  const again = app.plan.createState(archived.state, input, today);
  assert.ok(again.ok, JSON.stringify(again.errors));
  assert.equal(again.plan.inputs.attempted, '2026-11-29', 'the run on the test day of the archived plan may have been the test');
  assert.ok(again.plan.test.sessionId.slice(5) >= '2026-12-13', again.plan.test.sessionId);
  const denied = Store.declineProposal(archived.state, 'testRun:m-5', { today }).state;
  assert.equal(app.plan.createState(denied, input, today).plan.inputs.attempted, '2026-11-29', 'also after a "no": a run on a test day keeps the next all-out test 14 days away');
  // the goal race of the plan before counts, unless that plan was given up long before it
  const withPast = endDate => { const s = JSON.parse(JSON.stringify(state)); s.training.history = [{ id: 'pl-old', goal: { type: 'race', meters: 42195, raceDate: '2026-11-29', targetSeconds: null }, startDate: '2026-08-03', endDate, status: 'archived' }]; return Store.migrate(s); };
  assert.deepEqual(app.plan.createState(withPast('2026-11-29'), input, today).plan.inputs.raced, { date: '2026-11-29', km: 42.2 });
  assert.equal(app.plan.createState(withPast('2026-10-10'), input, today).plan.inputs.raced, undefined);
});

test('plan setup: a delayed start moves the test days (testWindow(today, startDate)); the planner\'s pick after a break is fixed', () => {
  require('../src/ui/plan-setup.js');
  const ps = globalThis.VeyvoUI.planSetup;
  const today = '2026-12-02';
  const { state } = setup2({ runHistory: easyRuns('2026-10-01', 40, '2026-11-30') });
  const draft = patch => Object.assign(ps.draftFromState(state, { today }), { level: 'runner', weeklyKm: 31, weeklyHours: 'lt5', injury: false, noRace: true, screening: CLEAR.slice() }, patch);
  const fever = draft({ screening: [false, false, false, false, false, false, true] });
  const ctx = { state, today, reason: 'regenerate' };
  const tc = ps.firstTest(fever, ctx);
  assert.deepEqual([tc.kind, tc.fixedDate], ['talkTest', undefined]);
  assert.ok(tc.planStart > '2026-12-07', 'the start is delayed: ' + tc.planStart);
  const pick = ps.testDays(today, { days: [1, 3, 5, 6], runs: state.runHistory, kind: tc.kind, own: tc.own, planStart: tc.planStart });
  const range = globalThis.VeyvoPlanner.testWindow(today, tc.planStart);
  assert.deepEqual([pick.days[0].date, pick.days[pick.days.length - 1].date], [tc.planStart, range.to]);
  const ok = app.plan.createState(state, ps.planInput(Object.assign(fever, { testDate: tc.own }), ctx), today);
  assert.deepEqual([ok.ok, ok.ok && ok.plan.test.sessionId], [true, 'plan-' + tc.own]);
  // after a break the test is not a choice
  const { state: rested } = setup2({ runHistory: easyRuns('2026-09-10', 40, '2026-11-07', 14) });
  const friday = '2026-11-27';
  const d2 = Object.assign(ps.draftFromState(rested, { today: friday }), { level: 'runner', weeklyKm: 40, longestKm: 14, weeklyHours: 'lt5', injury: false, noRace: true, screening: CLEAR.slice() });
  const t2 = ps.firstTest(d2, { state: rested, today: friday, reason: 'regenerate' });
  assert.ok(t2.own > '2026-12-06', t2.own);
  assert.equal(t2.fixedDate, t2.own);
  assert.deepEqual(ps.validateStep('first', d2, { test: t2, today: friday, state: rested }), {}, 'no day has to be picked');
});
