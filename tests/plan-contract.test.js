// VEYVO 0.6 plan-engine contract (docs/plan-engine.md): the shared fixture states are well-formed
// v3 states, and the derived inputs the contract defines (typical weekly km, longest recent run,
// anchor candidates, accepted score) come out as tests/fixtures/plan-states.js EXPECT says.
// The helpers below are an independent reading of the contract's definitions, not app code.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const F = require('./fixtures/plan-states.js');
const Store = require('../src/core/store.js');
const Ref = require('../src/core/fitness.js');      // checked against the reference model in fitness.test.js

const DOC = fs.readFileSync(path.join(__dirname, '..', 'docs', 'plan-engine.md'), 'utf8');

// ---------------------------------------------------------------- contract vocabulary (docs/plan-engine.md)

const STATE_KEYS = ['schemaVersion', 'profile', 'runHistory', 'recoveryLogs', 'training', 'legacyMilestones', 'ignoredStravaIds',
  'ignoredHealthIds', 'plannedWorkouts', 'exportLog', 'theme', 'language', 'strava', 'intervals', 'health', 'ui'];
const PROFILE_KEYS = ['name', 'goalDistanceKm', 'targetSeconds', 'days', 'onboarded', 'goalType', 'raceDate', 'birthYear'];
const RECOVERY_KEYS = ['date', 'sleepHours', 'fatigue', 'soreness', 'note', 'readiness', 'ill', 'pain', 'restingHr'];
const TRAINING_KEYS = ['intake', 'safety', 'plan', 'history', 'fitness', 'dismissed', 'overrides', 'predictions'];
const RUN_TYPES = ['run', 'easy', 'long', 'tempo', 'intervals', 'test5k', 'race'];
const PHASES = ['base', 'build', 'specific', 'taper', 'race', 'walkToRun', 'bridge'];
const WEEK_KINDS = ['build', 'recovery', 'taper', 'race', 'test'];
const FITNESS_SOURCES = ['initial', 'race', 'test', 'trend', 'retest', 'revert'];
const OVERRIDE_KINDS = ['skip', 'move', 'shorten', 'easy', 'rest', 'keepVolume'];
const GOAL_METERS = [5000, 10000, 21097.5, 42195];
const STD_METERS = [5000, 8045, 10000, 16090, 21097.5, 42195];
const LIMITS = { weeks: 60, history: 20, fitness: 100, dismissed: 200, overrides: 500, predictions: 200 };

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SESSION_RE = /^plan-\d{4}-\d{2}-\d{2}$/;
const msOf = key => Date.UTC(+key.slice(0, 4), +key.slice(5, 7) - 1, +key.slice(8, 10));
const isDateKey = v => typeof v === 'string' && DATE_RE.test(v) && new Date(msOf(v)).toISOString().slice(0, 10) === v;
const daysBetween = (a, b) => Math.round((msOf(b) - msOf(a)) / 86400000);
const weekday = key => (new Date(msOf(key)).getUTCDay() + 6) % 7; // 0 = Monday ... 6 = Sunday
const mondayOf = key => F.addDays(key, -weekday(key));
const isNullOr = (v, check) => v === null || check(v);
const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const num = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
const round2 = x => Math.round(x * 100) / 100;

/** §3.4 typical weekly km: mean of the last N complete Monday weeks before today. */
function typicalWeeklyKm(runs, today, { declaredKm = null, excludeWeeks = [], weeks = 8 } = {}) {
  if (!runs.length) return { km: declaredKm, weeksUsed: 0, source: declaredKm === null ? null : 'declared' };
  const firstMonday = mondayOf(runs.map(r => r.date).sort()[0]);
  const thisMonday = mondayOf(today);
  const totals = [];
  for (let i = 1; i <= weeks; i++) {
    const monday = F.addDays(thisMonday, -7 * i);
    if (monday < firstMonday) break;
    if (excludeWeeks.includes(monday)) continue;
    const sunday = F.addDays(monday, 6);
    totals.push(runs.filter(r => r.date >= monday && r.date <= sunday).reduce((s, r) => s + r.distance, 0));
  }
  if (totals.length >= 4) return { km: totals.reduce((a, b) => a + b, 0) / totals.length, weeksUsed: totals.length, source: 'log' };
  return { km: declaredKm, weeksUsed: totals.length, source: declaredKm === null ? null : 'declared' };
}

