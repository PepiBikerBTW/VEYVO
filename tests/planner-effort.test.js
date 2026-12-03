// VEYVO 0.9 (owner): the plan starts from what the last runs show and follows how hard the runs really were
// (effort 1-10, heart rate, feel). docs/plan-engine.md §5.2 `strain`, `fromRuns`.
const test = require('node:test');
const assert = require('node:assert/strict');

const P = require('../src/core/planner.js');
const Fit = require('../src/core/fitness.js');

const TODAY = '2026-12-03';                     // a Thursday: the plan starts on Monday 2026-12-07
const addDays = (d, n) => { const t = new Date(d + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };

function setup(o) {
  const opt = Object.assign({ weeklyKm: 10, longestKm: null, runs: [], birthYear: 1995, goal: { type: 'race', meters: 10000, raceDate: '2027-03-14' } }, o);
  const profile = { days: [1, 3, 5], goal: opt.goal, birthYear: opt.birthYear };
  const intake = { level: 'runner', weeklyKm: opt.weeklyKm, weeklyKmAt: TODAY, longestKm: opt.longestKm, longestKmAt: TODAY, at: TODAY };
  const training = { intake, safety: { screening: null }, fitness: [] };
  const runs = opt.runs.slice();
  const g = P.generate({ profile, intake, safety: training.safety, runs, today: TODAY, assessment: Fit.assess({ runs, profile, training, today: TODAY }) });
  assert.equal(g.ok, true, JSON.stringify(g.errors));
  training.plan = g.plan;
  const mat = today => P.materialize({ plan: training.plan, assessment: Fit.assess({ runs, profile, training, today }), runs, training, profile, recoveryLogs: [], plannedWorkouts: [], today, locale: 'cs' });
  return { g, runs, profile, training, mat };
}
const ownerRun = effort => ({ id: 'r1', source: 'manual', date: '2026-12-02', type: 'run', distance: 8, movingSeconds: 35 * 60, averageHeartrate: 145, effort, completion: 'full', note: '' });

/** Runs every planned session of `weeks` weeks from the plan start: km(session) and effort(session). */
function live(s, weeks, km, effort, extra) {
  const start = s.g.plan.startDate;
  for (let d = start; d < addDays(start, 7 * weeks); d = addDays(d, 1)) {
    const m = s.mat(d);
    if (!m.today) continue;
    const dist = km(m.today);
    s.runs.push(Object.assign({ id: 'r' + d, source: 'manual', date: d, type: 'easy', distance: dist, movingSeconds: Math.round(dist * 330), effort: effort(m.today), completion: 'full', planSessionId: m.today.id, note: '' }, extra));
  }
  return s.mat(addDays(start, 7 * weeks));
}

test('owner case: one easy 8 km run (35 min, 145 bpm) lifts a declared 10 km a week', () => {
  for (const effort of [2, 4, 6]) {
    const s = setup({ runs: [ownerRun(effort)] });
    assert.ok(s.g.warnings.some(w => w.code === 'fromRuns'), 'effort ' + effort + ' is said');
    assert.equal(s.g.plan.inputs.weeklySource, 'runs');
    assert.ok(s.g.plan.inputs.weeklyKm >= 17, 'effort ' + effort + ': ' + s.g.plan.inputs.weeklyKm);
    const m = s.mat(TODAY);
    assert.ok(m.weeks[0].targetKm >= 15, 'first week ' + m.weeks[0].targetKm);
    assert.deepEqual(P.validatePlan(m, { runs: s.runs }).violations, []);
  }
});

test('the same run at effort 8-10 is no proof of an easy week: the declared volume stays, the next days are lighter', () => {
  for (const effort of [8, 10]) {
    const s = setup({ runs: [ownerRun(effort)] });
    assert.ok(!s.g.warnings.some(w => w.code === 'fromRuns'));
    assert.equal(s.g.plan.inputs.weeklyKm, 10);
    const r = P.readiness({ recoveryLogs: [], runs: s.runs, today: TODAY, assessment: Fit.assess({ runs: s.runs, profile: s.profile, training: s.training, today: TODAY }) });
    assert.equal(r.level, 'yellow');
    assert.ok(r.reasons.includes('hardRun'));
    // two days later the body is back
    assert.equal(P.readiness({ recoveryLogs: [], runs: s.runs, today: addDays('2026-12-02', 3) }).level, 'green');
  }
});

test('heart rate far over the easy cap makes an easy-feeling run hard', () => {
  const run = Object.assign(ownerRun(4), { averageHeartrate: 170 });     // easy cap at 31 years: 149 bpm
  const s = setup({ runs: [run] });
  assert.ok(!s.g.warnings.some(w => w.code === 'fromRuns'));
  assert.ok(P.readiness({ recoveryLogs: [], runs: s.runs, today: TODAY, assessment: Fit.assess({ runs: s.runs, profile: s.profile, training: s.training, today: TODAY }) }).reasons.includes('hardRun'));
});

test('km a week without a longest run: the long run of such a week, not an empty history', () => {
  const s = setup({ weeklyKm: 25, goal: { type: 'fitness' } });
  assert.equal(s.g.plan.inputs.longestSource, 'estimate');
  const m = s.mat(TODAY);
  assert.ok(m.weeks[0].targetKm >= 20, 'first week ' + m.weeks[0].targetKm);
  assert.ok(m.weeks[0].longKm >= 7, 'long run ' + m.weeks[0].longKm);
  assert.deepEqual(P.validatePlan(m, { runs: s.runs }).violations, []);
});

test('easy runs longer than asked lift the next week (never over 1.10 x what was run)', () => {
  const s = setup({ longestKm: 4 });
  const m = live(s, 2, () => 8, () => 3);
  const [w0, w1, w2] = m.weeks;
  assert.ok(w1.targetKm > w1.plannedKm + 1, 'lifted: ' + w1.targetKm + ' vs stored ' + w1.plannedKm);
  assert.equal(w1.reasons[0].code, 'effortLift');
  assert.ok(w1.targetKm <= 1.1 * 24 + 0.05);
  assert.ok(w2.targetKm >= w1.targetKm, 'the lift carries on');
  assert.ok(w0.targetKm <= 10.5);
  assert.deepEqual(P.validatePlan(m, { runs: s.runs }).violations, []);
});

test('running the plan as asked at the expected effort grows it as planned; light runs grow it a little more', () => {
  // (the week's sessions add up to a little under its target: the 1.10 cap of what was run holds the light week too)
  const plain = live(setup({ longestKm: 4 }), 3, x => x.plannedKm, () => 3);
  const light = live(setup({ longestKm: 4 }), 3, x => x.plannedKm, () => 1);
  for (const k of [1, 2, 3]) {
    assert.ok(plain.weeks[k].targetKm <= plain.weeks[k].plannedKm + 0.05, k + ': ' + plain.weeks[k].targetKm + ' vs ' + plain.weeks[k].plannedKm);
    assert.ok(!plain.weeks[k].reasons.some(r => /^effort/.test(r.code)));
    assert.ok(light.weeks[k].targetKm >= plain.weeks[k].targetKm, k + ': light ' + light.weeks[k].targetKm + ' vs ' + plain.weeks[k].targetKm);
    assert.ok(!light.weeks[k].reasons.some(r => r.code === 'effortHold' || r.code === 'effortEase'));
  }
  // light runs a little over what was asked: the next week grows past the stored volume
  const more = live(setup({ longestKm: 4 }), 1, x => x.plannedKm * 1.1, () => 1);
  assert.equal(more.weeks[1].reasons[0].code, 'effortLift');
  assert.ok(more.weeks[1].targetKm > more.weeks[1].plannedKm, more.weeks[1].targetKm + ' vs ' + more.weeks[1].plannedKm);
});

test('hard runs hold the volume, very hard ones take it down', () => {
  const ref = live(setup({ longestKm: 4 }), 1, x => x.plannedKm, () => 3);
  const hard = live(setup({ longestKm: 4 }), 1, x => x.plannedKm, x => Math.min(10, P.SESSION_TYPES[x.type].rpe + 3));
  const veryHard = live(setup({ longestKm: 4 }), 1, x => x.plannedKm, () => 9);
  const w0 = ref.weeks[0].targetKm;
  assert.ok(!ref.weeks[1].reasons.some(r => /^effort/.test(r.code)));
  assert.equal(hard.weeks[1].reasons[0].code, 'effortHold');
  assert.ok(hard.weeks[1].targetKm <= w0 + 0.05, hard.weeks[1].targetKm + ' vs ' + w0);
  assert.equal(veryHard.weeks[1].reasons[0].code, 'effortEase');
  assert.ok(veryHard.weeks[1].targetKm <= 0.9 * w0 + 0.05, veryHard.weeks[1].targetKm + ' vs ' + w0);
  for (const m of [hard, veryHard]) assert.deepEqual(P.validatePlan(m, { runs: [] }).violations, []);
});

test('the week texts exist in both languages', () => {
  for (const code of ['effortLift', 'effortHold', 'effortEase']) {
    for (const locale of ['cs', 'en']) assert.ok(P.MESSAGES[locale].reason[code], locale + ' ' + code);
  }
});
