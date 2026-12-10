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
  const input = today => ({ profile, intake, safety: training.safety, runs, today, training, assessment: Fit.assess({ runs, profile, training, today }) });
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
  const kinds = s.training.plan.weeks.map(w => w.kind + w.phase);
  s.runs.push(ownerRun(4));
  const rb = P.rebaseFromRuns(s.training.plan, s.input(TODAY));
  assert.ok(rb, 'lifted');
  assert.equal(rb.kind, 'lift');
  assert.equal(rb.fromKm, 4);
  assert.ok(rb.toKm >= 17, 'to ' + rb.toKm);
  assert.equal(rb.plan.id, s.training.plan.id);
  assert.equal(rb.plan.startDate, s.training.plan.startDate);
  assert.deepEqual(rb.plan.test, s.training.plan.test);
  assert.deepEqual(rb.plan.weeks.map(w => w.kind + w.phase), kinds, 'the recovery rhythm and the phases stay');
  assert.equal(rb.plan.inputs.weeklySource, 'runs');
  assert.equal(rb.plan.inputs.longestKm, 8, 'the run of today is the longest run');
  assert.ok(Store.normalizePlan(rb.plan), 'the store keeps it');
  s.training.plan = rb.plan;
  const m = s.mat(TODAY);
  assert.ok(m.weeks[0].targetKm >= 12, 'first week ' + m.weeks[0].targetKm);
  assert.ok(m.weeks[0].longKm >= 5, 'first long run ' + m.weeks[0].longKm);
  assert.ok(m.weeks[2].targetKm >= 15, 'third week ' + m.weeks[2].targetKm);
  assert.deepEqual(P.validatePlan(m, { runs: s.runs }).violations, []);
  // once lifted, the same run lifts nothing more
  assert.equal(P.rebaseFromRuns(s.training.plan, s.input(TODAY)), null);
  assert.equal(P.rebaseFromRuns(s.training.plan, s.input(addDays(TODAY, 2))), null);
});

test('the run that lifted the plan deleted, or made shorter: the plan goes back', () => {
  const s = setup();
  const original = JSON.parse(JSON.stringify(s.training.plan));
  s.runs.push(ownerRun(4));
  s.training.plan = P.rebaseFromRuns(s.training.plan, s.input(TODAY)).plan;
  s.runs.length = 0;
  const back = P.rebaseFromRuns(s.training.plan, s.input(TODAY));
  assert.equal(back.kind, 'revert');
  assert.deepEqual(back.plan.weeks, original.weeks);
  assert.equal(back.plan.inputs.weeklyKm, 4);
  assert.equal(back.plan.rebasedFrom, undefined);
  // a typo fixed (42 -> 4.2 km): back, and nothing lifts it again
  const t = setup();
  t.runs.push(Object.assign(ownerRun(3), { distance: 42, movingSeconds: 42 * 330 }));
  t.training.plan = P.rebaseFromRuns(t.training.plan, t.input(TODAY)).plan;
  t.runs[0] = Object.assign({}, t.runs[0], { distance: 4.2, movingSeconds: 4.2 * 330 });
  const fixed = P.rebaseFromRuns(t.training.plan, t.input(TODAY));
  assert.equal(fixed.kind, 'revert');
  assert.ok(fixed.plan.inputs.weeklyKm < 12, 'what the 4.2 km run shows: ' + fixed.plan.inputs.weeklyKm);
  assert.ok(fixed.plan.weeks.every((w, i) => w.plannedKm <= 2.5 * original.weeks[i].plannedKm + 0.5));
  // an Undo of the lift is respected for two weeks
  const u = setup();
  u.training.dismissed = [{ key: 'rebase:' + u.training.plan.id, at: TODAY }];
  u.runs.push(ownerRun(4));
  assert.equal(P.rebaseFromRuns(u.training.plan, u.input(TODAY)), null);
});