/** §3.4 longest recent run: today − 30 <= date < today. */
function longestKm(runs, today, days = 30) {
  const from = F.addDays(today, -days);
  const recent = runs.filter(r => r.date >= from && r.date < today);
  return recent.length ? Math.max(...recent.map(r => r.distance)) : null;
}

/** §3.2 anchor candidate test (distance snap, age, course, race/test/all-out). */
function snapMeters(km) {
  const m = km * 1000;
  for (const std of STD_METERS) {
    const [lo, hi] = std === 5000 ? [4950, 5200] : [std * 0.97, std * 1.03];
    if (m >= lo && m <= hi) return std;
  }
  return null;
}
const isCandidate = (run, today) => snapMeters(run.distance) !== null && run.date < today && daysBetween(run.date, today) <= 183
  && run.course !== 'very' && (run.type === 'race' || run.type === 'test5k' || run.allOut === true);

// ---------------------------------------------------------------- shape checks

function checkRun(run, where) {
  assert.equal(typeof run.id, 'string', where);
  assert.ok(['manual', 'strava', 'health'].includes(run.source), where + ' source');
  assert.ok(isDateKey(run.date), where + ' date');
  assert.ok(run.startTime === null || /^\d{2}:\d{2}$/.test(run.startTime), where + ' startTime');
  assert.ok(RUN_TYPES.includes(run.type), where + ' type');
  assert.ok(num(run.distance, 0.001, 300), where + ' distance');
  assert.ok(int(run.movingSeconds, 1, 172800), where + ' movingSeconds');
  assert.ok(isNullOr(run.effort, v => int(v, 1, 10)), where + ' effort');
  assert.equal(typeof run.note, 'string', where + ' note');
  const pace = run.movingSeconds / run.distance;
  assert.ok(pace >= 150 && pace <= 720, where + ' plausible pace ' + pace);
  // optional v3 fields: absent means unknown (same as null)
  if ('feel' in run) assert.ok([null, 'easier', 'asPlanned', 'harder'].includes(run.feel), where + ' feel');
  if ('completion' in run) assert.ok([null, 'full', 'partial', 'stopped'].includes(run.completion), where + ' completion');
  if ('course' in run) assert.ok([null, 'fast', 'normal', 'hard', 'very'].includes(run.course), where + ' course');
  if ('allOut' in run) assert.ok([null, true, false].includes(run.allOut), where + ' allOut');
  if ('planSessionId' in run) assert.ok(run.planSessionId === null || (SESSION_RE.test(run.planSessionId) && isDateKey(run.planSessionId.slice(5))), where + ' planSessionId');
  if ('pain' in run && run.pain !== null) {
    assert.ok(['knee', 'groin', 'calf', 'foot', 'other'].includes(run.pain.area), where + ' pain.area');
    assert.ok(isNullOr(run.pain.level, v => int(v, 0, 10)), where + ' pain.level');
  }
  for (const hr of ['averageHeartrate', 'maxHeartrate']) if (hr in run) assert.ok(isNullOr(run[hr], v => num(v, 1, 300)), where + ' ' + hr);
  if (run.averageHeartrate && run.maxHeartrate) assert.ok(run.averageHeartrate <= run.maxHeartrate, where + ' avg <= max HR');
}

