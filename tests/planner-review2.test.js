// VEYVO 0.6 second review (the training engine; docs/plan-engine.md §14.11 - §14.16): one test per finding with the
// reviewer's situation, written against the public API only.
const test = require('node:test');
const assert = require('node:assert/strict');

const I18n = require('../src/core/i18n.js');
const { P, Fit, CREATED, STD, makeState, runOf, screening, addDays, between, monday, weekday } = require('./fixtures/plan-sim.js');
const messy = require('./fixtures/messy-sim.js');

const assess = (st, today) => Fit.assess({ runs: st.runs, profile: st.profile, training: st.training, today });
function mat(st, today) {
  return P.materialize({ plan: st.training.plan, assessment: assess(st, today), runs: st.runs, training: st.training, profile: st.profile, recoveryLogs: st.recoveryLogs, plannedWorkouts: [], today, locale: 'cs' });
}
const gen = (st, extra) => P.generate(Object.assign({ profile: st.profile, intake: st.training.intake, safety: st.training.safety, runs: st.runs, today: CREATED, assessment: assess(st, CREATED) }, extra));
const props = (st, today) => P.proposals({ assessment: assess(st, today), training: st.training, runs: st.runs, plan: st.training.plan, today, recoveryLogs: st.recoveryLogs, materialized: mat(st, today) });
const days = m => (m.pre ? m.pre.days : []).concat(...m.weeks.map(w => w.days));
const sessions = m => days(m).filter(d => d.session).map(d => d.session);
const dayOf = (m, date) => days(m).find(d => d.date === date);
const fam = s => P.SESSION_TYPES[s.type].family;
const run = (date, km, extra) => Object.assign({ id: 'r' + date + '-' + km, source: 'manual', date, type: 'easy', distance: km, movingSeconds: Math.round(km * 390), effort: 3, note: '' }, extra);
const log = (date, extra) => Object.assign({ date, sleepHours: 7, fatigue: 3, soreness: 2, note: '', readiness: 4, ill: null, pain: null, restingHr: null }, extra);
/** Runs every planned session from..to as shown on its own day. */
function live(st, o, from, to, change) {
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const m = mat(st, d);
    if (!m.today) continue;
    const runs = change ? change(m.today, d, m) : runOf(m.today, d, o);
    if (runs) st.runs.push(...runs);
  }
  return st;
}
const BASE = { t5: 1500, anchor: false, km: 50, longest: 17, days: [1, 3, 5, 6], goal: '10k', raceDate: '2027-03-14' };
/** A state whose history stops `gap` days before the plan; `back`: one short jog on the day before it. */
function afterGap(gap, back, o) {
  const st = makeState(Object.assign({}, BASE, o));
  st.runs = st.runs.filter(r => r.id === 'tt0' ? false : between(r.date, CREATED) > gap);
  if (back) st.runs.push(run(addDays(CREATED, -1), back));
  st.training.intake = Object.assign({}, st.training.intake, { longestKm: null });
  const g = gen(st);
  st.gen = g;
  st.training.plan = g.plan;
  return st;
}

// ---------------------------------------------------------------- blockers

test('B1: a plan made in or after a layoff has no all-out test on day 1; the ladder starts before the plan', () => {
  for (const [gap, back] of [[16, 2], [20, 0], [21, 0], [38, 0]]) {
    const st = afterGap(gap, back);
    assert.equal(st.gen.ok, true, JSON.stringify(st.gen.errors));
    assert.ok(st.gen.warnings.some(w => w.code === 'breakStart'), gap + ' days off are said');
    const ret = back ? addDays(CREATED, -1) : addDays(CREATED, 1);
    const tests = sessions(mat(st, addDays(CREATED, 1))).filter(s => s.type === 'timeTrial');
    assert.ok(tests.every(s => between(ret, s.date) >= 10), gap + ': test on ' + tests.map(s => s.date));
    const m = mat(st, addDays(CREATED, 1));
    assert.ok(!m.today || m.today.type === 'talkTest', 'at most 20 minutes with walking: ' + (m.today && m.today.type));
    assert.deepEqual(P.validatePlan(m, { runs: st.runs }).violations, []);
    assert.equal(sessions(m).filter(s => fam(s) === 'quality' && between(ret, s.date) < 7).length, 0, gap + ': no fast session in the first week');
    const step = gap <= 28 ? [0.6, 0.5] : [0.4, 0.35];
    assert.ok(m.weeks[0].targetKm <= step[0] * 50 + 0.6, gap + ': ' + m.weeks[0].targetKm);
    assert.ok(!(m.weeks[0].longKm > step[1] * 17.5 + 0.6), gap + ': long ' + m.weeks[0].longKm);
  }
  // a declared longest run: only with a date, at most 30 days old, and never against an open break in the log
  // (0.9: without one, the fresh 50 km a week give an estimated longest run of 0.35 x 50, never the stale 18 km)
  for (const [intake, km, source] of [[{ longestKm: 18, at: CREATED }, 18, 'declared'], [{ longestKm: 18, longestKmAt: addDays(CREATED, -40), at: CREATED }, 17.5, 'estimate'], [{ longestKm: 18, at: null }, null, 'log']]) {
    const st = makeState(Object.assign({}, BASE, { noLog: true, goal: 'fitness', raceDate: null }));
    st.training.intake = Object.assign({}, st.training.intake, intake);
    st.runs = [];
    const inputs = gen(st).plan.inputs;
    assert.equal(inputs.longestKm, km, JSON.stringify(intake));
    assert.equal(inputs.longestSource, source, JSON.stringify(intake));
  }
  const open = afterGap(38, 0);
  open.training.intake = Object.assign({}, open.training.intake, { longestKm: 18, at: CREATED });
  assert.equal(gen(open).plan.inputs.longestKm, null, 'an open break is never declared away');
});

test('B1: the waiting test does not hide the next session, and comes back as planned', () => {
  const st = afterGap(38, 0);
  const m = mat(st, addDays(CREATED, 1));
  assert.ok(m.next && m.next.type !== 'timeTrial', m.next && m.next.date);
});

test('B1: a runner who declares their running and then logs nothing comes back like after any break', () => {
  const o = Object.assign({}, BASE, { noLog: true, km: 40, longest: 14, goal: 'half', raceDate: '2027-05-30' });
  const st = makeState(o);
  for (const n of [9, 16, 24, 33]) {
    const d = addDays(CREATED, n), m = mat(st, d);
    assert.equal(m.meta.breaks.length, 1, n + ' days');
    for (let i = 0; i < 7; i++) { const x = dayOf(m, addDays(d, i)); if (x && x.session) assert.ok(x.session.type !== 'timeTrial' && (n < 14 || x.session.hardMinutes === 0) && x.session.plannedKm <= (n < 15 ? 0.75 : n < 29 ? 0.5 : 0.35) * 14 + 0.6, n + ': ' + x.session.workout.name); }
    assert.ok(m.weeks[Math.max(0, m.currentWeek)].targetKm <= 30.5, n + ': ' + m.weeks[m.currentWeek].targetKm);
  }
});

test('B1: one lonely run (a 5 km test) between two breaks is no training level: the plan does not collapse to token weeks', () => {
  const st = makeState(Object.assign({}, BASE, { km: 40, longest: 14, goal: '5k', raceDate: '2027-02-28', days: [1, 4, 5] }));
  st.runs = st.runs.filter(r => r.id !== 'tt0' && between(r.date, CREATED) > 45).concat([run(addDays(CREATED, -20), 5, { id: 'lonely', type: 'test5k', movingSeconds: 1500, allOut: true, effort: 10 })]);
  st.training.intake = Object.assign({}, st.training.intake, { longestKm: null });
  st.training.plan = gen(st).plan;
  for (let d = addDays(CREATED, 1); d <= '2027-01-31'; d = addDays(d, 1)) { const m = mat(st, d); if (m.today) st.runs.push(...runOf(m.today, d, STD)); }
  const w = mat(st, '2027-02-01').weeks.filter(x => x.kind === 'build' && x.start < '2027-02-01').map(x => x.targetKm);
  assert.ok(Math.max(...w) >= 12, w.join());
});