test('following the plan as asked never lifts it (its own long run, its talk test, a recovery week)', () => {
  for (const o of [{ weeklyKm: 4 }, { weeklyKm: 30, days: [1, 2, 3, 5, 6] }, { weeklyKm: 15, days: [1, 3, 5, 6] }]) {
    const s = setup(o);
    let logged = 0;
    const start = s.training.plan.startDate;
    for (let d = start; d < addDays(start, 35); d = addDays(d, 1)) {
      const x = s.mat(d).today;
      if (!x) continue;
      const T = P.SESSION_TYPES[x.type];
      s.runs.push({ id: 'r' + d, source: 'manual', date: d, type: T.runType === 'test5k' ? 'race' : T.runType, distance: x.plannedKm, movingSeconds: Math.round(x.plannedKm * 330), effort: T.rpe, completion: 'full', planSessionId: x.id, note: '' });
      logged += 1;
      assert.equal(P.rebaseFromRuns(s.training.plan, s.input(d)), null, JSON.stringify(o) + ' ' + d + ' ' + x.type + ' ' + x.plannedKm);
    }
    assert.ok(logged >= 10, 'sessions run: ' + logged);
  }
});

// 0.9.2 review: the run of the setup day is on the plan's side once the plan (or its lift) knew it
const follow = (s, from, days, check) => {
  for (let d = from; d < addDays(from, days); d = addDays(d, 1)) {
    const x = s.mat(d).today;
    if (!x) continue;
    const T = P.SESSION_TYPES[x.type];
    s.runs.push({ id: 'r' + d, source: 'manual', date: d, type: T.runType === 'test5k' ? 'race' : T.runType, distance: x.plannedKm, movingSeconds: Math.round(x.plannedKm * 330), effort: T.rpe, completion: 'full', planSessionId: x.id, note: '' });
    if (check) check(d, x);
  }
};

test('a setup-day run, then the plan followed as asked: no second lift (plan made from the run, or lifted by it)', () => {
  for (const o of [{ weeklyKm: 4 }, { weeklyKm: 20 }, { weeklyKm: 24, days: [1, 3, 5] }]) {
    // made from declared km, then the run lifts it
    const a = setup(o);
    a.runs.push(ownerRun(4));
    const rb = P.rebaseFromRuns(a.training.plan, a.input(TODAY));
    if (rb) a.training.plan = rb.plan;
    follow(a, a.training.plan.startDate, 14, (d, x) => {
      const again = P.rebaseFromRuns(a.training.plan, a.input(d));
      assert.equal(again, null, JSON.stringify(o) + ' lifted ' + d + ' ' + x.type + ': ' + (again && again.fromKm + ' -> ' + again.toKm));
    });
    // made from the run (logged before the plan on the same day)
    const b = setup(Object.assign({}, o, { runs: [ownerRun(4)] }));
    follow(b, b.training.plan.startDate, 14, (d, x) => {
      const again = P.rebaseFromRuns(b.training.plan, b.input(d));
      assert.equal(again, null, JSON.stringify(o) + ' (plan from the run) lifted ' + d + ' ' + x.type + ': ' + (again && again.fromKm + ' -> ' + again.toKm));
    });
  }
});

test('a lift is settled after two weeks: editing or deleting its run later keeps the plan', () => {
  const s = setup();
  s.runs.push(ownerRun(4));
  s.training.plan = P.rebaseFromRuns(s.training.plan, s.input(TODAY)).plan;
  const lifted = JSON.stringify(s.training.plan.weeks);
  follow(s, s.training.plan.startDate, 28);
  const later = addDays(s.training.plan.startDate, 28);
  s.runs[0] = Object.assign({}, s.runs[0], { effort: 7 });
  assert.equal(P.rebaseFromRuns(s.training.plan, s.input(later)), null, 'effort changed 4 weeks later');
  s.runs.splice(0, 1);
  assert.equal(P.rebaseFromRuns(s.training.plan, s.input(later)), null, 'run deleted 4 weeks later');
  assert.equal(JSON.stringify(s.training.plan.weeks), lifted);
  // a plan session of week 1 deleted (a duplicate import) is not what lifted the plan either
  const t = setup();
  t.runs.push(ownerRun(4));
  t.training.plan = P.rebaseFromRuns(t.training.plan, t.input(TODAY)).plan;
  follow(t, t.training.plan.startDate, 5);
  assert.ok(t.training.plan.rebasedFrom.runs.every(x => x.id === 'own'), JSON.stringify(t.training.plan.rebasedFrom.runs));
  const day = addDays(t.training.plan.startDate, 5);
  t.runs.splice(1, 1);
  assert.equal(P.rebaseFromRuns(t.training.plan, t.input(day)), null);
});