function checkPlan(plan, state, where) {
  assert.deepEqual(Object.keys(plan).sort(), ['createdAt', 'goal', 'id', 'inputs', 'rulesVersion', 'startDate', 'status', 'test', 'weeks'], where);
  assert.ok(typeof plan.id === 'string' && plan.id.length > 0, where + ' id');
  assert.ok(isDateKey(plan.createdAt), where + ' createdAt');
  assert.equal(plan.rulesVersion, 1, where + ' rulesVersion');
  assert.ok(['active', 'archived'].includes(plan.status), where + ' status');
  assert.ok(isDateKey(plan.startDate) && weekday(plan.startDate) === 0, where + ' startDate is a Monday');
  assert.ok(plan.startDate > plan.createdAt, where + ' starts after it was created');

  const g = plan.goal;
  assert.ok(['race', 'fitness'].includes(g.type), where + ' goal.type');
  assert.equal(g.type, state.profile.goalType, where + ' goal type follows the profile');
  if (g.type === 'race') {
    assert.ok(GOAL_METERS.includes(g.meters), where + ' goal.meters');
    assert.ok(isDateKey(g.raceDate), where + ' goal.raceDate');
    assert.equal(g.raceDate, state.profile.raceDate, where + ' raceDate follows the profile');
  } else {
    assert.deepEqual(g, { type: 'fitness', meters: null, raceDate: null, targetSeconds: null }, where + ' fitness goal');
  }
  assert.ok(isNullOr(g.targetSeconds, v => int(v, 60, 172800)), where + ' goal.targetSeconds');

  const inp = plan.inputs;
  assert.deepEqual(Object.keys(inp).sort(), ['days', 'level', 'longestKm', 'singles', 'weeklyHours', 'weeklyKm'], where + ' inputs');
  assert.deepEqual(inp.days, state.profile.days, where + ' inputs.days');
  assert.ok(['runner', 'beginner'].includes(inp.level), where + ' inputs.level');
  assert.equal(typeof inp.singles, 'boolean', where + ' inputs.singles');

  if (plan.test !== null) {
    assert.ok(['timeTrial', 'talkTest'].includes(plan.test.kind), where + ' test.kind');
    assert.ok(SESSION_RE.test(plan.test.sessionId), where + ' test.sessionId');
    const date = plan.test.sessionId.slice(5);
    assert.ok(date > plan.createdAt && daysBetween(date, plan.startDate) <= 7, where + ' test falls after createdAt, at most 7 days before startDate');
    if (plan.test.kind === 'timeTrial') assert.equal(state.training.safety.screening.cleared, true, where + ' a time trial needs a cleared screening');
    if (inp.level === 'beginner') assert.equal(plan.test.kind, 'talkTest', where + ' beginners take the talk test');
  }

  assert.ok(Array.isArray(plan.weeks) && plan.weeks.length >= 1 && plan.weeks.length <= LIMITS.weeks, where + ' weeks length');
  assert.equal(plan.weeks[0].start, plan.startDate, where + ' weeks[0].start === startDate');
  plan.weeks.forEach((w, i) => {
    const at = where + ' week ' + (i + 1);
    assert.equal(w.start, F.addDays(plan.startDate, 7 * i), at + ' consecutive Mondays');
    assert.ok(PHASES.includes(w.phase), at + ' phase');
    assert.ok(WEEK_KINDS.includes(w.kind), at + ' kind');
    if (w.phase === 'walkToRun') { assert.equal(w.plannedKm, null, at); assert.equal(w.plannedLongKm, null, at); }
    else assert.ok(num(w.plannedKm, 0, 300), at + ' plannedKm');
    assert.ok(isNullOr(w.plannedLongKm, v => num(v, 0, 100) && v <= w.plannedKm), at + ' plannedLongKm');
    if ('tuneUp' in w) { assert.equal(w.tuneUp, true, at + ' tuneUp'); assert.equal(w.kind, 'build', at + ' tune-up week kind'); assert.equal(w.plannedLongKm, null, at + ' a race replaces the long run'); }
    if (w.kind === 'race') assert.equal(w.plannedLongKm, null, at + ' race week has no separate long run');
  });
  const last = plan.weeks[plan.weeks.length - 1];
  if (g.type === 'race') {
    assert.equal(last.kind, 'race', where + ' the last week is the race week');
    assert.equal(mondayOf(g.raceDate), last.start, where + ' the race falls in the last week');
    assert.equal(plan.weeks.filter(w => w.kind === 'race').length, 1, where + ' one race week');
  } else {
    assert.equal(plan.weeks.length % 4, 0, where + ' fitness plans store whole 4-week blocks');
    for (let i = 3; i < plan.weeks.length; i += 4) assert.equal(plan.weeks[i].kind, 'recovery', where + ' block ends with a recovery week');
  }
}