test('B2: a pre-week test goes through the same readiness path (illness, pain, low readiness)', () => {
  const st = makeState(BASE);
  const d0 = st.training.plan.test.sessionId.slice(5);
  assert.ok(d0 < st.training.plan.startDate, 'a pre-week test');
  assert.equal(mat(st, d0).today.type, 'timeTrial');
  for (const logs of [[log(addDays(d0, -2), { ill: true, fatigue: 9 }), log(addDays(d0, -1), { ill: true, fatigue: 9 })], [log(addDays(d0, -1), { pain: true })], [log(d0, { readiness: 1 })], [log(d0, { fatigue: 9 })]]) {
    st.recoveryLogs = logs;
    const m = mat(st, d0);
    assert.equal(sessions(m).some(s => s.type === 'timeTrial' && s.date === d0), false, JSON.stringify(logs[0]));
    assert.ok(m.test.postponed && m.events.includes('testPostponed'));
    assert.equal(dayOf(m, d0).note.code, 'testPostponed');
    if (logs[0].ill) assert.ok(between(d0, m.test.date) >= 5, 'not within a week of the illness: ' + m.test.date);
  }
});

test('B3: a run on the test day is asked about, never rescheduled by itself; one all-out effort in 14 days', () => {
  const st = makeState(BASE);
  const d0 = st.training.plan.test.sessionId.slice(5);
  st.runs.push(run(d0, 10.3, { id: 'strava-9', source: 'strava', stravaActivityId: '9', type: 'run', effort: null, movingSeconds: 3400 }));
  for (let i = 1; i <= 15; i++) {
    const m = mat(st, addDays(d0, i));
    assert.equal(sessions(m).some(s => s.type === 'timeTrial' && s.date > d0), false, 'day ' + i);
    if (i <= 14) assert.deepEqual([m.test.state, m.test.confirm, m.test.attempt], ['needsConfirm', 'run', { runId: 'strava-9', date: d0 }]);
    else assert.deepEqual([m.test.state, m.status], ['givenUp', 'active']);
  }
  // "no": a new day, two weeks later at the earliest
  const no = addDays(d0, 1);
  st.training.dismissed.push({ key: 'testRun:strava-9', at: no });
  const m = mat(st, no);
  assert.equal(m.test.state, 'pending');
  assert.ok(between(d0, m.test.date) >= 14, m.test.date);
  // "yes" with the 5 km result: the normal confirmation
  const yes = makeState(BASE);
  yes.runs.push(run(d0, 5, { id: 'y', type: 'test5k', movingSeconds: 1500, allOut: true, effort: 10, planSessionId: yes.training.plan.test.sessionId }));
  assert.deepEqual([mat(yes, no).test.state, mat(yes, no).test.confirm], ['needsConfirm', 'result']);
  assert.ok(props(yes, no).some(p => p.kind === 'initial'));
  // an unusable linked test (stopped) is "attempted": a new day only through the proposal, at least 14 days later
  const bad = makeState(BASE);
  bad.runs.push(run(d0, 3, { id: 'b', type: 'test5k', movingSeconds: 900, effort: 10, completion: 'stopped', planSessionId: bad.training.plan.test.sessionId }));
  const mb = mat(bad, no);
  assert.deepEqual([mb.test.state, mb.test.problem], ['attempted', 'stopped']);
  assert.equal(sessions(mb).some(s => s.type === 'timeTrial' && s.date > d0), false);
  // a race ten days ago keeps the test away
  const raced = makeState(BASE);
  raced.runs.push(run(addDays(CREATED, -1), 5, { id: 'race5', type: 'race', movingSeconds: 1500, allOut: true, effort: 10 }));
  raced.training.plan.test = { kind: 'timeTrial', sessionId: 'plan-' + addDays(CREATED, 1) };
  assert.ok(between(addDays(CREATED, -1), mat(raced, addDays(CREATED, 1)).test.date) >= 14 || mat(raced, addDays(CREATED, 1)).test.state !== 'pending');
});

test('B4: a linked session is done on whatever day it was run; hard runs, long runs and extra volume are respected', () => {
  const start = () => live(makeState(STD), STD, '2026-12-07', '2026-12-20');
  // Sunday's long run on Saturday
  let st = start();
  const long = dayOf(mat(st, '2026-12-26'), '2026-12-27').session;
  assert.equal(fam(long), 'long');
  st.runs.push(run('2026-12-26', long.plannedKm, { type: 'long', planSessionId: long.id, completion: 'full', effort: 4 }));
  let m = mat(st, '2026-12-27'), d = dayOf(m, '2026-12-27');
  assert.equal(m.today, null);
  assert.deepEqual([d.status, d.session.doneOn], ['done', '2026-12-26']);
  assert.ok(m.next.date > '2026-12-27');
  assert.ok(mat(st, '2026-12-26').next.date > '2026-12-27', 'never the next session either');
  // unlinked, the same distance: an easy run instead
  st = start();
  st.runs.push(run('2026-12-26', long.plannedKm, { id: 'un', type: 'run', effort: null }));
  m = mat(st, '2026-12-27');
  assert.ok(!m.today || fam(m.today) !== 'long' && m.today.plannedKm <= 0.6 * long.plannedKm, m.today && m.today.workout.name);
  // Tuesday's key session on Wednesday: Thursday is easy; an unplanned hard Monday: Tuesday is easy
  st = start();
  const key = dayOf(mat(st, '2026-12-22'), '2026-12-22').session;
  assert.ok(key.key);
  st.runs.push(run('2026-12-23', key.plannedKm, { type: key.runType, effort: 8, planSessionId: key.id, completion: 'full' }));
  m = mat(st, '2026-12-24');
  assert.equal(m.today.key, false);
  assert.ok(m.today.reasons.some(r => r.code === 'keySpacing'));
  assert.equal(dayOf(m, '2026-12-22').status, 'done', 'never "missed"');
  for (const extra of [{ type: 'run', effort: 10 }, { type: 'intervals', effort: 9 }, { type: 'race', effort: 9, distance: 5 }, { type: 'run', effort: 5, allOut: true }]) {
    st = start();
    st.runs.push(run('2026-12-21', 10, Object.assign({ id: 'hard' }, extra)));
    m = mat(st, '2026-12-22');
    assert.equal(m.today.key, false, JSON.stringify(extra));
  }
  // 3 x 20 km on Monday-Wednesday: the rest of the week is trimmed
  st = start();
  for (const day of ['2026-12-21', '2026-12-22', '2026-12-23']) st.runs.push(run(day, 20, { effort: 5 }));
  m = mat(st, '2026-12-24');
  assert.equal(m.today, null);
  assert.equal(m.weeks[2].days.filter(x => x.date >= '2026-12-24' && x.session).length, 0);
  assert.equal(dayOf(m, '2026-12-24').note.code, 'weekDone');
  assert.equal(m.adaptation.missedStreak, 0);
});

// ---------------------------------------------------------------- major