test('the lifting run deleted within the window, after some plan sessions: lifted again from what is left, not back to 4 km', () => {
  const s = setup();
  s.runs.push(ownerRun(4));
  s.training.plan = P.rebaseFromRuns(s.training.plan, s.input(TODAY)).plan;
  follow(s, s.training.plan.startDate, 10);
  const day = addDays(s.training.plan.startDate, 10);
  const left = s.runs.filter(r => r.id !== 'own');
  const leftKm = left.filter(r => r.date > addDays(day, -14)).reduce((a, r) => a + r.distance, 0);
  s.runs.splice(0, 1);
  const rb = P.rebaseFromRuns(s.training.plan, s.input(day));
  assert.ok(rb, 'something changes');
  assert.ok(rb.plan.inputs.weeklyKm >= 0.4 * leftKm, 'level ' + rb.plan.inputs.weeklyKm + ' from ' + leftKm + ' km in 14 days');
  assert.ok(rb.plan.inputs.weeklyKm > 8, 'not back at the declared 4 km: ' + rb.plan.inputs.weeklyKm);
});

test('a log imported after a plan made from declared km lifts it; a plan made from a log is never lifted', () => {
  const s = setup();
  for (let w = 6; w >= 1; w--) for (const off of [0, 2, 4]) s.runs.push({ id: 'imp' + w + off, source: 'strava', date: addDays(TODAY, -7 * w + off), type: 'run', distance: 8, movingSeconds: 2100, averageHeartrate: 145, effort: 4, completion: 'full', note: '' });
  const rb = P.rebaseFromRuns(s.training.plan, s.input(TODAY));
  assert.ok(rb && rb.kind === 'lift', 'lifted by the import');
  assert.equal(rb.plan.inputs.weeklySource, 'log');
  assert.ok(rb.plan.inputs.weeklyKm >= 20, String(rb.plan.inputs.weeklyKm));
  // the same log before the plan: the plan is made from it and later runs never ratchet it up
  const runs = s.runs.slice();
  const t = setup({ runs });
  assert.equal(t.training.plan.inputs.weeklySource, 'log');
  t.runs.push(Object.assign(ownerRun(4), { distance: 16, movingSeconds: 16 * 270 }));
  assert.equal(P.rebaseFromRuns(t.training.plan, t.input(TODAY)), null);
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
  // (the first base weeks after the test can be too small for a fast session beside an 8 km long run: easy + strides)
  assert.ok(fast >= 4, 'weeks with a fast session: ' + JSON.stringify(types));
  assert.ok(types.slice(4).filter(t => t.some(x => P.SESSION_TYPES[x].family === 'quality')).length >= 3, 'after the base: ' + JSON.stringify(types));
  assert.ok(vo2 >= 2, 'weeks with intervals: ' + JSON.stringify(types));
  assert.ok(weeks[8].targetKm >= 20, 'week 9: ' + weeks[8].targetKm);
  assert.deepEqual(P.validatePlan(m, { runs: s.runs }).violations, []);
  // the fast days of these small weeks take the compact warm-up, and say so
  const compact = [].concat(...weeks.map(w => w.days)).map(d => d.session).filter(x => x && x.params && x.params.compact);
  assert.ok(compact.length > 0);
  for (const x of compact) {
    // the minutes in the text are the steps' own (an extended warm-up or cool-down included)
    const st = x.workout.steps;
    assert.ok(x.workout.description.includes('Rozklus ' + Math.round(st[0].duration.seconds / 60) + ' min · 4 rovinky.'), x.workout.description);
    assert.ok(x.workout.description.includes('Výklus ' + Math.round(st[st.length - 1].duration.seconds / 60) + ' min.'), x.workout.description);
    assert.ok(st[st.length - 1].duration.seconds < 600, 'the compact cool-down is shorter than the full one');
    assert.ok(!x.workout.steps.some(st => st.label === 'Běžecká cvičení'));
  }
});