function checkTraining(state, where) {
  const t = state.training;
  assert.deepEqual(Object.keys(t).sort(), TRAINING_KEYS.slice().sort(), where + ' training keys');
  const i = t.intake;
  assert.deepEqual(Object.keys(i).sort(), ['at', 'injury', 'level', 'longestKm', 'weeklyHours', 'weeklyKm'], where + ' intake keys');
  assert.ok([null, 'runner', 'beginner'].includes(i.level), where + ' intake.level');
  assert.ok(isNullOr(i.weeklyKm, v => num(v, 0, 300)), where + ' intake.weeklyKm');
  assert.ok(isNullOr(i.longestKm, v => num(v, 0, 100)), where + ' intake.longestKm');
  assert.ok([null, 'lt5', '5to8', 'gt8'].includes(i.weeklyHours), where + ' intake.weeklyHours');
  assert.ok([null, true, false].includes(i.injury), where + ' intake.injury');
  assert.ok(isNullOr(i.at, isDateKey), where + ' intake.at');

  assert.deepEqual(Object.keys(t.safety).sort(), ['firstMarathonAdvice', 'screening'], where + ' safety keys');
  const s = t.safety.screening;
  if (s !== null) {
    assert.deepEqual(Object.keys(s).sort(), ['answers', 'at', 'cleared', 'version'], where + ' screening keys');
    assert.equal(s.version, F.SCREENING_VERSION, where + ' screening.version');
    assert.ok(isDateKey(s.at), where + ' screening.at');
    assert.equal(s.answers.length, F.SCREENING_IDS.length, where + ' one answer per question');
    assert.ok(s.answers.every(a => typeof a === 'boolean'), where + ' answers are booleans');
    assert.equal(s.cleared, s.answers.every(a => a === false), where + ' cleared = all answers "no"');
  }
  assert.ok(isNullOr(t.safety.firstMarathonAdvice, isDateKey), where + ' firstMarathonAdvice');

  if (t.plan !== null) checkPlan(t.plan, state, where + ' plan');
  for (const [key, max] of Object.entries(LIMITS)) if (key !== 'weeks') assert.ok(t[key].length <= max, where + ' ' + key + ' cap');

  const runIds = new Set(state.runHistory.map(r => r.id));
  let prev = '';
  for (const e of t.fitness) {
    assert.deepEqual(Object.keys(e).sort(), ['at', 'fromScore', 'runIds', 'score', 'source'], where + ' fitness entry keys');
    assert.ok(isDateKey(e.at) && e.at >= prev, where + ' fitness sorted by date');
    prev = e.at;
    assert.ok(num(e.score, 27, 85) && round2(e.score) === e.score, where + ' score stored to 2 dp');
    assert.ok(FITNESS_SOURCES.includes(e.source), where + ' fitness source');
    assert.ok(e.runIds.every(id => runIds.has(id)), where + ' fitness runIds exist');
    assert.ok(isNullOr(e.fromScore, v => num(v, 0, 100)), where + ' fromScore');
  }
  for (const o of t.overrides) {
    assert.ok(isDateKey(o.date) && isDateKey(o.at) && OVERRIDE_KINDS.includes(o.kind), where + ' override');
    if (o.kind === 'move') assert.ok(isDateKey(o.to) && o.to !== o.date, where + ' move override has a target date');
  }
  for (const d of t.dismissed) assert.ok(typeof d.key === 'string' && isDateKey(d.at), where + ' dismissed');
}