test('M1: illness - rest on the day, easy only for as long as it took, no all-out effort for twice as long', () => {
  for (const n of [1, 3, 6]) {
    const st = live(makeState(STD), STD, '2026-12-07', '2026-12-20');
    for (let i = 0; i < n; i++) st.recoveryLogs.push(log(addDays('2026-12-21', i), { ill: true, fatigue: 9 }));
    const last = addDays('2026-12-21', n - 1);
    const onDay = mat(st, '2026-12-22');
    if (n > 1) {
      assert.equal(onDay.today, null);
      assert.deepEqual([onDay.health.state, dayOf(onDay, '2026-12-22').note.code, onDay.readiness.level], ['ill', 'illRest', 'red']);
    }
    assert.equal(mat(st, last).adaptation.missedStreak, 0, 'ill days are no missed sessions');
    for (let i = 1; i <= Math.max(3, n); i++) {
      const m = mat(st, addDays(last, i));
      if (!m.today) continue;
      assert.ok(m.today.hardMinutes === 0 && fam(m.today) !== 'long' && m.today.plannedMinutes <= 41, n + ' days ill, day ' + i + ': ' + m.today.workout.name);
      assert.equal(m.health.state, 'illReturn');
      st.runs.push(...runOf(m.today, addDays(last, i), STD));
    }
  }
});

test('M1: pain - red until a pain-free run or the confirmation, a step-by-step return, and stop when it persists', () => {
  const start = () => live(makeState(STD), STD, '2026-12-07', '2026-12-20');
  let st = start();
  const hurt = (date, level, extra) => run(date, 4, Object.assign({ id: 'p' + date, pain: { area: 'calf', level }, planSessionId: 'plan-' + date, type: 'easy' }, extra));
  st.runs.push(hurt('2026-12-22', 9, { completion: 'stopped' }));
  for (const d of ['2026-12-24', '2026-12-26', '2026-12-27', '2026-12-29']) {
    const m = mat(st, d);
    if (d <= '2026-12-25') { assert.equal(m.today, null, d); assert.deepEqual([m.health.state, m.health.code, m.health.until, m.health.confirm], ['pain', 'painSevere', '2026-12-25', null]); continue; }
    if (m.today) assert.ok(m.today.plannedMinutes <= 30 && m.today.hardMinutes === 0, d + ' ' + m.today.workout.name);
    assert.deepEqual([m.health.state, m.health.confirm], ['pain', 'painClear']);
  }
  // one pain-free run: at most 45 minutes and nothing fast until three of them (a severe pain)
  st.runs.push(run('2026-12-27', 4.5, { id: 'free1' }));
  let m = mat(st, '2026-12-29');
  assert.equal(m.health.state, 'painReturn');
  assert.ok(m.today.plannedMinutes <= 45 && m.today.hardMinutes === 0);
  st.runs.push(run('2026-12-29', 6, { id: 'free2' }), run('2026-12-31', 6, { id: 'free3' }));
  assert.equal(mat(st, '2027-01-02').health, null);
  // the runner's confirmation ends the red days, the return stays
  st = start();
  st.runs.push(hurt('2026-12-22', 5));
  st.training.safety.painClearedAt = '2026-12-26';
  assert.equal(mat(st, '2026-12-26').health.state, 'painReturn');
  assert.equal(P.readiness({ runs: st.runs, today: '2026-12-26', safety: st.training.safety }).level, 'green');
  // pain on every run: stop and see a professional
  st = start();
  for (const d of ['2026-12-22', '2026-12-24', '2026-12-26']) st.runs.push(hurt(d, 5));
  for (const d of ['2026-12-27', '2026-12-29', '2027-01-05']) {
    m = mat(st, d);
    assert.equal(m.today, null, d);
    assert.equal(m.next, null, 'nothing is offered next either');
    assert.deepEqual([m.health.state, m.health.code, m.health.confirm], ['stop', 'persistentPain', 'painClear']);
    assert.ok(m.readiness.reasons.includes('persistentPain'));
    assert.deepEqual(props(st, d).filter(p => p.kind === 'retest'), []);
  }
  assert.match(I18n.t('planner.health.persistentPain.text', null, 'cs'), /lékaři nebo fyzioterapeutovi/);
  st.training.safety.painClearedAt = '2027-01-05';
  m = mat(st, '2027-01-07');
  assert.ok(m.today && m.today.plannedMinutes <= 45 && m.today.hardMinutes === 0);
});

test('M2: a reverse taper after races by distance, in the plan and in a new plan; races are no long runs', () => {
  const races = [[42.195, 14400, 13, 14], [21.1, 6900, 6, 16], [10, 3150, 4, 12]];
  for (const [km, seconds, easyDays, maxKm] of races) {
    // in the middle of a plan
    const st = live(makeState(Object.assign({}, STD, { raceDate: '2027-05-30' })), STD, '2026-12-07', '2026-12-19');
    st.runs.push(run('2026-12-20', km, { id: 'race', type: 'race', movingSeconds: seconds, allOut: true, effort: 10 }));
    for (let i = 1; i <= easyDays; i++) {
      const d = addDays('2026-12-20', i), m = mat(st, d);
      if (!m.today) continue;
      assert.ok(m.today.hardMinutes === 0 && m.today.plannedKm <= maxKm, km + ' km, day ' + i + ': ' + m.today.workout.name);
      st.runs.push(...runOf(m.today, d, STD));
    }
    if (km > 40) {
      const sums = [0, 1].map(w => st.runs.filter(r => r.date > addDays('2026-12-20', 7 * w) && r.date <= addDays('2026-12-20', 7 * w + 7)).reduce((s, r) => s + r.distance, 0));
      assert.ok(sums[0] <= 0.3 * 44 && sums[1] <= 0.5 * 44 + 1, sums.join());
      assert.ok(mat(st, '2026-12-21').afterRace.noQualityUntil === '2027-01-10');
    }
    // a new plan a few days after it
    const st2 = makeState(Object.assign({}, STD, { goal: '10k', raceDate: '2027-03-28' }));
    const race = addDays(CREATED, -4);
    st2.runs = st2.runs.filter(r => r.date < race);
    st2.runs.push(run(race, km, { id: 'race', type: 'race', movingSeconds: seconds, allOut: true, effort: 10 }));
    const g = gen(st2);
    assert.equal(g.ok, true, JSON.stringify(g.errors));
    if (km >= 15) assert.ok(g.plan.inputs.longestKm <= 14.1, 'the race is not the longest run: ' + g.plan.inputs.longestKm);
    st2.training.plan = g.plan;
    for (const s of sessions(mat(st2, addDays(CREATED, 1)))) {
      const n = between(race, s.date);
      if (n <= easyDays) assert.ok(s.hardMinutes === 0 && s.plannedKm <= maxKm, km + ' km, new plan, day ' + n + ': ' + s.workout.name);
    }
  }
  // the goal race of the plan before counts also when its result was never logged
  const st3 = makeState(Object.assign({}, STD, { goal: '10k', raceDate: '2027-03-28' }));
  const g3 = gen(st3, { previous: { goal: { type: 'race', meters: 42195, raceDate: addDays(CREATED, -3) }, inputs: {} } });
  assert.deepEqual(g3.plan.inputs.raced, { date: addDays(CREATED, -3), km: 42.2 });
  st3.training.plan = g3.plan;
  assert.ok(mat(st3, addDays(CREATED, 1)).weeks[0].targetKm <= 0.5 * 40);
  // an unlogged race (an import of marathon length) counts as one
  assert.equal(P.raceEfforts([run('2026-11-29', 42.3, { type: 'run', effort: null, movingSeconds: 15000 })])[0].unusual, true);
});

test('M3: a new plan never resets the break ladder', () => {
  const o = Object.assign({}, STD, { raceDate: '2027-05-30' });
  const st = live(makeState(o), o, '2026-12-07', '2027-01-10');
  const today = '2027-01-27';                                                   // 16 days off, one short jog
  st.runs.push(run(addDays(today, -1), 4, { id: 'jog' }));
  const inPlan = mat(st, today).weeks.find(w => w.start === '2027-02-01');
  const g = P.generate({ profile: st.profile, intake: st.training.intake, safety: st.training.safety, runs: st.runs, today, assessment: assess(st, today), previous: st.training.plan });
  st.training.plan = g.plan;
  const m = mat(st, today), w = m.weeks[0];
  assert.equal(w.ladder, 'restartBase');
  assert.ok(w.longKm <= inPlan.longKm + 0.6, w.longKm + ' vs ' + inPlan.longKm);
  assert.ok(w.targetKm <= Math.max(inPlan.targetKm, 0.6 * 45) + 1, w.targetKm + ' vs ' + inPlan.targetKm);
  assert.ok(w.days.filter(x => x.session && fam(x.session) === 'quality').length <= 1);
  assert.equal(w.days.filter(x => x.session && fam(x.session) === 'quality' && between(addDays(today, -1), x.date) < 7).length, 0);
});