test('heart rate over the easy cap on every run: one eased week at a time, never under 70 % of the plan', () => {
  const s = setup({ runs: [ownerRun(4, addDays(TODAY, -1))] });
  const start = s.training.plan.startDate;
  for (let d = start; d < addDays(start, 63); d = addDays(d, 1)) {
    const x = s.mat(d).today;
    if (!x) continue;
    const T = P.SESSION_TYPES[x.type];
    s.runs.push({ id: 'r' + d, source: 'manual', date: d, type: T.runType === 'test5k' ? 'race' : T.runType, distance: x.plannedKm, movingSeconds: Math.round(x.plannedKm * 330), effort: T.rpe, averageHeartrate: T.family === 'quality' || T.family === 'test' ? 175 : 170, completion: 'full', planSessionId: x.id, note: '' });
  }
  const m = s.mat(addDays(start, 63));
  const floor = 0.7 * s.training.plan.inputs.weeklyKm;
  const weeks = m.weeks.slice(1, 9);
  for (const w of weeks) if (w.kind === 'build') assert.ok(w.targetKm >= floor - 0.6, w.start + ' ' + w.targetKm + ' < ' + floor);
  const codes = weeks.map(w => (w.reasons[0] || {}).code);
  for (let i = 1; i < codes.length; i++) assert.ok(!(codes[i] === 'effortEase' && codes[i - 1] === 'effortEase'), JSON.stringify(codes));
});

test('texts of 0.9.1 exist in both languages', () => {
  for (const locale of ['cs', 'en']) {
    assert.ok(P.MESSAGES[locale].desc.warmupShort, locale);
    assert.ok(P.MESSAGES[locale].desc.cooldownShort, locale);
  }
});

test('a Strava twin of the lifting run renames it: the store keeps the lift pointing at the twin, the plan stays', () => {
  const s = setup();
  s.runs.push(Object.assign(ownerRun(4), { id: 'm-own' }));
  s.training.plan = P.rebaseFromRuns(s.training.plan, s.input(TODAY)).plan;
  const state = Store.migrate({ schemaVersion: 3, runHistory: s.runs.slice(), training: Object.assign({}, s.training) });
  assert.deepEqual(state.training.plan.rebasedFrom.runs.map(x => x.id), ['m-own']);
  const imp = Store.importStravaRuns(state, [{ id: 's-999', source: 'strava', stravaActivityId: '999', date: TODAY, type: 'run', distance: 8.03, movingSeconds: 35 * 60 + 20, averageHeartrate: 146 }]);
  const ids = imp.state.runHistory.map(r => r.id);
  assert.ok(!ids.includes('m-own'), 'the twin took the Strava id: ' + ids);
  assert.deepEqual(imp.state.training.plan.rebasedFrom.runs.map(x => x.id), ids, 'rebasedFrom follows the rename');
  const runs = imp.state.runHistory;
  const day = addDays(TODAY, 3);
  const rb = P.rebaseFromRuns(imp.state.training.plan, Object.assign(s.input(day), { runs, assessment: Fit.assess({ runs, profile: s.profile, training: s.training, today: day }) }));
  assert.equal(rb, null, 'nothing changes: ' + (rb && rb.kind));
});

