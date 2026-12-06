// VEYVO 0.9.1 (owner): a run logged after the plan was made lifts the coming weeks (rebaseFromRuns), a 15-20 km week keeps
// its fast session (compact warm-up), and a fitness plan has VO2max intervals every other build week. docs/plan-engine.md §5.2.
const test = require('node:test');
const assert = require('node:assert/strict');

const P = require('../src/core/planner.js');
const Fit = require('../src/core/fitness.js');
const Store = require('../src/core/store.js');

const TODAY = '2026-12-06';                     // a Sunday: the plan starts on Monday 2026-12-07
const CLEARED = [false, false, false, false, false, false, false];
const addDays = (d, n) => { const t = new Date(d + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };

function setup(o) {
  const opt = Object.assign({ weeklyKm: 4, level: 'runner', goal: { goalType: 'fitness' }, days: [1, 3, 5] }, o);
  const profile = Object.assign({ days: opt.days, birthYear: 1995 }, opt.goal);
  const intake = { level: opt.level, weeklyKm: opt.weeklyKm, weeklyKmAt: TODAY, longestKm: null, longestKmAt: TODAY, at: TODAY };
  const training = { intake, safety: { screening: { version: 1, at: TODAY, answers: CLEARED.slice(), cleared: true }, firstMarathonAdvice: null }, fitness: [] };
  const runs = (opt.runs || []).slice();
  const input = today => ({ profile, intake, safety: training.safety, runs, today, assessment: Fit.assess({ runs, profile, training, today }) });
  const g = P.generate(input(TODAY));
  assert.equal(g.ok, true, JSON.stringify(g.errors));
  training.plan = g.plan;
  const mat = today => P.materialize({ plan: training.plan, assessment: Fit.assess({ runs, profile, training, today }), runs, training, profile, recoveryLogs: [], plannedWorkouts: [], today, locale: 'cs' });
  return { g, runs, profile, training, input, mat };
}
const ownerRun = (effort, date) => ({ id: 'own', source: 'manual', date: date || TODAY, type: 'run', distance: 8, movingSeconds: 35 * 60, averageHeartrate: 145, effort, completion: 'full', note: '' });

test('owner case: 4 km a week declared, then an easy 8 km run logged: the coming weeks start from the run', () => {
  const s = setup();
  assert.ok(s.mat(TODAY).weeks[0].targetKm <= 5);
  s.runs.push(ownerRun(4));
  const rb = P.rebaseFromRuns(s.training.plan, s.input(TODAY));
  assert.ok(rb, 'lifted');
  assert.equal(rb.fromKm, 4);
  assert.ok(rb.toKm >= 17, 'to ' + rb.toKm);
  assert.equal(rb.plan.id, s.training.plan.id);
  assert.equal(rb.plan.startDate, s.training.plan.startDate);
  assert.deepEqual(rb.plan.test, s.training.plan.test);
  assert.equal(rb.plan.inputs.weeklySource, 'runs');
  assert.ok(Store.normalizePlan(rb.plan), 'the store keeps it');
  s.training.plan = rb.plan;
  const m = s.mat(TODAY);
  assert.ok(m.weeks[0].targetKm >= 12, 'first week ' + m.weeks[0].targetKm);
  assert.ok(m.weeks[2].targetKm >= 15, 'third week ' + m.weeks[2].targetKm);
  assert.deepEqual(P.validatePlan(m, { runs: s.runs }).violations, []);
  // once lifted, the same run lifts nothing more
  assert.equal(P.rebaseFromRuns(s.training.plan, s.input(TODAY)), null);
  assert.equal(P.rebaseFromRuns(s.training.plan, s.input(addDays(TODAY, 2))), null);
});

test('rebase: a very hard run, a beginner, a small step or a past week lift nothing', () => {
  const hard = setup({ weeklyKm: 10 });        // (with 4 declared the 8 km of the week are more than that, at any effort)
  hard.runs.push(ownerRun(9));
  assert.equal(P.rebaseFromRuns(hard.training.plan, hard.input(TODAY)), null);
  const beginner = setup({ level: 'beginner' });
  beginner.runs.push(ownerRun(3));
  assert.equal(P.rebaseFromRuns(beginner.training.plan, beginner.input(TODAY)), null);
  const enough = setup({ weeklyKm: 18 });
  enough.runs.push(ownerRun(3));
  assert.equal(P.rebaseFromRuns(enough.training.plan, enough.input(TODAY)), null);
  // in the second week: the weeks that are over keep their stored km
  const later = setup();
  later.runs.push(ownerRun(3, addDays(TODAY, 9)));
  const rb = P.rebaseFromRuns(later.training.plan, later.input(addDays(TODAY, 9)));
  assert.ok(rb);
  assert.deepEqual(rb.plan.weeks.slice(0, 2), later.training.plan.weeks.slice(0, 2));
  assert.ok(rb.plan.weeks[2].plannedKm > later.training.plan.weeks[2].plannedKm);
});

test('a run of today counts for a plan made today', () => {
  const s = setup({ runs: [ownerRun(4)] });
  assert.ok(s.g.warnings.some(w => w.code === 'fromRuns'));
  assert.ok(s.g.plan.inputs.weeklyKm >= 17, String(s.g.plan.inputs.weeklyKm));
});

test('two months of a fitness plan at about 20 km a week: VO2max intervals, not only short easy runs', () => {
  const s = setup({ runs: [ownerRun(4, addDays(TODAY, -1))] });
  const start = s.training.plan.startDate;
  for (let d = start; d < addDays(start, 63); d = addDays(d, 1)) {
    const x = s.mat(d).today;
    if (!x) continue;
    const T = P.SESSION_TYPES[x.type];
    s.runs.push({ id: 'r' + d, source: 'manual', date: d, type: T.runType === 'test5k' ? 'race' : T.runType, distance: x.plannedKm, movingSeconds: Math.round(x.plannedKm * 330), effort: T.rpe, completion: 'full', planSessionId: x.id, note: '' });
  }
  const m = s.mat(addDays(start, 63));
  const weeks = m.weeks.slice(0, 9);
  const types = weeks.map(w => w.days.filter(d => d.session).map(d => d.session.type));
  const fast = types.filter(t => t.some(x => P.SESSION_TYPES[x].family === 'quality')).length;
  const vo2 = types.filter(t => t.includes('intervals')).length;
  assert.ok(fast >= 5, 'weeks with a fast session: ' + JSON.stringify(types));
  assert.ok(vo2 >= 2, 'weeks with intervals: ' + JSON.stringify(types));
  assert.ok(weeks[8].targetKm >= 20, 'week 9: ' + weeks[8].targetKm);
  assert.deepEqual(P.validatePlan(m, { runs: s.runs }).violations, []);
  // the fast days of these small weeks take the compact warm-up, and say so
  const compact = [].concat(...weeks.map(w => w.days)).map(d => d.session).filter(x => x && x.params && x.params.compact);
  assert.ok(compact.length > 0);
  for (const x of compact) {
    assert.ok(x.workout.description.includes('Rozklus 10 min · 4 rovinky.'), x.workout.description);
    assert.ok(x.workout.description.includes('Výklus 5 min.'), x.workout.description);
    assert.ok(!x.workout.steps.some(st => st.label === 'Běžecká cvičení'));
  }
});

test('texts of 0.9.1 exist in both languages', () => {
  for (const locale of ['cs', 'en']) {
    assert.ok(P.MESSAGES[locale].desc.warmupShort, locale);
    assert.ok(P.MESSAGES[locale].desc.cooldownShort, locale);
  }
});