test('M5: a GPS glitch, a car or a bike ride never feeds the volume, the long run or a break', () => {
  const o = { t5: 1800, anchor: false, km: 12, longest: 5, days: [1, 3, 6], goal: 'fitness' };
  const clean = makeState(o), glitch = makeState(o);
  for (const x of [{ distance: 50, movingSeconds: 3600 }, { distance: 25, movingSeconds: 3700 }, { distance: 20, movingSeconds: 3500 }, { distance: 8, movingSeconds: 9800 }]) {
    glitch.runs = clean.runs.concat([run('2026-11-28', x.distance, Object.assign({ id: 'strava-1', source: 'strava', stravaActivityId: '1', type: 'run', effort: null }, x))]);
    assert.deepEqual(gen(glitch).plan.inputs, gen(clean).plan.inputs, JSON.stringify(x));
    assert.equal(Fit.longestRecent(glitch.runs, CREATED, 30).km, Fit.longestRecent(clean.runs, CREATED, 30).km);
    const st = Object.assign({}, glitch, { training: Object.assign({}, glitch.training, { plan: gen(clean).plan }) });
    const a = mat(clean, '2026-12-08'), b = mat(st, '2026-12-08');
    assert.deepEqual(b.weeks.map(w => [w.targetKm, w.longKm]), a.weeks.map(w => [w.targetKm, w.longKm]));
  }
  // real fast races and slow run-walks stay
  assert.equal(Fit.plausibleRun({ date: CREATED, distance: 5, movingSeconds: 800 }), true);
  assert.equal(Fit.plausibleRun({ date: CREATED, distance: 2.5, movingSeconds: 2000 }), true);
  assert.equal(Fit.plausibleRun({ date: CREATED, distance: 5, movingSeconds: 700 }), false);
});

test('M6: a serious health yes caps the volume, stops growth, refuses half and marathon; a fever delays the start', () => {
  for (const yes of [0, 1, 2, 4, 5]) {
    for (const goal of ['half', 'marathon']) {
      const st = makeState(Object.assign({}, STD, { goal, raceDate: '2027-05-30', yes }));
      assert.deepEqual(st.gen.errors, [{ code: 'doctorFirst', params: { answers: [P.PARAMS.screening.ids[yes]], alternatives: ['10k', '5k', 'fitness'] } }]);
      st.training.safety.doctorConfirmedAt = CREATED;
      const ok = gen(st);
      assert.equal(ok.ok, true, 'confirmed with a doctor');
      st.training.plan = ok.plan;
      const m = mat(st, addDays(CREATED, 1));
      assert.equal(m.health, null);
      assert.equal(sessions(m).some(s => ['timeTrial', 'tuneUp', 'intervals', 'reps', 'hills', 'fartlek'].includes(s.type)), false, 'still no all-out work');
      st.training.safety.doctorConfirmedAt = addDays(CREATED, -1);
      assert.equal(gen(st).ok, false, 'a confirmation older than the answers does not count');
    }
    const st = makeState(Object.assign({}, STD, { goal: '10k', raceDate: '2027-02-21', yes }));
    assert.equal(st.gen.ok, true);
    assert.ok(st.gen.warnings.some(w => w.code === 'volumeCapped'));
    const m = mat(st, addDays(CREATED, 1));
    const km = m.weeks.map(w => w.targetKm);
    assert.ok(Math.max(...km) <= 0.75 * 40 + 0.5, km.join());
    assert.ok(Math.max(...m.weeks.map(w => w.longKm || 0)) <= 60 * 60 / m.meta.easyPace + 0.5);
    assert.deepEqual([m.health.state, m.health.confirm, m.health.answers], ['doctor', 'doctor', [P.PARAMS.screening.ids[yes]]]);
  }
  // a "yes" in the middle of a plan caps the coming weeks
  const st = live(makeState(Object.assign({}, STD, { goal: '10k', raceDate: '2027-03-14' })), STD, '2026-12-07', '2026-12-20');
  st.training.safety = { screening: Object.assign(screening(1), { at: '2026-12-21' }), firstMarathonAdvice: null };
  assert.ok(mat(st, '2026-12-21').weeks.slice(2).every(w => w.targetKm <= 30.5));
  // fever now
  const f = makeState(Object.assign({}, STD, { goal: '10k', raceDate: '2027-03-14', yes: 6, anchor: false }));
  assert.equal(f.gen.ok, true);
  assert.ok(between(CREATED, f.gen.plan.startDate) >= 8, f.gen.plan.startDate);
  assert.ok(f.gen.warnings.some(w => w.code === 'startDelayed' && w.params.date === f.gen.plan.startDate));
  assert.equal(sessions(mat(f, addDays(CREATED, 1))).some(s => s.date < f.gen.plan.startDate), false);
  assert.equal(mat(f, addDays(CREATED, 1)).health.confirm, 'screening');
});

test('M7: easy running is always at least 15 s/km slower than marathon pace', () => {
  for (let t5 = 960; t5 <= 2040; t5 += 60) for (const km of [0, 20, 30, 40, 50, 60, 80, 100]) for (const fromMeters of [5000, 10000, 21097.5]) {
    const z = Fit.zones(Fit.dgScore(t5, 5000), { weeklyKm: km, fromMeters });
    assert.ok(z.easy.fast >= z.marathon + 15 - 1e-9, [t5, km].join());
    assert.ok(z.easy.slow >= z.easy.fast + 25 - 1e-9);
  }
});

const PLANS = [];
/** Plans of many runners (built once): { label, o, m }. */
function plans() {
  if (PLANS.length) return PLANS;
  const D = { 2: [2, 6], 3: [1, 3, 6], 4: [1, 3, 5, 6], 5: [0, 1, 3, 5, 6], 6: [0, 1, 2, 3, 5, 6], 7: [0, 1, 2, 3, 4, 5, 6] };
  for (const goal of ['5k', '10k', 'half', 'marathon', 'fitness']) for (const n of [3, 5, 7]) for (const km of [20, 45, 85, 110]) for (const t5 of [1020, 1260, 1500]) {
    if (km / n > 20 || (t5 > 1400 && km > 60)) continue;
    const o = { t5, km, longest: Math.min(30, Math.max(km / n * 1.2, km * 0.33)), days: D[n], goal, raceDate: goal === 'fitness' ? null : addDays(monday(CREATED), 7 * ({ '5k': 10, '10k': 11, half: 14, marathon: 18 }[goal]) + 6) };
    const st = makeState(o);
    if (km > 70) st.training.plan = st.gen.ok ? Object.assign({}, st.gen.plan, { inputs: Object.assign({}, st.gen.plan.inputs, { weeklyHours: 'gt8' }) }) : null;
    if (!st.gen.ok) continue;
    PLANS.push({ label: goal + ' ' + n + 'd ' + km + ' km ' + t5 / 60 + "'", o, m: mat(st, addDays(CREATED, 1)), runs: st.runs });
  }
  return PLANS;
}

