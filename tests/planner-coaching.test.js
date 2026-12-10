// VEYVO coaching review (owner: about 8 km in 35 min three times a week, 5 km goal under 20:00): the fast main set grows
// over the plan (not only the warm-up), a small week keeps its reps with the compact warm-up, a 3-day 5 km plan
// alternates VO2max and threshold work and has strides, the plan made without paces still grows, and on three days the
// easy run is not left a short jog. docs/plan-engine.md §5.2.
const test = require('node:test');
const assert = require('node:assert/strict');

const P = require('../src/core/planner.js');
const Fit = require('../src/core/fitness.js');

const TODAY = '2026-12-06';                     // a Sunday: the plan starts on Monday 2026-12-07
const CLEARED = [false, false, false, false, false, false, false];
const addDays = (d, n) => { const t = new Date(d + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const G5 = { goalType: 'race', goalDistanceKm: 5, targetSeconds: 1200, raceDate: null };
const FIT = { goalType: 'fitness' };

/** Four weeks of 3 x 8 km in 35 min at 145 bpm before the plan (the owner), on the plan's days. */
function history(days, weeks) {
  const out = [];
  for (let w = weeks; w >= 1; w--) for (const d of days) out.push({ id: 'h' + w + '_' + d, source: 'manual', date: addDays('2026-11-30', -7 * (w - 1) + d), type: 'run', distance: 8, movingSeconds: 2100, averageHeartrate: 145, effort: 4, completion: 'full', note: '' });
  return out.filter(r => r.date < TODAY);
}
function setup(o) {
  const opt = Object.assign({ weeklyKm: 24, goal: G5, days: [1, 3, 5] }, o);
  const profile = Object.assign({ days: opt.days, birthYear: 1990 }, opt.goal);
  const intake = { level: 'runner', weeklyKm: opt.weeklyKm, weeklyKmAt: TODAY, longestKm: opt.longestKm || null, longestKmAt: TODAY, at: TODAY };
  const training = { intake, safety: { screening: { version: 1, at: TODAY, answers: CLEARED.slice(), cleared: true }, firstMarathonAdvice: null }, fitness: [], dismissed: [], overrides: [], history: [], predictions: [] };
  const runs = (opt.runs || []).slice();
  const assess = today => Fit.assess({ runs, profile, training, today });
  const g = P.generate({ profile, intake, safety: training.safety, runs, today: TODAY, training, assessment: assess(TODAY) });
  assert.equal(g.ok, true, JSON.stringify(g.errors));
  training.plan = g.plan;
  const mat = today => P.materialize({ plan: training.plan, assessment: assess(today), runs, training, profile, recoveryLogs: [], plannedWorkouts: [], today, locale: 'cs' });
  return { g, runs, profile, training, mat, assess };
}
/** Runs every session exactly as planned for `weeks` weeks (the 5 km test in 21:30, accepted), then materializes. */
function follow(s, weeks) {
  const start = s.training.plan.startDate;
  for (let d = start; d < addDays(start, 7 * weeks); d = addDays(d, 1)) {
    const m = s.mat(d);
    const x = m.today;
    if (x) {
      const T = P.SESSION_TYPES[x.type];
      if (x.type === 'timeTrial') s.runs.push({ id: 'r' + d, source: 'manual', date: d, type: 'test5k', distance: 5, movingSeconds: 1290, effort: 10, allOut: true, course: 'normal', planSessionId: x.id, completion: 'full', note: '' });
      else s.runs.push({ id: 'r' + d, source: 'manual', date: d, type: T.runType, distance: x.plannedKm, movingSeconds: Math.round(x.plannedMinutes * 60), effort: T.rpe, averageHeartrate: T.family === 'quality' ? undefined : 140, planSessionId: x.id, completion: 'full', feel: 'asPlanned', note: '' });
    }
    const props = P.proposals({ assessment: s.assess(d), training: s.training, runs: s.runs, plan: s.training.plan, today: d, materialized: m, recoveryLogs: [], profile: s.profile });
    for (const p of props) if (p.action.type === 'acceptFitness') s.training.fitness.push({ at: d, score: p.toScore, source: p.kind === 'initial' ? 'initial' : 'anchor', runIds: p.evidenceRunIds, fromScore: p.fromScore });
  }
  return s.mat(addDays(start, 7 * weeks));
}
const fastWork = w => w.days.filter(d => d.session && P.SESSION_TYPES[d.session.type].family === 'quality').reduce((a, d) => a + (d.session.work.I || 0) + (d.session.work.T || 0), 0);

for (const [label, goal] of [['5 km goal', G5], ['fitness', FIT]]) {
  for (const km of [20, 24, 30]) {
    test('owner case (' + label + ', 3 days, ' + km + ' km, 3 x 8 km logged): the VO2max / threshold work grows over the plan', () => {
      const s = setup({ goal, weeklyKm: km, runs: history([1, 3, 5], 4) });
      const m = follow(s, 10);
      const weeks = m.weeks.slice(0, 10);
      const build = weeks.filter(w => w.kind === 'build' && ['build', 'specific'].includes(w.phase) && fastWork(w) > 0);
      assert.ok(build.length >= 3, weeks.map(w => w.kind + '/' + w.phase).join(' '));
      const first = fastWork(build[0]), last = fastWork(build[build.length - 1]);
      assert.ok(last >= 1.3 * first - 1e-9, 'fast work ' + build.map(w => fastWork(w).toFixed(1)).join(' '));
      // the specific phase does not start the progression again, and the caps hold (validatePlan: qualityCap with the week's floor)
      for (const w of weeks) assert.ok(w.qualityFloorKm >= 30 && w.qualityFloorKm <= 40, String(w.qualityFloorKm));
      assert.deepEqual(P.validatePlan(m, { runs: s.runs }).violations.filter(v => v.code === 'qualityCap' || v.code === 'easyShare'), []);
      // the main set carries the growth: the last build week's main set is not the first one's padded with a longer warm-up
      const lastQ = build[build.length - 1].days.find(d => d.session && P.SESSION_TYPES[d.session.type].family === 'quality').session;
      const firstQ = build[0].days.find(d => d.session && P.SESSION_TYPES[d.session.type].family === 'quality').session;
      assert.notDeepEqual([lastQ.type, lastQ.params.reps, lastQ.params.m, lastQ.params.km], [firstQ.type, firstQ.params.reps, firstQ.params.m, firstQ.params.km]);
    });
  }
}

test('the quality floor grows only in build weeks of the build and specific phases, with paces', () => {
  assert.deepEqual(P.capsFor(20), P.capsFor(20, 30));
  assert.equal(P.capsFor(20).I, 2.4);
  assert.equal(P.capsFor(20, 40).I, 3.2);
  assert.equal(P.capsFor(20, 60).I, 3.2, 'never above qualityCap.progress.maxWeekKm');
  assert.equal(P.capsFor(50, 40).I, 4);
  // no paces (no score yet): the Daniels floor of 30 km stays
  const s = setup({ runs: history([1, 3, 5], 4) });
  const m = s.mat(TODAY);
  assert.ok(m.weeks.every(w => w.qualityFloorKm === 30), m.weeks.map(w => w.qualityFloorKm).join(' '));
});

test('3-day 5 km plan: VO2max and threshold work alternate, and an easy run has strides', () => {
  const s = setup({ runs: history([1, 3, 5], 4) });
  const m = follow(s, 10);
  const weeks = m.weeks.slice(0, 10);
  const types = weeks.filter(w => w.kind === 'build' && w.phase === 'build').map(w => w.days.filter(d => d.session && P.SESSION_TYPES[d.session.type].family === 'quality').map(d => d.session.type)).flat();
  assert.ok(types.includes('intervals') && (types.includes('cruise') || types.includes('tempo')), types.join(' '));
  const strides = weeks.flatMap(w => w.days).filter(d => d.session && d.session.type === 'easy' && d.session.params.strides);
  assert.ok(strides.length >= 4, 'easy runs with strides: ' + strides.length);
  // never on the day before the long run
  for (const w of weeks) {
    const long = w.days.find(d => d.session && P.SESSION_TYPES[d.session.type].family === 'long');
    if (long) assert.ok(!w.days.some(d => d.session && d.session.params.strides && addDays(d.date, 1) === long.date), w.start);
  }
});

test('a small week keeps the whole main set with the compact warm-up, and a cut main set gets no longer warm-up', () => {
  // Wed / Fri / Sun, 20 km: long runs of 8-8.5 km, so the full 3 x 800 m session (8.1 km) does not fit under them
  const s = setup({ weeklyKm: 20, days: [2, 4, 6] });
  const m = follow(s, 7);
  const q = m.weeks.slice(0, 7).filter(w => w.kind === 'build').flatMap(w => w.days).map(d => d.session).filter(x => x && x.type === 'intervals');
  assert.ok(q.length >= 2, 'interval sessions: ' + q.length);
  for (const x of q) assert.ok(x.params.reps >= 3, JSON.stringify(x.params));
  // (any session whose reps were cut below the sized ones has no extra warm-up)
  for (const w of m.weeks.slice(0, 7)) for (const d of w.days) {
    const x = d.session;
    if (x && x.type === 'intervals' && x.params.reps < 3) assert.ok(!(x.params.ext > 0), JSON.stringify(x.params));
  }
});

test('no logged run and no score: a 3-day plan from 30 km still grows (not capped at the 7:00 fallback pace)', () => {
  for (const km of [28, 30]) {
    const s = setup({ weeklyKm: km });
    const build = s.g.plan.weeks.filter(w => w.kind === 'build' && !w.tuneUp).map(w => w.plannedKm);
    assert.ok(build[build.length - 1] >= km + 4, km + ': ' + build.join(' '));
    assert.ok(Math.max(...s.g.plan.weeks.map(w => w.plannedLongKm || 0)) > 10, km + ': long ' + s.g.plan.weeks.map(w => w.plannedLongKm).join(' '));
  }
  // a run of today shows the pace too: the same plan as with that run logged the day before
  const own = date => ({ id: 'own', source: 'manual', date, type: 'run', distance: 8, movingSeconds: 2100, averageHeartrate: 145, effort: 4, completion: 'full', note: '' });
  const a = setup({ weeklyKm: 30, runs: [own(TODAY)] }).g.plan.weeks.map(w => w.plannedKm);
  const b = setup({ weeklyKm: 30, runs: [own(addDays(TODAY, -1))] }).g.plan.weeks.map(w => w.plannedKm);
  assert.deepEqual(a, b);
});

test('three running days: the long run does not take all the growth, the easy run keeps 30 minutes', () => {
  // 15 km declared, one 8 km run logged: a fitness plan on Tue / Thu / Sat (the easy run was a 3 km jog for 12 weeks)
  const s = setup({ weeklyKm: 15, goal: FIT, runs: [{ id: 'own', source: 'manual', date: addDays(TODAY, -1), type: 'run', distance: 8, movingSeconds: 2100, averageHeartrate: 145, effort: 4, completion: 'full', note: '' }] });
  const m = follow(s, 10);
  const weeks = m.weeks.slice(4, 10).filter(w => w.kind === 'build' && w.days.some(d => d.session && P.SESSION_TYPES[d.session.type].family === 'quality'));
  assert.ok(weeks.length >= 3);
  for (const w of weeks) {
    const easy = w.days.find(d => d.session && d.session.type === 'easy').session;
    assert.ok(easy.plannedMinutes >= 25, w.start + ' easy ' + easy.plannedKm + ' km / ' + easy.plannedMinutes + ' min');
  }
  assert.deepEqual(P.validatePlan(m, { runs: s.runs }).violations, []);
});

test('declared-only 3-day plans (no logged run): the 3-day long-run rule keeps the time trial, the fast sessions and a growing long run', () => {
  // review blocker: with only a declared (estimated) longest run the rule clipped the long run to it, the fast session no
  // longer fitted under it and became an easy run every week, so the plan never had its time trial (and zones)
  for (const goal of [G5, FIT]) {
    for (const [km, longestKm] of [[12, null], [15, null], [20, null], [20, 6]]) {
      const s = setup({ goal, weeklyKm: km, days: [0, 2, 4], longestKm });
      const start = s.training.plan.startDate;
      const weeks = [];          // each week as it stood on its days: { kind, target, long, sessions }
      // follow the plan, a chosen retest included (scheduleTest proposals applied)
      for (let d = start; d < addDays(start, 63); d = addDays(d, 1)) {
        const m0 = s.mat(d);
        const props = P.proposals({ assessment: s.assess(d), training: s.training, runs: s.runs, plan: s.training.plan, today: d, materialized: m0, recoveryLogs: [], profile: s.profile });
        for (const p of props) {
          if (p.action.type === 'acceptFitness') s.training.fitness.push({ at: d, score: p.toScore, source: p.kind === 'initial' ? 'initial' : 'anchor', runIds: p.evidenceRunIds, fromScore: p.fromScore });
          else if (p.action.type === 'scheduleTest') { const r = P.applyProposal({ plan: s.training.plan, proposal: p, today: d }); if (r.ok) s.training.plan = r.plan; }
        }
        const m = s.mat(d), w = m.weeks[m.currentWeek];
        if (!weeks[m.currentWeek]) weeks[m.currentWeek] = { kind: w.kind, target: w.targetKm, long: w.longKm, sessions: [] };
        const x = m.today;
        if (!x) continue;
        weeks[m.currentWeek].sessions.push(x);
        const T = P.SESSION_TYPES[x.type];
        if (x.type === 'timeTrial') s.runs.push({ id: 'r' + d, source: 'manual', date: d, type: 'test5k', distance: 5, movingSeconds: 1500, effort: 10, allOut: true, course: 'normal', planSessionId: x.id, completion: 'full', note: '' });
        else s.runs.push({ id: 'r' + d, source: 'manual', date: d, type: T.runType, distance: x.plannedKm, movingSeconds: Math.round(x.plannedMinutes * 60), effort: T.rpe, averageHeartrate: T.family === 'quality' ? undefined : 140, planSessionId: x.id, completion: 'full', feel: 'asPlanned', note: '' });
      }
      const label = (goal === G5 ? '5k' : 'fitness') + ' ' + km + (longestKm ? ' (longest ' + longestKm + ')' : '');
      const show = weeks.map(w => w.kind[0] + ' ' + w.target + ': ' + w.sessions.map(x => x.type + ' ' + x.plannedKm).join(', ')).join(' | ');
      const build = weeks.filter(w => w.kind === 'build');
      const fast = build.filter(w => w.sessions.some(x => P.SESSION_TYPES[x.type].family === 'quality' && x.type !== 'timeTrial'));
      assert.ok(fast.length >= (km >= 15 ? 3 : 1), label + ' fast weeks ' + fast.length + ': ' + show);
      if (km >= 15) assert.ok(s.runs.some(r => r.type === 'test5k'), label + ' no time trial: ' + show);
      for (const w of build) {
        const long = w.sessions.find(x => P.SESSION_TYPES[x.type].family === 'long');
        if (!long) continue;
        // the long run is never held below the easy run
        for (const x of w.sessions) if (x.type === 'easy') assert.ok(long.plannedKm >= x.plannedKm - 0.5, label + ' long below easy: ' + show);
      }
      const longs = build.map(w => w.long).filter(x => typeof x === 'number');
      assert.ok(longs[longs.length - 1] >= longs[0] + 1, label + ' long ' + longs.join(' '));
    }
  }
});

test('race-pace work (half / marathon pace) ramps up again over the specific phase: the plan-wide index sizes only I / T work', () => {
  // review: sized with the plan-wide index, the specific phase started at the top of the race-pace ladders (5 km
  // continuous at half-marathon pace from its first week to its last, marathon pace at 2 x 4 km)
  const fit = [{ at: TODAY, score: 45, source: 'initial', runIds: [] }];
  for (const [goalKey, dist, raceDate, cls, type] of [['half', 21.1, '2027-04-25', 'HM', 'halfPace'], ['marathon', 42.2, '2027-05-30', 'MP', 'marathonPace']]) {
    for (const km of [40, 50]) for (const days of [[1, 3, 5, 6], [0, 1, 3, 5]]) {
      const goal = { goalType: 'race', goalDistanceKm: dist, targetSeconds: null, raceDate };
      const runs = [];
      for (let w = 6; w >= 1; w--) days.forEach((d, i) => {
        const date = addDays('2026-11-30', -7 * (w - 1) + d);
        if (date < TODAY) runs.push({ id: 'h' + w + d, source: 'manual', date, type: 'run', distance: Math.round(km / days.length * (i === days.length - 1 ? 1.4 : 0.87) * 10) / 10, movingSeconds: Math.round(km / days.length * 330), averageHeartrate: 145, effort: 4, completion: 'full', note: '' });
      });
      const profile = Object.assign({ days, birthYear: 1990 }, goal);
      const intake = { level: 'runner', weeklyKm: km, weeklyKmAt: TODAY, longestKm: null, longestKmAt: TODAY, at: TODAY };
      const training = { intake, safety: { screening: { version: 1, at: TODAY, answers: CLEARED.slice(), cleared: true }, firstMarathonAdvice: null }, fitness: fit.slice(), dismissed: [], overrides: [], history: [], predictions: [] };
      const assessment = Fit.assess({ runs, profile, training, today: TODAY });
      const g = P.generate({ profile, intake, safety: training.safety, runs, today: TODAY, training, assessment });
      assert.equal(g.ok, true, JSON.stringify(g.errors));
      training.plan = g.plan;
      const m = P.materialize({ plan: g.plan, assessment, runs, training, profile, recoveryLogs: [], plannedWorkouts: [], today: TODAY, locale: 'en' });
      const sets = m.weeks.filter(w => w.phase === 'specific' && w.kind === 'build').map(w => Math.max(0, ...w.days.filter(d => d.session && d.session.type === type).map(d => d.session.work[cls] || 0))).filter(x => x > 0);
      const label = goalKey + ' ' + km + ' ' + days.join('') + ': ' + sets.join(' ');
      assert.ok(sets.length >= 2, label);
      assert.ok(sets[0] <= (cls === 'HM' ? 4 : 6) + 1e-9, label);
      assert.ok(Math.max(...sets) > sets[0] + 1e-9, label);
    }
  }
});

/**
 * The review's runner: six weeks of 8 km on every running day before the plan, then every session run as planned (a time
 * trial 10 s faster each time, chosen retests applied, the plan lifted by rebaseFromRuns when it follows). Returns each
 * week as it stood on its first day: { kind, target, reasons }.
 */
function simWeeks(goal, days, weeks) {
  const profile = Object.assign({ days, birthYear: 1990 }, goal);
  const intake = { level: 'runner', weeklyKm: 25, weeklyKmAt: TODAY, longestKm: null, longestKmAt: TODAY, at: TODAY };
  const training = { intake, safety: { screening: { version: 1, at: TODAY, answers: CLEARED.slice(), cleared: true }, firstMarathonAdvice: null }, plan: null, history: [], fitness: [], dismissed: [], overrides: [], predictions: [] };
  const runs = [];
  for (let w = 6; w >= 1; w--) for (const d of days) runs.push({ id: 'h' + w + '_' + d, source: 'manual', date: addDays('2026-11-30', -7 * (w - 1) + d), type: 'run', distance: 8, movingSeconds: 2100, averageHeartrate: 145, effort: 4, completion: 'full', note: '' });
  const input = today => ({ profile, intake, safety: training.safety, runs, today, training, assessment: Fit.assess({ runs, profile, training, today }) });
  const g = P.generate(input(TODAY));
  assert.equal(g.ok, true, JSON.stringify(g.errors));
  training.plan = g.plan;
  const rows = [];
  let tests = 0;
  for (let today = addDays(TODAY, 1); today <= addDays(TODAY, 7 * weeks + 1); today = addDays(today, 1)) {
    const a = Fit.assess({ runs, profile, training, today });
    const mat = () => P.materialize({ plan: training.plan, assessment: Fit.assess({ runs, profile, training, today }), runs, training, profile, recoveryLogs: [], plannedWorkouts: [], today, locale: 'en' });
    const m = mat();
    if (m.status === 'finished') break;
    for (const p of P.proposals({ assessment: a, training, runs, plan: training.plan, today, materialized: m, recoveryLogs: [], profile })) {
      if (p.action.type === 'acceptFitness') training.fitness.push({ at: today, score: p.toScore, source: p.kind === 'initial' ? 'initial' : 'anchor', runIds: p.evidenceRunIds, fromScore: p.fromScore });
      else if (p.action.type === 'scheduleTest') { const r = P.applyProposal({ plan: training.plan, proposal: p, today }); if (r.ok) training.plan = r.plan; }
    }
    const m2 = mat(), w = m2.weeks[m2.currentWeek], s = m2.today;
    if (w && !rows[m2.currentWeek]) rows[m2.currentWeek] = { kind: w.kind, phase: w.phase, target: w.targetKm, reasons: w.reasons.map(r => r.code) };
    if (!s || !w) continue;
    const base = { id: 's' + today, source: 'manual', date: today, effort: P.SESSION_TYPES[s.type].rpe, note: '', planSessionId: s.id, feel: 'asPlanned', completion: 'full' };
    if (s.type === 'timeTrial') {
      tests += 1;
      runs.push(Object.assign({}, base, { type: 'test5k', distance: 5, movingSeconds: 1290 - 10 * tests, effort: 10, allOut: true, course: 'normal' }));
      runs.push({ id: 's' + today + 'wu', source: 'manual', date: today, type: 'easy', distance: Math.max(0.1, Math.round((s.plannedKm - 5) * 10) / 10), movingSeconds: 1400, effort: 2, note: '' });
    } else if (s.raceKm) runs.push(Object.assign({}, base, { type: 'race', distance: s.raceKm, movingSeconds: Math.round(s.raceKm * 1290 / 5 * 0.98), effort: 10, allOut: true }));
    else runs.push(Object.assign({}, base, { type: s.runType, distance: s.plannedKm, movingSeconds: Math.round(s.plannedMinutes * 60), averageHeartrate: s.runType === 'easy' || s.runType === 'long' ? 140 : undefined }));
    const rb = P.rebaseFromRuns(training.plan, input(today));
    if (rb) training.plan = rb.plan;
  }
  return rows.filter(Boolean);
}

test('4-5 running days: no build week falls more than 10 % below the build week before it only because of fitsDays', () => {
  // review: the tempo in whole minutes (a longer tempo, so a later sub-threshold session was cut back to sit next to the long
  // run) and the cut session without the longer jog set off the fitsDays spiral: marathon Mon / Tue / Thu / Sat week 11
  // 43 -> 31.5 km, 5-day fitness week 1 40 -> 37 km and week 7 50 -> 44 km
  const cases = [
    ['marathon', { goalType: 'race', goalDistanceKm: 42.195, targetSeconds: null, raceDate: '2027-05-02' }, [1, 2, 4, 6], 21],
    ['fitness', FIT, [1, 2, 4, 5, 6], 12]
  ];
  for (const [label, goal, days, weeks] of cases) {
    const rows = simWeeks(goal, days, weeks);
    const show = rows.map(w => w.target + (w.reasons.includes('fitsDays') ? 'f' : '') + (w.kind === 'build' ? '' : '/' + w.kind[0])).join(' ');
    let prev = null;
    for (const w of rows) {
      if (w.kind !== 'build' || !(typeof w.target === 'number')) continue;
      const onlyFits = w.reasons.length > 0 && w.reasons.every(c => c === 'fitsDays');
      if (prev !== null && onlyFits) assert.ok(w.target >= 0.9 * prev - 1e-9, label + ' ' + days.join('') + ': ' + show);
      if (prev === null && label === 'fitness') assert.ok(!onlyFits, label + ' week 1: ' + show);
      prev = w.target;
    }
  }
});

test('no score: a fast run of the setup day does not size the plan, and a hard run is no easy pace', () => {
  // review nit: counting a run of today, a fast 8 km logged as a "run" (4:23 /km) lifted a declared 55 km 5 km plan's
  // weeks far over the same plan with that run at 6:00 /km; capacity counts no faster than effortPace.capacity
  const run = (id, date, km, sec, effort, type) => ({ id, source: 'manual', date, type: type || 'run', distance: km, movingSeconds: sec, averageHeartrate: 150, effort, completion: 'full', note: '' });
  const plan = runs => setup({ weeklyKm: 55, days: [1, 3, 5, 6], runs }).g.plan.weeks.map(w => w.plannedKm);
  const fast = plan([run('own', TODAY, 8, 2100, 4)]);
  const steady = plan([run('own', TODAY, 8, 2880, 4)]);
  assert.deepEqual(fast, steady, 'fast ' + fast.join(' ') + ' | 6:00 ' + steady.join(' '));
  // two hard 5 km runs (effort 9) beside an easy 8 km at 7:00: the easy pace is the easy run's, as if they were tempo runs
  const easy = run('e', addDays(TODAY, -1), 8, 3360, 3, 'easy');
  const hard = type => [easy, run('h1', addDays(TODAY, -3), 5, 1200, 9, type), run('h2', addDays(TODAY, -5), 5, 1200, 9, type)];
  const firstWeek = type => { const s = setup({ weeklyKm: 25, days: [1, 3, 5, 6], runs: hard(type) }); return s.mat(TODAY).weeks[0].days.filter(d => d.session).map(d => d.session.type + ' ' + d.session.plannedKm); };
  assert.deepEqual(plan(hard('run')), plan(hard('tempo')));
  assert.deepEqual(firstWeek('run'), firstWeek('tempo'));
});

test('no score but weeks of logged easy runs: the plan is sized at their pace, as before (the 6:00 clamp is only for one or two runs)', () => {
  // re-review blocker: clamping every no-score runner to 6:00 froze a 10 km plan from 6 weeks at 4:50 /km at 52.5 km
  const days = [0, 1, 3, 5];
  const runs = [];
  for (let w = 6; w >= 1; w--) days.forEach((d, i) => {
    const date = addDays('2026-11-30', -7 * w + d);
    const long = i === days.length - 1, km = long ? 17.5 : 10.8;
    runs.push({ id: 'e' + w + '_' + d, source: 'manual', date, type: long ? 'long' : 'easy', distance: km, movingSeconds: Math.round(km * 290), effort: 3, completion: 'full', note: '' });
  });
  const s = setup({ weeklyKm: 50, days, runs, goal: { goalType: 'race', goalDistanceKm: 10, targetSeconds: null, raceDate: '2027-03-21' } });
  assert.equal(s.assess(TODAY).zones, null, 'no score');
  const peak = Math.max(...s.training.plan.weeks.map(w => w.plannedKm));
  assert.ok(peak >= 60, 'peak ' + peak + ' (52.5 when the 6:00 clamp applied to these runs)');
});