// 0.9.2 review of the review: the same level again keeps the lifted weeks; an undone revert sticks; merges; old log plans
test('a duplicate of the lifting run deleted: the same level, the lifted weeks stay (also after a week boundary)', () => {
  for (const delDay of [0, 2, 8]) {
    const s = setup();
    s.runs.push(ownerRun(4), Object.assign(ownerRun(null), { id: 'own-health', source: 'health' }));
    s.training.plan = P.rebaseFromRuns(s.training.plan, s.input(TODAY)).plan;
    const d = addDays(TODAY, delDay);
    if (delDay) follow(s, addDays(TODAY, 1), delDay);
    const weeks = JSON.stringify(s.training.plan.weeks);
    s.runs.splice(1, 1);
    const rb = P.rebaseFromRuns(s.training.plan, s.input(d));
    assert.ok(!rb || rb.kind === 'update', 'day +' + delDay + ': ' + (rb && rb.kind));
    if (rb) {
      assert.equal(JSON.stringify(rb.plan.weeks), weeks, 'day +' + delDay + ': the weeks stay');
      assert.deepEqual(rb.plan.rebasedFrom.runs.map(x => x.id), ['own']);
      assert.equal(P.rebaseFromRuns(rb.plan, s.input(d)), null, 'settled');
    }
  }
});

test('an undone revert sticks: settleRebase records the runs as they are, the next sync changes nothing', () => {
  const s = setup();
  s.runs.push(Object.assign(ownerRun(null), { id: 'strava-1', source: 'strava' }));
  const lifted = P.rebaseFromRuns(s.training.plan, s.input(TODAY)).plan;
  s.training.plan = lifted;
  const d = addDays(TODAY, 2);
  s.runs[0] = Object.assign({}, s.runs[0], { distance: 6.5, movingSeconds: 6.5 * 270 });      // the Strava activity cropped
  assert.equal(P.rebaseFromRuns(s.training.plan, s.input(d)).kind, 'revert');
  s.training.plan = P.settleRebase(lifted, s.runs);                                           // the toast's Undo
  assert.deepEqual(s.training.plan.weeks, lifted.weeks);
  assert.deepEqual(s.training.plan.rebasedFrom.runs, [{ id: 'strava-1', km: 6.5, effort: null }]);
  assert.equal(P.rebaseFromRuns(s.training.plan, s.input(addDays(d, 1))), null);
  assert.equal(P.settleRebase(null, []), null);
});

test('an account merge with the Strava twin of the lifting run: the lift follows the twin, both ways', () => {
  const clone = x => JSON.parse(JSON.stringify(x));
  const s = setup();
  const base = Store.migrate({ schemaVersion: 3, profile: Object.assign({}, Store.DEFAULT_STATE().profile, s.profile, { onboarded: true }), runHistory: [], training: clone(s.training) });
  s.runs.push(Object.assign(ownerRun(4), { id: 'm-own' }));
  const ours = clone(base); ours.runHistory = clone(s.runs); ours.training.plan = P.rebaseFromRuns(s.training.plan, s.input(TODAY)).plan;
  const theirs = clone(base); theirs.runHistory = [{ id: 'strava-999', source: 'strava', stravaActivityId: '999', date: TODAY, startTime: null, type: 'run', distance: 8.03, movingSeconds: 35 * 60 + 20, averageHeartrate: 146, effort: null, note: '', name: '' }];
  const parsed = st => Store.parseBackup(Store.exportBackup(Store.migrate(st), null, {}));
  for (const [o, t] of [[ours, theirs], [theirs, ours]]) {
    const st = Store.mergeThreeWay({ state: Store.migrate(o), nutrition: null }, parsed(t), Store.mergeDigest(base, null), { today: TODAY }).state;
    const ids = st.runHistory.map(x => x.id);
    assert.deepEqual(st.training.plan.rebasedFrom.runs.map(x => x.id), ids, 'rebasedFrom ' + JSON.stringify(st.training.plan.rebasedFrom.runs) + ' runs ' + ids);
    const d = addDays(TODAY, 2);
    const input = Object.assign(s.input(d), { runs: st.runHistory, training: st.training, assessment: Fit.assess({ runs: st.runHistory, profile: s.profile, training: st.training, today: d }) });
    assert.equal(P.rebaseFromRuns(st.training.plan, input), null);
  }
});