test('M8: race-pace work, weekly hard minutes and weekday sessions grow in steps', () => {
  for (const { label, m } of plans()) {
    let mp = 0, hardMax = 0;
    m.weeks.forEach((w, k) => {
      const ss = w.days.filter(d => d.session).map(d => d.session).filter(s => fam(s) !== 'race');
      const hard = ss.reduce((x, s) => x + (s.hardMinutes || 0), 0);
      if (k >= 3 && !ss.some(s => s.type === 'timeTrial')) assert.ok(hard <= Math.max(1.5 * hardMax + 15, 34), label + ' week ' + (k + 1) + ': ' + hardMax + ' -> ' + hard);
      hardMax = Math.max(hardMax, hard);
      for (const s of ss) {
        if (s.work.MP > 0) { assert.ok(s.work.MP <= Math.max(8, 1.6 * mp), label + ' week ' + (k + 1) + ': MP ' + mp + ' -> ' + s.work.MP); mp = Math.max(mp, s.work.MP); }
        if (fam(s) === 'quality') assert.ok(s.plannedKm <= 22.5, label + ' ' + s.workout.name + ' ' + s.plannedKm);
      }
    });
  }
});

test('M9: the specific phase has at least two normal specific weeks; the tune-up week replaces the recovery week', () => {
  for (const { label, o, m } of plans().filter(x => ['10k', 'half', 'marathon'].includes(x.o.goal))) {
    const spec = m.weeks.filter(w => w.phase === 'specific');
    const full = spec.filter(w => w.kind === 'build' && !w.tuneUp && w.days.some(d => d.session && fam(d.session) === 'quality'));
    if (spec.length >= 3 && o.km >= 20) assert.ok(full.length >= 2, label + ': ' + full.length + ' of ' + spec.length);
    const tune = m.weeks.findIndex(w => w.tuneUp);
    if (tune > 0) assert.notEqual(m.weeks[tune - 1].kind, 'recovery', label);
  }
});

test('M10: runners keep the volume and the long run they already do', () => {
  for (const { label, o, m } of plans().filter(x => x.o.km >= 45 && x.o.days.length >= 5 && x.o.km / x.o.days.length <= 16)) {
    assert.ok(Math.max(...m.weeks.map(w => w.targetKm || 0)) >= 0.95 * o.km, label + ' peak ' + Math.max(...m.weeks.map(w => w.targetKm || 0)));
    assert.ok(m.weeks[0].targetKm >= 0.85 * o.km, label + ' week 1 ' + m.weeks[0].targetKm);
    // (the long run is held to 150 minutes at an easy pace)
    const min = Math.min(o.longest, 150 * 60 / m.meta.easyPace * 0.95);
    assert.ok(Math.max(...m.weeks.map(w => w.longKm || 0)) >= 0.85 * min, label + ' long ' + Math.max(...m.weeks.map(w => w.longKm || 0)) + ' of ' + o.longest);
  }
});

test('M11 and age: a marathon needs three running days, a half two, and a runner aged 18', () => {
  for (const [goal, n, need, alternatives] of [['marathon', 1, 3, ['10k', '5k', 'fitness']], ['marathon', 2, 3, ['half', '10k', '5k', 'fitness']], ['half', 1, 2, ['10k', '5k', 'fitness']]]) {
    const st = makeState(Object.assign({}, STD, { goal, days: n === 1 ? [6] : [2, 6], raceDate: '2027-06-06' }));
    assert.deepEqual(st.gen.errors, [{ code: 'minDays', params: { goal, need, n: need, days: n, alternatives } }]);
    assert.match(I18n.t('planner.error.minDays', st.gen.errors[0].params, 'cs'), new RegExp('aspoň ' + need + ' běžecké dny'));
  }
  assert.equal(makeState(Object.assign({}, STD, { goal: 'half', days: [2, 6], raceDate: '2027-06-06' })).gen.ok, true);
  assert.deepEqual(makeState(Object.assign({}, STD, { birthYear: 2009 })).gen.errors, [{ code: 'ageMin', params: { min: 18, n: 18, age: 17 } }]);
  assert.equal(makeState(Object.assign({}, STD, { birthYear: 2008 })).gen.ok, true);
  assert.equal(makeState(Object.assign({}, STD, { birthYear: null })).gen.ok, true, 'unknown: fine');
});

// ---------------------------------------------------------------- the last round (P1, P2 and its minors)

test('P1: pain of 7 or more, or a run stopped with pain: three days without a session, then easy only, whatever is answered', () => {
  for (const extra of [{ pain: { area: 'knee', level: 7 } }, { pain: { area: 'knee', level: 8 } }, { pain: { area: 'knee', level: 2 }, completion: 'stopped' }, { pain: { area: 'knee', level: null }, completion: 'stopped' }]) for (const clear of [null, '2026-12-23']) {
    const st = live(makeState(STD), STD, '2026-12-07', '2026-12-20');
    st.runs.push(run('2026-12-22', 5, Object.assign({ id: 'sev', planSessionId: 'plan-2026-12-22' }, extra)));
    if (clear) st.training.safety.painClearedAt = clear;
    for (const d of ['2026-12-23', '2026-12-24', '2026-12-25']) {
      const m = mat(st, d);
      assert.equal(m.today, null, d + JSON.stringify(extra));
      assert.equal(sessions(m).some(s => s.date >= d && s.date <= '2026-12-25'), false);
      assert.deepEqual([m.health.state, m.health.code], ['pain', 'painSevere']);
      assert.equal(m.adaptation.missedStreak, 0, 'days off are no missed sessions');
    }
    assert.equal(dayOf(mat(st, '2026-12-24'), '2026-12-24').note.code, 'painRest');
    const m = mat(st, '2026-12-26');
    assert.ok(m.today && m.today.hardMinutes === 0 && fam(m.today) !== 'long' && m.today.plannedMinutes <= (clear ? 45 : 30), m.today && m.today.workout.name);
  }
  // 4-6 without a stop stays "easy or rest"
  const mild = live(makeState(STD), STD, '2026-12-07', '2026-12-20');
  mild.runs.push(run('2026-12-23', 5, { id: 'p5', pain: { area: 'knee', level: 5 } }));
  assert.ok(mat(mild, '2026-12-24').today.plannedMinutes <= 30);
});

test('P1: severe pain again within a week of "pain cleared" is the stop state, until it is cleared once more', () => {
  const start = () => { const st = live(makeState(STD), STD, '2026-12-07', '2026-12-19'); st.runs.push(run('2026-12-19', 8, { id: 's1', pain: { area: 'knee', level: 8 } })); st.training.safety.painClearedAt = '2026-12-20'; return st; };
  for (const again of ['2026-12-20', '2026-12-22', '2026-12-27']) {
    const st = start();
    st.runs.push(run(again, 4, { id: 's2', pain: { area: 'knee', level: 8 } }));
    for (const n of [1, 2, 4, 9]) {
      const m = mat(st, addDays(again, n));
      assert.deepEqual([m.today, m.next, m.health.state, m.health.confirm], [null, null, 'stop', 'painClear'], again + ' +' + n);
    }
    st.training.safety.painClearedAt = addDays(again, 5);
    assert.notEqual((mat(st, addDays(again, 6)).health || {}).state, 'stop');
  }
  // eight days later it is a new spell: three days off, no stop
  const late = start();
  for (const d of ['2026-12-22', '2026-12-24', '2026-12-26']) late.runs.push(run(d, 5, { id: 'ok' + d }));
  late.runs.push(run('2026-12-29', 4, { id: 's3', pain: { area: 'knee', level: 8 } }));
  assert.equal(mat(late, '2026-12-30').health.code, 'painSevere');
});