function checkState(name, state) {
  const today = F.TODAY[name];
  assert.ok(isDateKey(today), name + ' TODAY');
  assert.equal(state.schemaVersion, 3, name + ' schemaVersion');
  assert.deepEqual(Object.keys(state).sort(), STATE_KEYS.slice().sort(), name + ' top-level keys');

  const p = state.profile;
  assert.deepEqual(Object.keys(p).sort(), PROFILE_KEYS.slice().sort(), name + ' profile keys');
  assert.ok(num(p.goalDistanceKm, 1, 100), name + ' goalDistanceKm');
  assert.ok(isNullOr(p.targetSeconds, v => int(v, 60, 172800)), name + ' targetSeconds');
  assert.ok(Array.isArray(p.days) && p.days.length >= 1 && p.days.every((d, i) => int(d, 0, 6) && (i === 0 || d > p.days[i - 1])), name + ' days');
  assert.ok(['race', 'fitness'].includes(p.goalType), name + ' goalType');
  assert.ok(isNullOr(p.raceDate, v => isDateKey(v) && v > today), name + ' raceDate in the future');
  if (p.goalType === 'fitness') assert.equal(p.raceDate, null, name + ' fitness goal has no race date');
  assert.ok(isNullOr(p.birthYear, v => int(v, 1900, +today.slice(0, 4) - 10)), name + ' birthYear');

  const ids = new Set();
  state.runHistory.forEach((run, i) => {
    checkRun(run, name + ' run ' + run.id);
    assert.ok(!ids.has(run.id), name + ' unique run id ' + run.id);
    ids.add(run.id);
    assert.ok(run.date < today, name + ' runs are dated before TODAY');
    if (i) assert.ok(Store.sortRuns([state.runHistory[i - 1], run])[0] === state.runHistory[i - 1], name + ' runs sorted');
  });

  let prevDate = '';
  for (const log of state.recoveryLogs) {
    assert.deepEqual(Object.keys(log).sort(), RECOVERY_KEYS.slice().sort(), name + ' recovery log keys');
    assert.ok(isDateKey(log.date) && log.date > prevDate && log.date <= today, name + ' recovery logs sorted, one per date');
    prevDate = log.date;
    assert.ok(isNullOr(log.readiness, v => int(v, 1, 5)), name + ' readiness');
    assert.ok([null, true, false].includes(log.ill) && [null, true, false].includes(log.pain), name + ' ill/pain');
    assert.ok(isNullOr(log.restingHr, v => int(v, 30, 120)), name + ' restingHr');
    assert.ok(isNullOr(log.fatigue, v => int(v, 1, 10)) && isNullOr(log.soreness, v => int(v, 0, 10)), name + ' fatigue/soreness');
  }
  checkTraining(state, name);
}

// ---------------------------------------------------------------- tests

test('the fixture module exports the five contract states', () => {
  assert.deepEqual(F.NAMES, ['ownerV2', 'halfRunner', 'beginner', 'fitnessGoal', 'marathonLowVolume']);
  for (const name of F.NAMES) {
    assert.ok(F.TODAY[name] && F.EXPECT[name], name);
    assert.ok(DOC.includes('`' + name + '`'), 'docs/plan-engine.md describes ' + name);
  }
});

test('each access returns a fresh deep copy', () => {
  const a = F.halfRunner;
  a.runHistory.length = 0;
  a.training.plan.weeks[0].plannedKm = 999;
  const b = F.halfRunner;
  assert.equal(b.runHistory.length, 45);
  assert.equal(b.training.plan.weeks[0].plannedKm, 40);
  assert.deepEqual(F.fresh('beginner'), F.beginner);
  assert.throws(() => F.fresh('nobody'), /unknown plan fixture/);
});

for (const name of F.NAMES) {
  test(name + ' is a well-formed v3 state', () => checkState(name, F[name]));
}