test('a plan made from a log before 0.9.2 (no weeklySource, a habit) is not lifted by a later import either', () => {
  const runs = [];
  for (let w = 6; w >= 1; w--) for (const off of [0, 3]) runs.push({ id: 'h' + w + off, source: 'health', date: addDays(TODAY, -7 * w + off), type: 'run', distance: 5, movingSeconds: 1650, averageHeartrate: 140, effort: 4, completion: 'full', note: '' });
  const s = setup({ runs, weeklyKm: 10 });
  assert.equal(s.training.plan.inputs.weeklySource, 'log');
  assert.ok(s.training.plan.inputs.habit, 'a log plan has a habit');
  delete s.training.plan.inputs.weeklySource;                  // as stored by 0.9.1
  for (let w = 3; w >= 1; w--) for (const off of [1, 5]) s.runs.push({ id: 'imp' + w + off, source: 'strava', date: addDays(TODAY, -7 * w + off), type: 'run', distance: 9, movingSeconds: 2900, averageHeartrate: 145, effort: 4, completion: 'full', note: '' });
  assert.equal(P.rebaseFromRuns(s.training.plan, s.input(TODAY)), null);
});

test('merge review: the revert re-check (a tiny run stored rounded up, an off-plan run that carries the level, a dismissal, an unknown level)', () => {
  // a 0.15 km run stored as 0.2 is not "shorter" each time: no endless re-check, nothing changes after following the plan
  const a = setup();
  a.runs.push(ownerRun(4), { id: 'tiny', source: 'strava', date: TODAY, type: 'run', distance: 0.15, movingSeconds: 60, completion: 'full', note: '' });
  a.training.plan = P.rebaseFromRuns(a.training.plan, a.input(TODAY)).plan;
  follow(a, addDays(TODAY, 1), 8);
  assert.equal(P.rebaseFromRuns(a.training.plan, a.input(addDays(TODAY, 8))), null);

  // the setup-day run deleted while an off-plan run carries the level: the lift stays and now rests on that run
  const b = setup();
  b.runs.push(ownerRun(4));
  b.training.plan = P.rebaseFromRuns(b.training.plan, b.input(TODAY)).plan;
  b.runs.push({ id: 'x1', source: 'manual', date: addDays(TODAY, 2), type: 'easy', distance: 9, movingSeconds: 9 * 290, effort: 4, completion: 'full', note: '' });
  assert.equal(P.rebaseFromRuns(b.training.plan, b.input(addDays(TODAY, 2))), null);
  b.runs.splice(0, 1);
  const kept = P.rebaseFromRuns(b.training.plan, b.input(addDays(TODAY, 3)));
  assert.equal(kept.kind, 'update');
  assert.deepEqual(kept.plan.rebasedFrom.runs.map(x => x.id), []);
  assert.deepEqual(kept.plan.rebasedFrom.watch.map(x => x.id), ['x1'], 'the run the lift rests on now is watched');
  b.training.plan = kept.plan;
  b.runs.splice(0, 1);
  assert.equal(P.rebaseFromRuns(b.training.plan, b.input(addDays(TODAY, 4))).kind, 'revert', 'nothing behind the lift any more');

  // a dismissal (Undo of a later lift) does not turn the deletion of a duplicate into a revert
  const c = setup();
  c.runs.push(ownerRun(4), Object.assign(ownerRun(null), { id: 'own-health', source: 'health' }));
  c.training.plan = P.rebaseFromRuns(c.training.plan, c.input(TODAY)).plan;
  c.training.dismissed = [{ key: 'rebase:' + c.training.plan.id, at: addDays(TODAY, 1) }];
  c.runs.splice(1, 1);
  const dup = P.rebaseFromRuns(c.training.plan, c.input(addDays(TODAY, 2)));
  assert.ok(!dup || dup.kind === 'update', dup && dup.kind);

  // a lifted plan whose level the store dropped: deleting the lifting run still goes back
  const d = setup();
  d.runs.push(ownerRun(4));
  d.training.plan = P.rebaseFromRuns(d.training.plan, d.input(TODAY)).plan;
  d.training.plan.inputs.weeklyKm = null;
  d.runs.splice(0, 1);
  assert.equal(P.rebaseFromRuns(d.training.plan, d.input(addDays(TODAY, 2))).kind, 'revert');
});