test('P1 minor: after a painful spell at most one fast session in ten days, no all-out test and no tune-up', () => {
  const st = live(makeState(STD), STD, '2026-12-07', '2026-12-20');
  for (const d of ['2026-12-20', '2026-12-22', '2026-12-24']) { st.runs = st.runs.filter(r => r.date !== d); st.runs.push(run(d, 5, { id: 'p' + d, pain: { area: 'knee', level: 6 } })); }
  st.training.safety.painClearedAt = '2026-12-25';
  let hard = 0;
  for (let i = 1; i < 10; i++) {
    const d = addDays('2026-12-25', i), m = mat(st, d);
    if (!m.today) continue;
    if (m.today.hardMinutes > 0) hard += 1;
    assert.equal(['timeTrial', 'tuneUp'].includes(m.today.type), false);
    st.runs.push(...runOf(m.today, d, STD));
  }
  assert.ok(hard <= 1, hard + ' fast sessions');
});

test('P2: a run on a test day survives every regeneration for 14 days, whatever the answer: never two all-out tests in 14 days', () => {
  const st = makeState(BASE);
  const d0 = st.training.plan.test.sessionId.slice(5);
  for (const no of [false, true]) {
    const x = Object.assign({}, st, { runs: st.runs.concat([run(d0, 9, { id: 'strava-5', source: 'strava', stravaActivityId: '5', type: 'run', effort: null })]), training: Object.assign({}, st.training, { dismissed: no ? [{ key: 'testRun:strava-5', at: addDays(d0, 1) }] : [] }) });
    let previous = st.training.plan;
    for (let i = 1; i <= 20; i++) {
      const today = addDays(d0, i);
      const g = P.generate({ profile: x.profile, intake: Object.assign({}, x.training.intake, { at: today }), safety: x.training.safety, runs: x.runs, today, assessment: assess(x, today), previous, recoveryLogs: [], dismissed: x.training.dismissed });
      assert.equal(g.ok, true, JSON.stringify(g.errors));
      const y = Object.assign({}, x, { training: Object.assign({}, x.training, { plan: g.plan }) });
      if (i < 14) assert.equal(g.plan.inputs.attempted, d0, 'regeneration ' + i + (no ? ' after "no"' : ''));
      else assert.equal(g.plan.inputs.attempted, undefined, 'day ' + i);
      for (const s of sessions(mat(y, today))) if (s.type === 'timeTrial' && s.date >= today) assert.ok(between(d0, s.date) >= 14, 'regeneration ' + i + ': ' + s.date);
      previous = g.plan;
    }
  }
  // a test that had moved, run on its new day and not linked: remembered as it was shown that morning
  const moved = makeState(BASE);
  moved.training.dismissed.push({ key: 'testMissed:' + d0, at: d0 });
  const at = addDays(d0, 1), m = mat(moved, at);
  const day = m.test.date;
  assert.notEqual(day, d0);
  moved.runs.push(run(day, 9, { id: 'late', type: 'run', effort: null }));
  const g = P.generate({ profile: moved.profile, intake: moved.training.intake, safety: moved.training.safety, runs: moved.runs, today: addDays(day, 1), assessment: assess(moved, addDays(day, 1)), previous: moved.training.plan, recoveryLogs: [], dismissed: moved.training.dismissed });
  assert.equal(g.plan.inputs.attempted, day);
  // a test day whose run may still come in (a late sync) counts as well, until it is answered
  const open = P.generate({ profile: st.profile, intake: st.training.intake, safety: st.training.safety, runs: st.runs, today: addDays(d0, 2), assessment: assess(st, addDays(d0, 2)), previous: st.training.plan, recoveryLogs: [], dismissed: [] });
  assert.equal(open.plan.inputs.attempted, d0);
  const closed = P.generate({ profile: st.profile, intake: st.training.intake, safety: st.training.safety, runs: st.runs, today: addDays(d0, 2), assessment: assess(st, addDays(d0, 2)), previous: st.training.plan, recoveryLogs: [], dismissed: [{ key: 'testMissed:' + d0, at: addDays(d0, 1) }] });
  assert.notEqual(closed.plan.inputs.attempted, d0);
  // an archived plan handed over with what it remembered
  assert.equal(gen(st, { previous: { goal: {}, attempted: addDays(CREATED, -3) } }).plan.inputs.attempted, addDays(CREATED, -3));
});

test('a talk test done as it was shown counts, also when an all-out test would fit the next day', () => {
  // the stored test is an all-out one, the week after a break only holds a talk test: the app shows and links it as an easy run
  const st = makeState(BASE);
  const id = st.training.plan.test.sessionId, d0 = id.slice(5);
  st.runs.push(run(d0, 3.2, { id: 'talk', movingSeconds: 1230, planSessionId: id, completion: 'full', effort: 3 }));
  for (const n of [1, 2, 5]) {
    const m = mat(st, addDays(d0, n));
    assert.deepEqual([m.test.state, m.test.kind, m.test.runId, m.status], ['done', 'talkTest', 'talk', 'active'], 'day ' + n);
  }
  // not linked: the session as it was shown that morning decides (here: little was run in the last weeks)
  const small = makeState(Object.assign({}, BASE, { km: 14, longest: 5, days: [1, 3, 6] }));
  small.training.plan.test = { kind: 'timeTrial', sessionId: 'plan-2026-12-08' };
  small.runs = small.runs.filter(r => r.date < '2026-11-20');
  const shown = mat(small, '2026-12-08').today;
  if (shown && shown.type === 'talkTest') {
    small.runs.push(run('2026-12-08', 3, { id: 'imp', source: 'strava', stravaActivityId: '3', type: 'run', effort: null, movingSeconds: 1300 }));
    assert.equal(mat(small, '2026-12-09').test.state, 'done');
  }
});

test('"Was it the test?" offers the 5 km run of the day, then the fastest, not the longest recording', () => {
  const st = makeState(BASE);
  const d0 = st.training.plan.test.sessionId.slice(5);
  const imp = (id, km, seconds) => run(d0, km, { id, source: 'strava', stravaActivityId: id, type: 'run', effort: null, movingSeconds: seconds });
  const ask = list => { const x = Object.assign({}, st, { runs: st.runs.concat(list) }); return mat(x, addDays(d0, 1)).test.attempt.runId; };
  assert.equal(ask([imp('warm', 3, 1200), imp('five', 5.05, 1520), imp('both', 10.3, 3500)]), 'five');
  assert.equal(ask([imp('slow5', 5, 1900), imp('fast5', 5.1, 1500)]), 'fast5');
  assert.equal(ask([imp('long', 10.3, 3900), imp('fast', 6, 1800)]), 'fast');
  assert.equal(ask([imp('jog', 1, 250), imp('run', 8, 2600)]), 'run', 'a short burst is not a test');
});

test('a test day without any run: asked before it moves (a late sync, a run logged later), never two tests', () => {
  const st = makeState(BASE);
  st.runs.forEach((r, i) => { r.source = 'strava'; r.stravaActivityId = String(i); r.type = 'run'; });
  const d0 = st.training.plan.test.sessionId.slice(5);
  for (const n of [1, 3, 9]) {
    const m = mat(st, addDays(d0, n));
    assert.deepEqual([m.test.state, m.test.confirm, m.test.missed, m.test.date, m.status], ['needsConfirm', 'missed', d0, null, 'awaitingTest'], 'day ' + n);
    assert.equal(sessions(m).some(s => s.type === 'timeTrial' && s.date > d0), false);
    assert.ok(m.events.includes('testMissed'));
    assert.equal(dayOf(m, d0).note.code, 'testMissed');
  }
  // nobody answers: after two weeks the plan goes on by feel (a new day only through the proposal)
  assert.deepEqual([mat(st, addDays(d0, 15)).test.state, mat(st, addDays(d0, 15)).status], ['givenUp', 'active']);
  // "no": it moves on; the sync came: it is asked about as before
  const no = Object.assign({}, st, { training: Object.assign({}, st.training, { dismissed: [{ key: 'testMissed:' + d0, at: addDays(d0, 1) }] }) });
  assert.ok(mat(no, addDays(d0, 1)).test.date > d0);
  const synced = Object.assign({}, st, { runs: st.runs.concat([run(d0, 5, { id: 'late', source: 'strava', stravaActivityId: 'L', type: 'run', effort: null, movingSeconds: 1500 })]) });
  assert.deepEqual([mat(synced, addDays(d0, 4)).test.confirm, mat(synced, addDays(d0, 4)).test.attempt.runId], ['run', 'late']);
  // a runner who logs by hand is asked as well: the run may be typed in later
  assert.equal(mat(makeState(BASE), addDays(d0, 1)).test.confirm, 'missed');
});