test('the fixtures are already in normalized form for the store on disk', () => {
  for (const name of F.NAMES) {
    const state = F[name];
    if (Store.SCHEMA_VERSION >= 3) {
      // WP-C: v3 migrate() must be the identity on the contract fixtures.
      assert.deepEqual(Store.migrate(state), state, name);
      continue;
    }
    // 0.5 store (v2): the v2 part of each state round-trips unchanged, extras included.
    for (const run of state.runHistory) assert.deepEqual(Store.normalizeRun(run, { warnings: [] }), run, name + ' ' + run.id);
    const v2 = Object.assign({}, state, { schemaVersion: 2 });
    delete v2.training;
    v2.profile = { name: state.profile.name, goalDistanceKm: state.profile.goalDistanceKm, targetSeconds: state.profile.targetSeconds,
      days: state.profile.days, onboarded: state.profile.onboarded };
    const report = Store.migrateWithReport(v2);
    assert.deepEqual(report.warnings, [], name + ' no migration warnings');
    assert.deepEqual(report.state, v2, name + ' v2 part is a fixed point');
  }
});

test('derived inputs match the contract definitions (EXPECT)', () => {
  for (const name of F.NAMES) {
    const state = F[name], today = F.TODAY[name], want = F.EXPECT[name], t = state.training;
    const exclude = t.plan ? t.plan.weeks.filter(w => ['recovery', 'taper', 'race'].includes(w.kind)).map(w => w.start) : [];
    const weekly = typicalWeeklyKm(state.runHistory, today, { declaredKm: t.intake.weeklyKm, excludeWeeks: exclude });
    assert.equal(weekly.source, want.weeklyKm.source, name + ' weeklyKm.source');
    assert.equal(weekly.weeksUsed, want.weeklyKm.weeksUsed, name + ' weeklyKm.weeksUsed');
    assert.ok(Math.abs(weekly.km - want.weeklyKm.km) < 1e-9, name + ' weeklyKm.km ' + weekly.km);
    assert.equal(longestKm(state.runHistory, today), want.longest30Km, name + ' longest30');

    const candidates = state.runHistory.filter(r => isCandidate(r, today));
    if (want.anchorRunId === null) assert.equal(candidates.length, 0, name + ' no candidates');
    else {
      assert.deepEqual(candidates.map(r => r.id), [want.anchorRunId], name + ' exactly one candidate, the anchor');
      const anchor = candidates[0];
      const score = round2(Ref.dgScore(anchor.movingSeconds, snapMeters(anchor.distance)));
      assert.equal(score, want.candidateScore, name + ' candidateScore');
      if (anchor.averageHeartrate && anchor.maxHeartrate) assert.ok(anchor.averageHeartrate >= 0.9 * anchor.maxHeartrate, name + ' anchor is not floor-only');
    }
    const accepted = t.fitness.length ? t.fitness[t.fitness.length - 1].score : null;
    assert.equal(accepted, want.acceptedScore, name + ' acceptedScore');
    const peaks = candidates.filter(r => daysBetween(r.date, today) <= 365 && r.maxHeartrate).map(r => r.maxHeartrate);
    assert.equal(peaks.length ? Math.max(...peaks) : null, want.hrMaxObserved, name + ' hrMaxObserved');
    assert.equal(t.intake.level === 'beginner' ? 'beginner' : 'anchored', want.status, name + ' status');
    assert.equal(t.plan ? t.plan.weeks.length : 0, want.planWeeks, name + ' plan weeks');
    if (want.tuneUpWeek) assert.equal(t.plan.weeks.findIndex(w => w.tuneUp) + 1, want.tuneUpWeek, name + ' tune-up week');
  }
});