test('re-review: a duplicate deleted does not block a later real lift, and an undone re-lift stays undone', () => {
  // the same later lift with and without a duplicate of the lifting run deleted in between
  const end = dup => {
    const s = setup();
    s.runs.push(ownerRun(4));
    if (dup) s.runs.push(Object.assign(ownerRun(null), { id: 'own-health', source: 'health' }));
    s.training.plan = P.rebaseFromRuns(s.training.plan, s.input(TODAY)).plan;
    s.runs.push({ id: 'x1', source: 'manual', date: addDays(TODAY, 1), type: 'easy', distance: 7, movingSeconds: 7 * 290, effort: 4, completion: 'full', note: '' });
    const r1 = P.rebaseFromRuns(s.training.plan, s.input(addDays(TODAY, 1)));
    if (r1) s.training.plan = r1.plan;
    if (dup) {
      s.runs.splice(s.runs.findIndex(r => r.id === 'own-health'), 1);
      const r2 = P.rebaseFromRuns(s.training.plan, s.input(addDays(TODAY, 2)));
      if (r2) s.training.plan = r2.plan;
    }
    s.runs.push({ id: 'x2', source: 'manual', date: addDays(TODAY, 4), type: 'easy', distance: 14, movingSeconds: 14 * 290, effort: 4, completion: 'full', note: '' });
    const r3 = P.rebaseFromRuns(s.training.plan, s.input(addDays(TODAY, 4)));
    return r3 && r3.kind === 'lift' ? r3.toKm : null;
  };
  assert.ok(end(false) > 17.6);
  assert.equal(end(true), end(false));

  // the coming weeks lowered after the lift (a realign), the lifting run deleted: a re-lift from what is left; after its
  // Undo (the dismissal) the next sync keeps the plan instead of offering the same lift again
  const s = setup();
  s.runs.push(Object.assign(ownerRun(4), { distance: 12, movingSeconds: 12 * 290 }),
    { id: 'b', source: 'manual', date: addDays(TODAY, -1), type: 'easy', distance: 7, movingSeconds: 7 * 290, effort: 4, completion: 'full', note: '' });
  s.training.plan = P.rebaseFromRuns(s.training.plan, s.input(TODAY)).plan;
  s.training.plan.weeks.forEach(w => { if (w.start > addDays(TODAY, 3)) w.plannedKm = Math.round(w.plannedKm / 2); });
  s.runs.splice(0, 1);
  const d = addDays(TODAY, 3);
  const first = P.rebaseFromRuns(s.training.plan, s.input(d));
  assert.equal(first.kind, 'lift');
  s.training.dismissed = [{ key: 'rebase:' + s.training.plan.id, at: d }];
  const next = P.rebaseFromRuns(s.training.plan, s.input(d));
  assert.ok(next && next.kind === 'update', next && next.kind);
  assert.equal(P.rebaseFromRuns(next.plan, s.input(d)), null, 'settled');
});

test('re-review: remapTraining renames the watched runs of a kept lift too', () => {
  const plan = { id: 'p', rebasedFrom: { runs: [{ id: 'a', km: 8, effort: 4 }], watch: [{ id: 'x1', km: 9, effort: 4 }] } };
  const t = Store.remapTraining({ plan, fitness: [], predictions: [], dismissed: [] }, new Map([['x1', 'strava-9']]));
  assert.deepEqual(t.plan.rebasedFrom.watch.map(x => x.id), ['strava-9']);
  assert.deepEqual(t.plan.rebasedFrom.runs.map(x => x.id), ['a']);
});