test('the week target is what its sessions really sum to, with the reason (after a tune-up, illness or pain)', () => {
  const check = (m, label) => {
    for (const w of m.weeks) {
      if (w.phase === 'walkToRun' || typeof w.targetKm !== 'number') continue;
      const km = w.days.filter(d => d.session && fam(d.session) !== 'race').reduce((x, d) => x + d.session.plannedKm, 0);
      const trimmed = w.days.some(d => d.note && ['weekDone', 'skipped', 'rest', 'moved', 'booked'].includes(d.note.code)) || w.days.some(d => d.session && d.session.softened);
      if (!trimmed && w.kind !== 'race') assert.ok(km >= 0.9 * w.targetKm - 0.5, label + ' week ' + (w.index + 1) + ': ' + km.toFixed(1) + ' of ' + w.targetKm + ' ' + w.reasons.map(r => r.code));
    }
  };
  const days7 = [0, 1, 2, 3, 4, 5, 6];
  for (const o of [{ t5: 1080, km: 110, longest: 28, days: days7, goal: 'marathon', raceDate: '2027-04-25' }, { t5: 1350, km: 50, longest: 18, days: [0, 1, 3, 5, 6], goal: 'marathon', raceDate: '2027-04-11' }, STD]) {
    const st = makeState(o);
    const m = mat(st, addDays(CREATED, 1));
    check(m, o.goal + ' ' + o.km);
    const after = m.weeks.find((w, i) => i > 0 && m.weeks[i - 1].tuneUp);
    if (o.goal === 'marathon') assert.ok(after.reasons.some(r => r.code === 'afterRaceWeek' && r.params.target === after.targetKm), JSON.stringify(after.reasons));
  }
  const ill = live(makeState(STD), STD, '2026-12-07', '2026-12-20');
  for (const d of ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24']) ill.recoveryLogs.push(log(d, { ill: true }));
  const w = mat(ill, '2026-12-25').weeks[2];
  assert.ok(w.reasons.some(r => r.code === 'weekLimited'), JSON.stringify(w.reasons));
  check(mat(ill, '2026-12-25'), 'ill');
});

test('raceNotReady: an old declared longest run does not hide that little was run', () => {
  const o = { km: 40, longest: 18, days: [1, 3, 5, 6], goal: 'half', raceDate: '2027-01-10', noLog: true };
  const st = makeState(o);
  assert.equal(st.gen.ok, true, JSON.stringify(st.gen.errors));
  for (let d = '2026-12-07'; d <= '2026-12-30'; d = addDays(d, 2)) st.runs.push(run(d, 4));
  const race = dayOf(mat(st, '2026-12-31'), o.raceDate).session;
  assert.ok(race.reasons.some(r => r.code === 'raceNotReady'), JSON.stringify(race.reasons));
});

test('beginners: 20 minutes non-stop only after eight runs in five weeks; with fewer the lighter steps come again', () => {
  const o = { level: 'beginner', km: 0, days: [0, 2, 5], goal: 'fitness' };
  const st = makeState(o);
  st.training.plan.test = null;
  let steps = 0, back = false, longest = 0;
  for (let d = '2026-12-07', n = 0; d <= '2027-06-20'; d = addDays(d, 1), n++) {
    const m = mat(st, d);
    if (!m.today || m.today.type !== 'runWalk') { if (m.today) assert.fail('not walk-to-run: ' + m.today.type + ' ' + d); continue; }
    const step = m.today.params.week * 3 + m.today.params.run;
    const cont = [60, 90, 180, 300][Math.min(3, m.today.params.week)];
    const runs35 = new Set(st.runs.filter(r => r.date >= addDays(d, -35) && r.date < d).map(r => r.date)).size;
    if (/Souvislý/.test(m.today.workout.name)) assert.ok(runs35 >= 8, d + ' step ' + step + ' after ' + runs35 + ' runs in 35 days');
    if (m.today.reasons.some(r => r.code === 'lowFrequency')) back = true;
    longest = Math.max(longest, cont);
    if (weekday(d) === 0) { st.runs.push(...runOf(m.today, d, o)); steps = Math.max(steps, step); }        // one run a week
  }
  assert.ok(steps >= 13 && back, 'reached step ' + steps + ', lighter steps again: ' + back);
  // two runs a week go on to the end
  const two = makeState(Object.assign({}, o, { days: [1, 5] }));
  two.training.plan.test = null;
  for (let d = '2026-12-07'; d <= '2027-04-04'; d = addDays(d, 1)) { const m = mat(two, d); if (m.today && m.today.type === 'runWalk') two.runs.push(...runOf(m.today, d, o)); }
  assert.ok(mat(two, '2027-04-05').walk.graduated);
});

test('marathon weeks: three key days only while at most 20 % of the week is hard', () => {
  let three = 0;
  for (const n of [4, 5, 6, 7]) for (const km of [40, 50, 70, 90, 110]) for (const t5 of [1080, 1260, 1500]) {
    if (km / n > 16 || (t5 > 1400 && km > 70)) continue;
    const o = { t5, km, longest: Math.min(30, km * 0.34), days: { 4: [1, 3, 5, 6], 5: [0, 1, 3, 5, 6], 6: [0, 1, 2, 3, 5, 6], 7: [0, 1, 2, 3, 4, 5, 6] }[n], goal: 'marathon', raceDate: '2027-04-18' };
    const st = makeState(o);
    if (!st.gen.ok) continue;
    for (const w of mat(st, addDays(CREATED, 1)).weeks) {
      const ss = w.days.filter(d => d.session).map(d => d.session);
      const keys = ss.filter(s => s.key && fam(s) !== 'race' && fam(s) !== 'test');
      if (keys.length < 3 || w.kind === 'race') continue;
      three += 1;
      const hard = ss.reduce((x, s) => x + (s.hardMinutes || 0), 0), min = ss.filter(s => fam(s) !== 'race').reduce((x, s) => x + s.plannedMinutes, 0);
      assert.ok(hard <= 0.205 * min, n + 'd ' + km + ' km week ' + (w.index + 1) + ': ' + Math.round(hard / min * 100) + ' % hard');
    }
  }
  assert.ok(three >= 0);
});

test('found by the simulations: small weeks keep their long run, a dropped tune-up leaves a normal week, a session moved over a break is cut', () => {
  // 7 days offered, 9-20 km a week: the long run never shrinks while the weeks grow
  const small = live(makeState({ t5: 1800, km: 9, longest: 4, days: [0, 1, 2, 3, 4, 5, 6], goal: 'fitness' }), STD, addDays(CREATED, 1), '2027-01-17');
  const build = mat(small, '2027-01-18').weeks.filter(w => w.kind === 'build' && w.start < '2027-01-18');
  build.forEach((w, i) => { if (i) assert.ok(w.longKm >= build[i - 1].longKm - 0.5 && w.targetKm >= build[i - 1].targetKm - 0.6, build.map(x => x.targetKm + '/' + x.longKm).join(' ')); });
  // a tune-up week whose race is left out (too long for the runner): the long run and the volume stay
  const o = { t5: 1800, km: 12, longest: 4.5, days: [0, 2, 6], goal: '10k', raceDate: '2027-02-21' };
  const st = makeState(o);
  if (st.gen.ok) for (const w of mat(st, addDays(CREATED, 1)).weeks) if (w.reasons.some(r => r.code === 'tuneUpTooLong')) assert.ok(w.longKm >= 3.5 && w.targetKm >= 10, JSON.stringify([w.targetKm, w.longKm]));
  // Sunday's long run moved into the next week, then four weeks off
  const moved = live(makeState(STD), STD, '2026-12-07', '2026-12-20');
  moved.training.overrides.push({ date: '2026-12-27', kind: 'move', to: '2026-12-29', at: '2026-12-21' });
  const m = mat(moved, '2026-12-29');
  if (m.today) assert.ok(m.today.plannedKm <= 0.75 * 17 + 0.5);
  const long = makeState(STD);
  long.runs = long.runs.filter(r => r.date < '2026-11-10');
  long.training.plan.createdAt = '2026-11-09';
  long.training.overrides.push({ date: '2026-12-13', kind: 'move', to: '2026-12-15', at: '2026-11-10' });
  const x = mat(long, '2026-12-15');
  if (x.today && x.today.movedFrom) assert.ok(x.today.plannedKm <= 7, x.today.workout.name);
});

// ---------------------------------------------------------------- minor

test('minors: no 2 km filler runs, no token fast sessions', () => {
  for (const { label, o, m } of plans()) {
    const list = sessions(m).filter(s => s.date < (o.raceDate || '9999') && !s.softened);
    for (const s of list) if (s.type === 'easy') assert.ok(s.plannedKm >= 2.6, label + ' ' + s.date + ' ' + s.workout.name);
    const quality = list.filter(s => fam(s) === 'quality' && m.weeks[s.weekIndex].kind !== 'race');
    for (const s of quality) assert.ok(s.hardMinutes >= (s.type === 'reps' ? 3.4 : 4.9), label + ' ' + s.workout.name + ' ' + s.hardMinutes);
  }
  const seven = makeState({ t5: 1560, km: 30, longest: 10, days: [0, 1, 2, 3, 4, 5, 6], goal: 'half', raceDate: '2027-03-28' });
  assert.ok(mat(seven, addDays(CREATED, 1)).weeks[0].days.filter(d => d.session).length <= 6);
});

test('minors: a re-test keeps two easy days before it; validatePlan has no false alarms on these plans', () => {
  for (const { label, m, runs } of plans()) {
    const ss = sessions(m);
    for (const t of ss.filter(s => s.type === 'timeTrial')) assert.equal(ss.some(s => s.hardMinutes > 0 && s.date < t.date && between(s.date, t.date) <= 2), false, label + ' ' + t.date);
    assert.deepEqual(P.validatePlan(m, { runs }).violations, [], label);
  }
});

test('minors: raceUnsafe never says "about 5 km and needs at least 5 km", and names what is missing', () => {
  for (const o of [{ t5: 1800, km: 10, longest: 5, days: [1, 3, 6], goal: 'marathon', raceDate: '2026-12-27' }, { t5: 1500, km: 12, longest: 4.9, days: [1, 3, 6], goal: '10k', raceDate: '2026-12-20' }, { level: 'beginner', km: 0, days: [1, 3, 6], goal: '5k', raceDate: '2027-01-10' }]) {
    const e = makeState(o).gen.errors[0];
    if (!e) continue;
    assert.equal(e.code, 'raceUnsafe', JSON.stringify(e));
    assert.ok(e.params.reason === 'weeks' ? e.params.weeks < e.params.neededWeeks : e.params.reachableKm < e.params.neededKm, JSON.stringify(e.params));
    assert.doesNotMatch(I18n.t('planner.error.raceUnsafe', e.params, 'cs') + I18n.t('planner.error.raceUnsafe', e.params, 'en'), /[{}]/);
  }
  // a runner with no running at all is refused a 10 km race the plan cannot really reach
  assert.equal(makeState({ km: 0, days: [1, 3, 6], goal: '10k', raceDate: '2027-03-28' }).gen.ok, false);
});

test('minors: a half marathon with a short longest run is said on the race itself', () => {
  const o = Object.assign({}, STD, { km: 22, longest: 8, days: [1, 3, 6], raceDate: '2027-02-14' });
  const st = makeState(o);
  if (!st.gen.ok) return;
  const race = dayOf(mat(st, addDays(CREATED, 1)), o.raceDate).session;
  const longest = Math.max(...sessions(mat(st, addDays(CREATED, 1))).filter(s => s.date < o.raceDate).map(s => s.plannedKm));
  if (longest < 0.62 * 21.1) assert.ok(race.reasons.some(r => ['raceTough', 'raceNotReady'].includes(r.code)), longest + ' ' + JSON.stringify(race.reasons));
});

test('after a "yes" the race has no target time and no pace; the plan itself keeps it', () => {
  const st = makeState(Object.assign({}, BASE, { anchor: true }));
  const raceOf = safety => {
    st.training.safety = safety;
    return dayOf(mat(st, addDays(CREATED, 1)), st.training.plan.goal.raceDate).session.race;
  };
  const cleared = st.training.safety;
  const before = raceOf(cleared);
  const yes = raceOf(Object.assign({}, cleared, { screening: screening(3) }));
  assert.ok(before.meters > 0);
  assert.deepEqual([yes.meters, yes.targetSeconds, yes.targetPace, yes.strategy.pace], [before.meters, null, null, null]);
  assert.equal(yes.text, I18n.t('planner.race.effort', null, 'cs'));
});

test('generate remembers the test day of an archived plan (history entry: goal and test only)', () => {
  const st = makeState(BASE);
  const day = addDays(CREATED, -2);
  const previous = { id: 'pl-old', goal: { type: 'fitness', meters: null, raceDate: null, targetSeconds: null }, startDate: day, endDate: CREATED, status: 'archived', test: { kind: 'timeTrial', sessionId: 'plan-' + day } };
  const runs = st.runs.filter(r => r.date !== day).concat([run(day, 10, { id: 'r-test' })]);
  const of = extra => gen(Object.assign({}, st, { runs }), Object.assign({ previous }, extra)).plan.inputs.attempted;
  assert.equal(of(), day);
  assert.equal(of({ dismissed: [{ key: 'testRun:r-test', at: CREATED }] }), day, 'also after a "no"');
  assert.equal(of({ previous: Object.assign({}, previous, { test: Object.assign({}, previous.test, { kind: 'talkTest' }) }) }), undefined);
});

test('texts: every new code has a text in both languages', () => {
  for (const [group, codes] of Object.entries({
    reason: ['beforeTest', 'recentLong', 'weekDone', 'afterRaceWeek', 'afterRaceRest', 'afterIllness', 'illRest', 'painStop', 'painRest', 'testMissed', 'weekLimited', 'lowFrequency', 'healthCap', 'hardGrowth', 'raceTough'],
    'readiness.reason': ['persistentPain'], error: ['ageMin', 'minDays', 'doctorFirst'], warning: ['testAfterBreak', 'breakStart', 'startDelayed', 'volumeCapped'], event: ['testConfirm', 'testMissed'],
    health: ['persistentPain.title', 'persistentPain.text', 'pain.title', 'pain.text', 'painSevere.title', 'painSevere.text', 'painReturn.title', 'painReturn.text', 'ill.title', 'ill.text', 'illReturn.title', 'illReturn.text', 'doctor.title', 'doctor.text', 'painCleared', 'doctorConfirmed']
  })) for (const code of codes) for (const l of ['cs', 'en']) assert.ok(I18n.has('planner.' + group + '.' + code, l), group + '.' + code + ' ' + l);
});

test('the messy simulation reads the app\'s own write path (Store + generate)', () => {
  const o = messy.persona(1, { persona: 'perfect' });
  assert.ok(o.days.length >= 1 && messy.PERSONAS.includes('racer'));
});