test('ownerV2 mirrors the owner profile shape (synthetic runs)', () => {
  const s = F.ownerV2, today = F.TODAY.ownerV2;
  assert.deepEqual(s.profile.days, [1, 6]);
  assert.equal(s.profile.goalType, 'race');
  assert.equal(s.profile.raceDate, null);
  assert.deepEqual(s.training, F.emptyTraining());
  assert.equal(s.runHistory.length, 9);
  assert.ok(s.runHistory.every(r => r.source === 'manual' && [1, 6].includes(weekday(r.date))), 'manual runs on Tuesday + Sunday');
  const anchor = s.runHistory.find(r => r.id === F.EXPECT.ownerV2.anchorRunId);
  assert.equal(anchor.movingSeconds, 1262);
  assert.equal(anchor.allOut, true);
  // the earlier effort-9 run is only a suggested candidate: type 'run', allOut unknown
  const suggested = s.runHistory.filter(r => r.type === 'run' && r.effort >= 9 && !('allOut' in r));
  assert.equal(suggested.length, 1);
  assert.equal(isCandidate(suggested[0], today), false);
  // flags from §3.5: lowVolume (< 32 km) and outOfRange (< 16 km)
  const km = F.EXPECT.ownerV2.weeklyKm.km;
  assert.ok(km < 32 && km < 16);
  // the model gives the spec's owner numbers at this volume: 10 km 45:50, 50 % 43:32–47:54
  const pred = Ref.predictTime(1262, 5000, 10000, km);
  const band = Ref.band(pred, 10000, km);
  assert.deepEqual([pred, band.p50[0], band.p50[1]].map(Math.round), [2750, 2612, 2874]);
});

test('halfRunner matches the golden-plan inputs', () => {
  const s = F.halfRunner, plan = s.training.plan;
  assert.deepEqual(s.profile.days, [1, 3, 5, 6]);
  assert.equal(plan.startDate, '2026-11-30');
  assert.equal(plan.goal.raceDate, '2027-04-11');
  assert.equal(plan.weeks.length, 19);
  assert.equal(plan.test.sessionId, 'plan-2026-11-29');
  const tt = s.runHistory.find(r => r.planSessionId === plan.test.sessionId);
  assert.equal(tt.type, 'test5k');
  assert.equal(tt.movingSeconds, 1500);
  assert.equal(s.training.fitness[0].score, round2(Ref.dgScore(1500, 5000)));
  assert.equal(s.training.fitness[0].at >= plan.createdAt, true, 'not awaitingTest');
  assert.equal(s.training.safety.screening.cleared, true);
});

test('beginner, fitnessGoal and marathonLowVolume cover their contract cases', () => {
  const b = F.beginner;
  assert.equal(b.training.safety.screening.cleared, false, 'one screening "yes"');
  assert.equal(b.training.plan.test.kind, 'talkTest');
  assert.ok(b.runHistory.some(r => r.planSessionId === b.training.plan.test.sessionId), 'the talk test is logged');
  assert.equal(b.training.plan.weeks.filter(w => w.phase === 'walkToRun').length, 9, 'NHS weeks 1-9');
  assert.equal(b.training.fitness.length, 0, 'beginners have no score');

  const f = F.fitnessGoal;
  assert.equal(f.profile.goalType, 'fitness');
  assert.equal(f.training.plan.test, null, 'anchored by a race: no first test');
  assert.equal(f.training.overrides.length, 1);

  const m = F.marathonLowVolume;
  assert.equal(m.training.plan.goal.meters, 42195);
  assert.ok(m.training.intake.weeklyKm < 30, 'weekly30 gate fails');
  assert.equal(m.training.plan.weeks.filter(w => w.phase === 'bridge').length, 8);
  assert.ok(m.training.safety.firstMarathonAdvice, 'first-marathon advice shown');
  assert.equal(m.training.intake.injury, true);
});

test('the contract document carries the screening questions and the decisions', () => {
  for (const id of F.SCREENING_IDS) assert.ok(DOC.includes('`' + id + '`'), 'screening id ' + id);
  for (const heading of ['## 1.', 'VeyvoFitness', 'VeyvoPlanner', 'PARAMS', 'Decisions', 'schemaVersion: 3']) assert.ok(DOC.includes(heading), heading);
  for (const word of ['výběh', 'indiánský']) assert.ok(!new RegExp(word, 'i').test(DOC.replace(/Words that must never appear[^\n]*\n/, '')), 'no ' + word);
});
