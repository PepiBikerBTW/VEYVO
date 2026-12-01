// VEYVO 0.6 review findings on the plan engine (docs/plan-engine.md §14): one test per finding with the reviewer's
// input, plus the new API (proposal actions, moveTargets, testAdvice, readinessChoices, race info, finished state).
const test = require('node:test');
const assert = require('node:assert/strict');

const F = require('./fixtures/plan-states.js');
const I18n = require('../src/core/i18n.js');
const { P, Fit, CREATED, STD, makeState, runOf, screening, addDays, between, monday, weekday } = require('./fixtures/plan-sim.js');
const clone = v => JSON.parse(JSON.stringify(v));
const sum = list => list.reduce((s, x) => s + x, 0);

const assess = (st, today) => Fit.assess({ runs: st.runs, profile: st.profile, training: st.training, today });
function mat(st, today, extra) {
  return P.materialize(Object.assign({ plan: st.training.plan, assessment: assess(st, today), runs: st.runs, training: st.training, profile: st.profile,
    recoveryLogs: st.recoveryLogs, plannedWorkouts: [], today, locale: 'cs' }, extra || {}));
}
function props(st, today) {
  return P.proposals({ assessment: assess(st, today), training: st.training, runs: st.runs, plan: st.training.plan, today, recoveryLogs: st.recoveryLogs, materialized: mat(st, today), profile: st.profile });
}
const days = m => (m.pre ? m.pre.days : []).concat(...m.weeks.map(w => w.days));
const sessions = m => days(m).filter(d => d.session).map(d => d.session);
/** Runs every planned session from..to, materializing each Monday. */
function follow(st, o, from, to, change) {
  for (let d = from; d <= to; d = addDays(monday(d), 7)) {
    const end = [addDays(monday(d), 6), to].sort()[0];
    for (const x of days(mat(st, d))) {
      if (!x.session || x.date < d || x.date > end) continue;
      const runs = change ? change(x.session, x.date) : runOf(x.session, x.date, o);
      if (runs) st.runs.push(...runs);
    }
  }
  return st;
}
const log = (date, extra) => Object.assign({ date, sleepHours: 7, fatigue: 3, soreness: 2, note: '', readiness: 4, ill: false, pain: false, restingHr: null }, extra);
const BAD = { pain: true, fatigue: 10, soreness: 10, readiness: 1 };

// ---------------------------------------------------------------- critical

test('C1: 35 days off in a marathon plan: no half marathon, no volume jump, gradual return; the race warns', () => {
  const o = { t5: 1500, km: 45, longest: 20, days: [1, 3, 5, 6], goal: 'marathon', raceDate: '2027-04-25' };
  const st = makeState(o);
  follow(st, o, '2026-12-07', '2027-01-31');
  const before = Math.max(...mat(st, '2027-01-31').weeks.slice(4, 8).map(w => w.doneKm));
  const m = mat(st, '2027-03-08');
  const k = m.currentWeek;
  assert.equal(m.weeks[k].ladder, 'restartBase');
  assert.ok(m.weeks[k].targetKm <= 0.4 * before + 0.5, m.weeks[k].targetKm + ' of ' + before);
  assert.equal(sessions(m).filter(s => s.type === 'tuneUp' && s.date >= '2027-03-08').length, 0);
  assert.ok(m.events.includes('raceAtRisk'));
  assert.ok(m.weeks[m.weeks.length - 1].days.find(d => d.date === '2027-04-25').session.reasons.some(r => r.code === 'raceNotReady'));
  // the state holds on every later day (it used to vanish on Wednesday: 61 km)
  for (let d = '2027-03-08'; d <= '2027-03-21'; d = addDays(d, 1)) {
    const x = mat(st, d), w = x.weeks[x.currentWeek];
    assert.ok(w.targetKm <= 0.5 * before, d + ': ' + w.targetKm);
    assert.equal(w.days.filter(y => y.session && y.date >= d && ['quality', 'race', 'test'].includes(P.SESSION_TYPES[y.session.type].family)).length, 0, d);
    if (x.today) st.runs.push(...runOf(x.today, d, o));
  }
  assert.deepEqual(m.meta.breaks.map(b => [b.days, b.ladder, b.returnDate]), [[35, 'restartBase', '2027-03-08']]);
});

test('C2: one 3 km week, a zero week, skipped Saturdays and 15 % short runs do not collapse the plan', () => {
  const st = makeState(STD);
  follow(st, STD, '2026-12-07', '2027-01-10');
  const zero = mat(st, '2027-01-18').weeks[6].targetKm;
  st.runs.push({ id: 'sick', source: 'manual', date: '2027-01-15', type: 'easy', distance: 3, movingSeconds: 1200, effort: 3, note: '', feel: 'asPlanned', completion: 'full' });
  const jog = mat(st, '2027-01-18').weeks[6].targetKm;
  assert.ok(jog >= zero, 'one short jog is never punished more than nothing: ' + jog + ' / ' + zero);
  assert.ok(jog >= 0.6 * 48 && jog <= 0.8 * 50, String(jog));
  const next = mat(st, '2027-01-18').weeks.filter(w => w.kind === 'build' && w.index > 6).slice(0, 3).map(w => w.targetKm);
  assert.ok(next[1] >= 0.85 * 50, 'recovered: ' + next);
});

test('C3: red readiness postpones tests and tune-ups; the goal race only warns and is never shortened or moved', () => {
  const o = { t5: 1500, anchor: false, km: 30, longest: 10, days: [1, 3, 5, 6], goal: '10k', raceDate: '2027-02-21' };
  const st = makeState(o);
  const d0 = st.training.plan.test.sessionId.slice(5);
  st.recoveryLogs.push(log(d0, BAD));
  const m = mat(st, d0);
  assert.equal(sessions(m).some(s => s.date === d0 && s.type === 'timeTrial'), false);
  assert.ok(m.test.postponed && m.test.date > addDays(d0, 2) && m.events.includes('testPostponed'));
  assert.equal(days(m).find(d => d.date === d0).note.code, 'testPostponed');
  // tune-up day
  const st2 = makeState(STD);
  const tu = sessions(mat(st2, addDays(CREATED, 1))).find(s => s.type === 'tuneUp');
  follow(st2, STD, '2026-12-07', addDays(tu.date, -1));
  st2.recoveryLogs.push(log(tu.date, BAD));
  const t2 = mat(st2, tu.date).today;
  assert.equal(t2.type, 'easy');
  assert.equal(t2.softened.from, 'tuneUp');
  assert.ok(t2.reasons.some(r => r.code === 'tuneUpPostponed') && t2.plannedMinutes <= 30);
  assert.deepEqual(t2.readinessChoices, ['easy', 'rest']);
  // yesterday's illness is enough to leave the tune-up out; low readiness alone is not
  const st3 = makeState(STD);
  follow(st3, STD, '2026-12-07', addDays(tu.date, -1));
  st3.recoveryLogs.push(log(addDays(tu.date, -1), { ill: true }));
  assert.equal(mat(st3, tu.date).today.type, 'easy');
  st3.recoveryLogs = [log(tu.date, { readiness: 2 })];
  assert.equal(mat(st3, tu.date).today.type, 'tuneUp');
  // the goal race
  const st4 = makeState(STD);
  follow(st4, STD, '2026-12-07', addDays(STD.raceDate, -1));
  st4.recoveryLogs.push(log(STD.raceDate, BAD));
  const race = mat(st4, STD.raceDate).today;
  assert.equal(race.type, 'race');
  assert.equal(race.readiness.level, 'red');
  assert.deepEqual(race.readinessChoices, []);
  assert.ok(race.reasons.some(r => r.code === 'raceRed'));
  assert.deepEqual(P.readinessChoices(race, { level: 'yellow', reasons: [] }), []);
  assert.deepEqual(P.readinessChoices(sessions(mat(st4, '2026-12-08')).find(s => s.key && s.type !== 'race'), { level: 'yellow', reasons: [] }), ['shorten', 'move']);
});

test('C4: pain 9 on yesterday\'s stopped run makes today a rest day (red), also the next two days', () => {
  const st = makeState(STD);
  follow(st, STD, '2026-12-07', '2026-12-09');
  Object.assign(st.runs[st.runs.length - 1], { completion: 'stopped', pain: { area: 'knee', level: 9 }, date: '2026-12-09' });
  const m = mat(st, '2026-12-10');
  assert.equal(m.today, null);
  assert.equal(m.readiness.level, 'red');
  assert.ok(m.readiness.reasons.includes('runPain'));
  assert.equal(sessions(m).filter(s => s.date >= '2026-12-10' && s.date <= '2026-12-12').length, 0);
});

test('C5: raceUnsafe carries what the setup needs: weeks, reachable and needed km, an earliest date and shorter goals', () => {
  const g = makeState({ t5: 1800, km: 10, longest: 5, days: [1, 3, 6], goal: 'marathon', raceDate: '2026-12-27' }).gen;
  assert.deepEqual(g.errors.map(e => e.code), ['raceUnsafe']);
  const p = g.errors[0].params;
  assert.deepEqual([p.weeks, p.neededWeeks, p.raceKm, p.neededKm], [3, 11, 42.2, 19]);
  assert.equal(p.reachableKm, 5);
  assert.ok(p.alternatives.includes('5k') && p.alternatives[p.alternatives.length - 1] === 'fitness');
  assert.equal(weekday(p.earliestRaceDate), 6);
  assert.match(I18n.t('planner.error.raceUnsafe', p, 'cs'), /42.2 km/);
  // the bridge text names the real number of weeks and only appears when there is a bridge
  const ok = makeState({ t5: 1800, km: 22, longest: 12, days: [1, 3, 6], goal: 'marathon', raceDate: '2027-05-30' }).gen;
  const bridge = ok.warnings.find(w => w.code === 'bridge');
  assert.equal(bridge.params.weeks, ok.plan.weeks.filter(w => w.phase === 'bridge').length);
  assert.ok(ok.warnings.every(w => !/8/.test(I18n.t('planner.warning.' + w.code, w.code === 'bridge' ? {} : w.params, 'cs'))), 'no fixed "8 weeks" text');
  // a low-base plan keeps the novice rules whatever its phases are (minor)
  const low = makeState({ t5: 1800, km: 15, longest: 8, days: [1, 3, 6], goal: 'half', raceDate: '2027-03-07' });
  assert.equal(low.gen.ok, true, JSON.stringify(low.gen.errors));
  assert.equal(low.training.plan.inputs.lowBase, true);
  low.training.plan.weeks.forEach(w => { if (w.phase === 'bridge') w.phase = 'base'; });
  assert.equal(mat(low, addDays(CREATED, 1)).meta.novice, true);
  // one running day is not enough for walk-to-run
  assert.equal(makeState({ level: 'beginner', km: 0, days: [6], goal: '5k' }).gen.errors[0].code, 'beginnerDays');
});

test('C6: after a break walk-to-run steps back by its length and goes on from there', () => {
  const o = { level: 'beginner', km: 0, days: [0, 2, 5], goal: '5k', raceDate: '2027-04-25' };
  const st = makeState(o);
  st.runs.push({ id: 'talk', source: 'manual', date: '2026-12-05', type: 'easy', distance: 2, movingSeconds: 1200, effort: 3, note: '', planSessionId: st.training.plan.test.sessionId, completion: 'full' });
  follow(st, o, '2026-12-07', '2026-12-20');                         // NHS weeks 1-2 done: step 6
  assert.equal(mat(st, '2026-12-21').walk.step, 6);
  const stepOn = (today) => { const s = sessions(mat(st, today)).find(x => x.date >= today && x.type === 'runWalk'); return s.params.week * 3 + s.params.run; };
  assert.equal(stepOn('2026-12-21'), 6, 'no break: NHS week 3');
  assert.equal(stepOn('2026-12-28'), 3, '8 days: one week back');
  assert.equal(stepOn('2027-01-04'), 0, '15 days: two weeks back');
  const m = mat(st, '2027-01-11');
  assert.ok(sessions(m).filter(s => s.date >= '2027-01-11' && s.date <= '2027-03-07').every(s => s.type === 'runWalk' || s.type === 'race'), 'never a long run before walk-to-run is done');
  assert.ok(m.events.includes('walkStepBack'));
  // 2 days a week: 14 weeks, every one of the 27 sessions in order
  const two = makeState(Object.assign({}, o, { days: [2, 6], raceDate: '2027-06-27' }));
  const steps = sessions(mat(two, addDays(CREATED, 1))).filter(s => s.type === 'runWalk').map(s => s.params.week * 3 + s.params.run);
  for (let i = 1; i < steps.length; i++) assert.ok(steps[i] <= steps[i - 1] + 1, steps.join());
  assert.equal(P.walkWeeks([2, 6]), 14);
  assert.equal(two.training.plan.weeks.filter(w => w.phase === 'walkToRun').length, 14);
});

test('C7: an undone test gives up after two reschedules, never on or within 10 days of the race', () => {
  const o = { t5: 1500, anchor: false, km: 30, longest: 11, days: [1, 3, 5, 6], goal: '10k', raceDate: '2027-02-14' };
  const st = makeState(o);
  follow(st, o, '2026-12-07', '2027-02-11', s => (s.type === 'timeTrial' ? null : runOf(s, s.date, o)));
  const m = mat(st, '2027-02-12');
  assert.deepEqual([m.status, m.test.state, m.test.date], ['active', 'givenUp', null]);
  assert.equal(days(m).find(d => d.date === '2027-02-14').session.type, 'race');
  assert.ok(m.events.includes('testGivenUp'));
  // logged without planSessionId (Strava) and a day early: recognised, with the initial proposal
  const early = makeState(o);
  early.training.plan.test.sessionId = 'plan-2026-12-06';
  early.runs.push({ id: 'imp', source: 'strava', date: '2026-12-05', type: 'test5k', distance: 5.02, movingSeconds: 1500, effort: 10, note: '', allOut: true });
  const me = mat(early, '2026-12-06');
  assert.deepEqual([me.test.state, me.test.runId, me.test.date], ['needsConfirm', 'imp', '2026-12-05']);
  assert.equal(sessions(me).some(s => s.type === 'timeTrial' && s.date >= '2026-12-06'), false);
  const p = props(early, '2026-12-06').find(x => x.kind === 'initial');
  assert.equal(p.toScore, 38.31);
  assert.deepEqual(p.action, { type: 'acceptFitness', score: 38.31, runIds: ['imp'], fromMeters: 5000, weeklyKm: p.action.weeklyKm });
  early.training.fitness.push({ at: '2026-12-06', score: 38.31, source: 'initial', runIds: ['imp'], fromScore: null });
  assert.deepEqual([mat(early, '2026-12-07').status, mat(early, '2026-12-07').test.state], ['active', 'done']);
  // unusable tests make no proposal (minor: 8.7 km with the warm-up, stopped, jogged, 5 km in 250 s)
  for (const [bad, problem] of [[{ distance: 8.7, movingSeconds: 2900 }, 'distance'], [{ distance: 3, movingSeconds: 900, completion: 'stopped' }, 'stopped'], [{ distance: 5, movingSeconds: 250 }, 'implausible'], [{ distance: 5, movingSeconds: 1500, allOut: false }, 'notAllOut']]) {
    const x = makeState(o);
    x.runs.push(Object.assign({ id: 'bad', source: 'manual', date: x.training.plan.test.sessionId.slice(5), type: 'test5k', effort: 10, note: '', planSessionId: x.training.plan.test.sessionId }, bad));
    const today = addDays(x.training.plan.test.sessionId.slice(5), 1);
    assert.equal(mat(x, today).test.problem, problem);
    assert.equal(props(x, today).some(y => y.kind === 'initial'), false, problem);
  }
});

// ---------------------------------------------------------------- major

test('M1 / M8: the 5 km all-out test and the tune-up race fit what the runner has run', () => {
  for (const [km, longest, kind] of [[6, 3, 'talkTest'], [10, 4, 'talkTest'], [15, 6, 'timeTrial'], [25, 9, 'timeTrial']]) {
    const st = makeState({ t5: 1800, anchor: false, km, longest, days: [1, 3, 6], goal: '5k', raceDate: '2027-02-14' });
    assert.equal(st.training.plan.test.kind, kind, km + ' km');
    const s = sessions(mat(st, addDays(CREATED, 1))).find(x => P.SESSION_TYPES[x.type].family === 'test');
    assert.ok(kind === 'talkTest' || s.plannedKm <= 1.3 * longest + 0.05, s.plannedKm + ' vs ' + longest);
    assert.equal(st.gen.warnings.some(w => w.code === 'testTooLong'), kind === 'talkTest');
  }
  const st = makeState({ t5: 1500, km: 30, longest: 12, days: [1, 3, 5, 6], goal: 'marathon', raceDate: '2027-04-18' });
  const m = mat(st, addDays(CREATED, 1));
  const tu = sessions(m).find(s => s.type === 'tuneUp');
  const before = Math.max(...sessions(m).filter(s => s.date < tu.date && s.date >= addDays(tu.date, -30)).map(s => s.plannedKm));
  assert.ok(tu.plannedKm <= 1.2 * before + 0.05, tu.plannedKm + ' vs ' + before);
  const n = P.PARAMS.tuneUpLimits.easyDaysAfter[tu.params.meters];
  assert.ok(n >= 5);
  assert.equal(sessions(m).some(s => P.SESSION_TYPES[s.type].family === 'quality' && s.date > tu.date && between(tu.date, s.date) <= n), false);
});

test('M2 / M3: a re-test after a break stays planned on later days and never falls within 14 days of a race', () => {
  for (const [goal, raceDate] of [['half', '2027-03-28'], ['5k', '2027-02-07'], ['10k', '2027-02-06']]) for (const back of [12, 13, 14]) {
    const o = { t5: 1500, km: 40, longest: 16, days: [1, 3, 5, 6], goal, raceDate };
    const st = makeState(o);
    follow(st, o, '2026-12-07', addDays(raceDate, -back - 16));
    const today = addDays(raceDate, -back);
    assert.equal(sessions(mat(st, today)).some(s => s.type === 'timeTrial' && s.date >= today), false, goal + ' ' + back);
  }
  const o = Object.assign({}, STD, { raceDate: '2027-05-30' });
  const st = makeState(o);
  follow(st, o, '2026-12-07', '2027-01-24');
  const at = d => sessions(mat(st, d)).filter(s => s.type === 'timeTrial' && s.date >= d).map(s => s.date);
  const planned = at('2027-02-12');                                   // Friday, 18 days off
  assert.equal(planned.length, 1);
  assert.ok(between('2027-02-12', planned[0]) >= 10);
  const targets = [];
  for (let d = '2027-02-12'; d <= planned[0]; d = addDays(d, 1)) {
    const m = mat(st, d);
    assert.deepEqual(sessions(m).filter(s => s.type === 'timeTrial' && s.date >= d).map(s => s.date), planned, 'still planned on ' + d);
    if (weekday(d) === 0 || d === '2027-02-12') targets.push(m.weeks[m.currentWeek].targetKm);
    if (m.today) st.runs.push(...runOf(m.today, d, o));
  }
  const build = targets.filter((x, i) => i === 0 || x >= targets[i - 1]);
  assert.ok(Math.min(...targets) >= 0.55 * targets[0], 'no collapse after a return in mid-week: ' + targets);
  assert.ok(build.length >= 2, targets.join());
});

test('M4 / M5: the taper follows the km really run; a Monday race has its taper and no long run before it', () => {
  const st = makeState(STD);
  follow(st, STD, '2026-12-07', '2027-02-07');
  follow(st, STD, '2027-02-08', '2027-03-21', (s, d) => (weekday(d) === 6 ? runOf(s, d, STD, 6 / s.plannedKm) : weekday(d) === 3 ? runOf(s, d, STD, 4 / s.plannedKm) : null));
  const m = mat(st, '2027-03-22');
  const done = m.weeks.slice(-6, -1).map(w => w.doneKm);
  for (const w of m.weeks.slice(-2)) assert.ok(w.targetKm <= 1.1 * Math.max(...done) + 0.5, w.kind + ' ' + w.targetKm + ' after ' + done);
  for (const [goal, raceDate] of [['10k', '2027-02-15'], ['marathon', '2027-04-12'], ['half', '2027-03-29']]) {
    const x = makeState({ t5: 1500, km: 50, longest: 18, days: [1, 3, 5, 6], goal, raceDate });
    const mm = mat(x, addDays(CREATED, 1));
    const eve = sessions(mm).find(s => s.date === addDays(raceDate, -1));
    assert.ok(!eve || eve.plannedMinutes <= 25, goal + ' eve ' + (eve && eve.workout.name));
    assert.equal(sessions(mm).some(s => s.date < raceDate && between(s.date, raceDate) <= 6 && P.SESSION_TYPES[s.type].family === 'long'), false);
    const n = mm.weeks.length, peak = Math.max(...mm.weeks.map(w => w.targetKm));
    assert.ok(mm.weeks[n - 2].targetKm <= 0.65 * peak, goal + ' ' + mm.weeks[n - 2].targetKm + ' of ' + peak);
  }
});

test('M6: what the health answers still allow (no all-out, no I / R / hills / sprints; easy only for the serious ones)', () => {
  const day = (yes, extra) => Object.assign({ safety: { screening: screening(yes) } }, extra);
  assert.equal(P.intensityLevel(day(null).safety, CREATED), 'full');
  for (const yes of [0, 1, 2, 4, 5, 6]) assert.equal(P.intensityLevel(day(yes).safety, CREATED), 'easy', String(yes));
  assert.equal(P.intensityLevel(day(3).safety, CREATED), 'moderate');
  assert.equal(P.intensityLevel(null, CREATED), 'moderate', 'not answered');
  assert.equal(P.intensityLevel(day(null).safety, '2027-12-03'), 'moderate', 'expired');
  assert.equal(P.intensityLevel(day(0).safety, '2028-12-03'), 'easy', 'a serious "yes" does not expire into harder running');
  assert.deepEqual(P.screeningYes(day(3).safety), ['boneJoint']);
  for (const yes of [0, 3]) {
    const o = Object.assign({}, STD, { goal: '10k', raceDate: '2027-02-21', days: [1, 2, 3, 5, 6], yes });
    const st = makeState(o);
    const types = new Set(sessions(mat(st, addDays(CREATED, 1))).map(s => s.type));
    for (const t of ['hillSprints', 'timeTrial', 'tuneUp', 'intervals', 'reps', 'hills', 'fartlek', 'tenKPace']) assert.equal(types.has(t), false, yes + ' ' + t);
    if (yes === 0) for (const t of ['tempo', 'cruise', 'subThreshold']) assert.equal(types.has(t), false, 'easy only: ' + t);
    else assert.ok(['tempo', 'cruise', 'subThreshold'].some(t => types.has(t)), Array.from(types).join());
    assert.equal(st.gen.warnings.some(w => w.code === 'intensityLimited'), yes === 0);
  }
  // ui C1: a "yes" after the plan was made swaps the pending test on test day
  const st = makeState(Object.assign({}, STD, { anchor: false }));
  const d0 = st.training.plan.test.sessionId.slice(5);
  assert.equal(sessions(mat(st, d0)).find(s => s.date === d0).type, 'timeTrial');
  st.training.safety.screening = screening(1);
  const m = mat(st, d0);
  assert.equal(m.today.type, 'talkTest');
  assert.deepEqual([m.test.kind, m.test.storedKind], ['talkTest', 'timeTrial']);
  assert.ok(m.today.reasons.some(r => r.code === 'screeningNotCleared'));
  assert.equal(sessions(m).some(s => ['timeTrial', 'tuneUp', 'hillSprints'].includes(s.type)), false);
  // the description of hill sprints no longer asks for an all-out effort
  assert.doesNotMatch(I18n.t('planner.session.hillSprints.purpose', null, 'cs') + I18n.t('planner.session.hillSprints.purpose', null, 'en'), /naplno|all-out/);
});

test('ui C2: a beginner is never offered a 5 km all-out; testAdvice says why', () => {
  const b = makeState({ level: 'beginner', km: 0, days: [0, 2, 5], goal: '5k', raceDate: '2027-04-25' });
  const advice = (st, today) => P.testAdvice({ assessment: assess(st, today), training: st.training, plan: st.training.plan, materialized: mat(st, today), runs: st.runs, recoveryLogs: st.recoveryLogs, today });
  const a = advice(b, addDays(CREATED, 1));
  assert.equal(a.allowed, false);
  assert.ok(a.reasons.includes('beginner') && a.reasons.includes('volume'));
  b.training.safety.screening = null;
  assert.ok(advice(b, addDays(CREATED, 1)).reasons.includes('screening'));
  assert.ok(P.generate({ profile: b.profile, intake: b.training.intake, safety: { screening: null }, runs: [], today: CREATED, assessment: assess(b, CREATED) }).warnings.some(w => w.code === 'screeningMissing'));
  const st = makeState(STD);
  follow(st, STD, '2026-12-07', '2026-12-20');
  assert.deepEqual(advice(st, '2026-12-28').reasons, [], JSON.stringify(advice(st, '2026-12-28')));
  st.recoveryLogs.push(log('2026-12-28', { ill: true }));
  assert.deepEqual(advice(st, '2026-12-28'), { allowed: false, kind: null, reasons: ['readiness'] });
  const st2 = makeState(STD);
  follow(st2, STD, '2026-12-07', '2027-03-21');
  assert.ok(advice(st2, '2027-03-22').reasons.includes('race'));
});

test('M7: an old result never sets the paces: a test, a warning, no initial proposal, no zones', () => {
  const o = { t5: 1140, anchor: false, km: 20, longest: 8, days: [1, 3, 6], goal: '10k', raceDate: '2027-03-14' };
  const st = makeState(o);
  st.runs.push({ id: 'old', source: 'manual', date: addDays(CREATED, -1400), type: 'test5k', distance: 5, movingSeconds: 1140, effort: 10, note: '', allOut: true });
  const gen = s => P.generate({ profile: s.profile, intake: s.training.intake, safety: s.training.safety, runs: s.runs, today: CREATED, assessment: assess(s, CREATED) });
  const g = gen(st);
  assert.ok(g.plan.test && g.plan.test.kind === 'timeTrial' && g.warnings.some(w => w.code === 'scoreOld'));
  st.training.plan = g.plan;
  assert.equal(props(st, '2026-12-03').some(p => p.kind === 'initial'), false);
  const st2 = makeState(o);
  st2.training.fitness = [{ at: '2024-06-01', score: 53, source: 'test', runIds: [], fromScore: null }];
  st2.training.plan = gen(st2).plan;
  const a = assess(st2, '2026-12-03');
  assert.equal(a.zones, null);
  assert.equal(a.scoreStale, true);
  assert.ok(a.flags.includes('scoreOld'));
  assert.ok(st2.training.plan.test);
  assert.equal(mat(st2, '2026-12-03').status, 'awaitingTest');
});

test('M9: heart-rate peaks outside 120-220, far from the age estimate or from jogged races never set the caps', () => {
  const hr = (max, avg, allOut, birthYear) => {
    const st = makeState(STD);
    Object.assign(st.runs.find(r => r.id === 'tt0'), { maxHeartrate: max, averageHeartrate: avg, allOut });
    st.profile.birthYear = birthYear;
    return assess(st, addDays(CREATED, 1)).hr;
  };
  assert.deepEqual([hr(280, 200, true, 1986).max.source, hr(255, 200, true, 1986).max.source, hr(150, 140, false, 1986).max.source, hr(189, 180, true, 1986).max.bpm], ['tanaka', 'tanaka', 'tanaka', 189]);
  assert.equal(hr(280, 200, true, null) && hr(280, 200, true, null).caps.maxHr, null, 'no age, no usable peak: only the LTHR estimate');
  assert.deepEqual(Fit.hrCaps(280, 200), Fit.hrCaps(null, 200));
  assert.equal(Fit.hrCaps(250, 300), null);
  assert.equal(Fit.hrCaps(180, 190).lthr, null, 'LTHR above HRmax is ignored');
});

test('M10: adjacent days share the volume and the long run stays under its share; validatePlan is clean there', () => {
  for (const d of [[5, 6], [0, 1], [4, 5, 6]]) for (const km of [6, 25, 40]) {
    const st = makeState({ t5: 1500, km, longest: km * 0.45, days: d, goal: 'fitness' });
    const m = mat(st, addDays(CREATED, 1));
    assert.deepEqual(P.validatePlan(m, { runs: st.runs }).violations, [], d + ' ' + km);
    for (const w of m.weeks.filter(x => x.kind === 'build')) {
      const list = w.days.filter(x => x.session).map(x => x.session);
      const long = Math.max(...list.map(s => s.plannedKm));
      assert.ok(long <= (d.length === 2 ? 0.66 : 0.56) * sum(list.map(s => s.plannedKm)) + 0.6, d + ' ' + km + ': ' + list.map(s => s.plannedKm));
    }
  }
});

test('M11: the long run grows in the specific phase, and a short one is said up front', () => {
  for (const [km, longest, min] of [[16, 5.6, 8.9], [20, 7, 9.8], [25, 8.7, 11]]) {
    const st = makeState({ t5: 1800, km, longest, days: [1, 3, 5, 6], goal: 'half', raceDate: '2027-03-21' });
    assert.equal(st.gen.ok, true, JSON.stringify(st.gen.errors));
    const m = mat(st, addDays(CREATED, 1));
    const long = Math.max(...sessions(m).filter(s => P.SESSION_TYPES[s.type].family === 'long').map(s => s.plannedKm));
    assert.ok(long >= min, km + ': ' + long);
    assert.equal(st.gen.warnings.some(w => w.code === 'longShort'), long < 0.62 * 21.0975 || st.gen.warnings.some(w => w.code === 'longShort'));
  }
  const mar = makeState({ t5: 1800, km: 30, longest: 15, days: [1, 3, 5, 6], goal: 'marathon', raceDate: '2027-04-18' });
  const long = Math.max(...sessions(mat(mar, addDays(CREATED, 1))).filter(s => P.SESSION_TYPES[s.type].family === 'long').map(s => s.plannedKm));
  assert.ok(long >= 19.5, 'was 16.4 km: ' + long);
  assert.ok(mar.gen.warnings.some(w => w.code === 'longShort' && w.params.km > 19));
});

test('M12: the preview of a proposal equals the accepted paces; volume, trend and revert never change them by themselves', () => {
  const st = makeState(Object.assign({}, STD, { anchor: false, goal: 'marathon', raceDate: '2027-05-30', longest: 21.1 }));
  st.runs.push({ id: 'hm', source: 'manual', date: '2026-11-29', type: 'race', distance: 21.1, movingSeconds: 7200, effort: 10, note: '', allOut: true });
  st.training.plan = P.generate({ profile: st.profile, intake: st.training.intake, safety: st.training.safety, runs: st.runs, today: CREATED, assessment: assess(st, CREATED) }).plan;
  const p = props(st, CREATED)[0];
  assert.equal(p.kind, 'initial');
  assert.equal(p.action.fromMeters, 21097.5);
  st.training.fitness = [{ at: CREATED, score: p.toScore, source: 'initial', runIds: ['hm'], fromScore: null }];
  const z = assess(st, CREATED).zones;
  for (const k of ['tenK', 'half', 'marathon', 'threshold']) assert.ok(Math.abs(z[k] - p.zonesAfter[k]) < 1e-9, k);
  // stored basis wins; without it the basis is derived as of the acceptance date
  const basis = e => Fit.paceBasis({ fitness: [e], runs: st.runs, intake: st.training.intake });
  assert.deepEqual(basis({ at: CREATED, score: 40, source: 'race', runIds: ['hm'], fromMeters: 10000, weeklyKm: 33 }), { fromMeters: 10000, weeklyKm: 33 });
  assert.equal(basis({ at: CREATED, score: 40, source: 'race', runIds: ['hm'] }).fromMeters, 21097.5);
  // much more (or less) running later does not move them, nor does a trend entry whose quality run snaps to 10 km
  const o = Object.assign({}, STD, { raceDate: '2027-05-30' });
  const v = makeState(o);
  const z0 = assess(v, '2026-12-10').zones;
  v.runs.push({ id: 'q1', source: 'manual', date: '2026-12-08', type: 'tempo', distance: 9.9, movingSeconds: 3600, effort: 6, note: '', planSessionId: 'plan-2026-12-08' });
  for (let i = 0; i < 60; i++) v.runs.push({ id: 'x' + i, source: 'manual', date: addDays('2026-12-09', i), type: 'easy', distance: 15, movingSeconds: 6000, effort: 3, note: '' });
  v.training.fitness.push({ at: '2026-12-09', score: v.training.fitness[0].score, source: 'trend', runIds: ['q1'], fromScore: v.training.fitness[0].score });
  const z1 = assess(v, '2027-02-05').zones;
  for (const k of ['tenK', 'half', 'marathon', 'threshold']) assert.ok(Math.abs(z1[k] - z0[k]) < 1e-9, k);
  v.training.fitness.push({ at: '2027-01-10', score: 45, source: 'race', runIds: ['q1'], fromScore: null }, { at: '2027-01-12', score: v.training.fitness[0].score, source: 'revert', runIds: [], fromScore: 45 });
  assert.ok(Math.abs(assess(v, '2027-02-05').zones.marathon - z0.marathon) < 1e-9, 'revert restores the old paces exactly');
});

test('M13 (training): races and tests are never displaced; a move next to a tune-up or race is refused', () => {
  const o = { t5: 1320, km: 45, longest: 14, days: [1, 3, 5, 6], goal: '10k', raceDate: '2027-02-21' };
  const st = makeState(o);
  st.training.overrides.push({ date: '2027-02-16', kind: 'move', to: '2027-02-21', at: CREATED });
  const m = mat(st, addDays(CREATED, 1));
  assert.equal(days(m).find(d => d.date === '2027-02-21').session.type, 'race');
  const from = days(m).find(d => d.date === '2027-02-16');
  assert.deepEqual([from.note.code, from.note.params.reason], ['moveRefused', 'race']);
  assert.ok(from.session, 'the session stays where it was');
  const tu = sessions(m).find(s => s.type === 'tuneUp');
  const q = sessions(m).find(s => s.key && s.date >= monday(tu.date) && s.date < tu.date);
  st.training.overrides = [{ date: q.date, kind: 'move', to: addDays(tu.date, -1), at: CREATED }];
  const m2 = mat(st, addDays(CREATED, 1));
  assert.equal(sessions(m2).some(s => s.date === addDays(tu.date, -1) && s.key), false);
  assert.equal(days(m2).find(d => d.date === q.date).note.params.reason, 'tuneUp');
  assert.deepEqual(P.validatePlan(m2, { runs: st.runs }).violations, []);
  // data minor 2: overrides made for an earlier plan do not touch this one
  st.training.overrides = [{ date: q.date, kind: 'skip', at: addDays(CREATED, -20) }];
  assert.ok(days(mat(st, addDays(CREATED, 1))).find(d => d.date === q.date).session);
});

test('minors: zones stay ordered outside the validated range; 1-5 km weeks; race-week sizes; stable realign key', () => {
  for (const score of [28, 34, 45, 60]) for (const km of [0, 10, 60, 120, 200]) for (const fromMeters of [5000, 21097.5]) {
    const z = Fit.zones(score, { weeklyKm: km, fromMeters });
    assert.ok(z.tenK <= z.fifteenK + 1e-9 && z.fifteenK <= z.half + 1e-9 && z.half <= z.marathon + 1e-9, [score, km, fromMeters].join());
    assert.ok(z.threshold >= z.tenK - 1e-9);
    if (z.half <= z.easy.slow) assert.ok(z.marathon <= z.easy.slow + 1e-9, 'MP not slower than easy');
  }
  const st = makeState({ t5: 1500, km: 25, longest: 9, days: [1, 3, 5, 6], goal: '10k', raceDate: '2027-02-21' });
  const m = mat(st, addDays(CREATED, 1));
  for (const s of m.weeks[m.weeks.length - 1].days.filter(d => d.session && d.session.type !== 'race').map(d => d.session)) assert.ok(s.plannedMinutes <= 60, s.workout.name);
  // very slow runner without predictions: marathon long runs by time
  const slow = makeState({ t5: 2300, km: 40, longest: 17, days: [1, 3, 5, 6], goal: 'marathon', raceDate: '2027-08-29' });
  if (slow.gen.ok) assert.equal(mat(slow, addDays(CREATED, 1)).meta.marathonSlow, true);
  // half + singles: no easyShare violation (planCheck on 2027-02-22)
  const g = Object.assign({}, STD, { raceDate: '2027-04-11' });
  for (const km of [25, 30, 40, 55]) {
    const s = makeState(Object.assign({}, g, { km, longest: km * 0.36 }));
    s.training.plan.inputs.weeklyHours = '5to8'; s.training.plan.inputs.singles = true;
    assert.deepEqual(P.validatePlan(mat(s, addDays(CREATED, 1)), { runs: s.runs }).violations, [], String(km));
  }
});

// ---------------------------------------------------------------- plan proposals with real actions (ui M5)

test('ui M5: the re-test proposal schedules a test without regenerating, and does not come back', () => {
  const o = Object.assign({}, STD, { raceDate: '2027-05-30' });
  const st = makeState(o);
  follow(st, o, '2026-12-07', '2027-01-24');
  const p = props(st, '2027-02-12').find(x => x.kind === 'retest');
  assert.equal(p.key, 'retest:2027-01-24');
  assert.deepEqual([p.action.type, p.action.kind], ['scheduleTest', 'timeTrial']);
  assert.ok(p.action.options.length >= 2);
  const date = p.action.options[p.action.options.length - 1].date;
  const bad = P.applyProposal({ plan: st.training.plan, proposal: p, date: '2027-02-12', today: '2027-02-12' });
  assert.deepEqual([bad.ok, bad.error], [false, 'dateInvalid']);
  const r = P.applyProposal({ plan: st.training.plan, proposal: p, date, today: '2027-02-12' });
  assert.equal(r.ok, true);
  assert.deepEqual([r.plan.id, r.plan.startDate, r.plan.weeks.length], [st.training.plan.id, st.training.plan.startDate, st.training.plan.weeks.length]);
  assert.deepEqual(r.plan.test, { kind: 'timeTrial', sessionId: 'plan-' + date, purpose: 'retest', setAt: '2027-02-12', key: p.key });
  assert.deepEqual(st.training.plan.test, null, 'the input is not changed');
  st.training.plan = r.plan;
  const m = mat(st, '2027-02-12');
  assert.equal(m.status, 'active', 'a re-test never blocks the plan');
  assert.deepEqual(sessions(m).filter(s => s.type === 'timeTrial' && s.date >= '2027-02-12').map(s => s.date), [date]);
  assert.equal(props(st, '2027-02-12').some(x => x.kind === 'retest'), false, 'no loop');
  // run it: the proposal is a normal pace proposal
  st.runs.push({ id: 'rt', source: 'manual', date, type: 'test5k', distance: 5, movingSeconds: 1560, effort: 10, note: '', allOut: true, planSessionId: 'plan-' + date });
  const after = props(st, addDays(date, 1));
  assert.ok(after.some(x => x.kind === 'anchorDown' || x.kind === 'anchorUp'), after.map(x => x.kind).join());
  assert.equal(after.some(x => x.kind === 'initial' || x.kind === 'retest'), false);
  // declined: no automatic test either
  const st2 = makeState(o);
  follow(st2, o, '2026-12-07', '2027-01-24');
  st2.training.dismissed.push({ key: 'retest:2027-01-24', at: '2027-02-12' });
  assert.equal(sessions(mat(st2, '2027-02-12')).some(s => s.type === 'timeTrial' && s.date >= '2027-02-12'), false);
  // a plan that started with a talk test offers the 5 km test once the runner runs far enough
  const small = makeState({ t5: 1800, anchor: false, km: 12, longest: 4.5, days: [1, 3, 6], goal: 'fitness' });
  assert.equal(small.training.plan.test.kind, 'talkTest');
  follow(small, { t5: 1800 }, addDays(CREATED, 1), '2026-12-20');
  assert.equal(props(small, '2026-12-21').some(x => x.kind === 'retest'), false);
  for (const d of ['2026-12-22', '2026-12-24', '2026-12-27', '2026-12-29', '2026-12-31', '2027-01-03']) small.runs.push({ id: 'b' + d, source: 'manual', date: d, type: 'easy', distance: 7, movingSeconds: 3000, effort: 3, note: '' });
  const v = props(small, '2027-01-04').find(x => x.kind === 'retest');
  assert.ok(v && v.reason === 'volumeReady' && v.action.type === 'scheduleTest', JSON.stringify(props(small, '2027-01-04').map(x => [x.kind, x.reason])));
});

test('ui M5: realign has a computed result and a stable key; accepting it ends the streak', () => {
  const st = makeState(STD);
  follow(st, STD, '2026-12-07', '2026-12-20');
  follow(st, STD, '2026-12-21', '2026-12-27', () => null);
  const keys = ['2026-12-28', '2026-12-29', '2026-12-30'].map(d => props(st, d).find(p => p.kind === 'realign').key);
  assert.deepEqual(keys, Array(3).fill(keys[0]), 'the key does not change every day');
  const p = props(st, '2026-12-28').find(x => x.kind === 'realign');
  assert.equal(p.action.type, 'realign');
  assert.ok(p.action.summary.weeksChanged > 0);
  assert.ok(p.action.summary.toPeakKm <= p.action.summary.fromPeakKm);
  const r = P.applyProposal({ plan: st.training.plan, proposal: p, today: '2026-12-28' });
  st.training.plan = r.plan;
  assert.equal(r.plan.realignedAt, '2026-12-28');
  assert.deepEqual(r.plan.weeks.slice(0, 4), makeState(STD).training.plan.weeks.slice(0, 4), 'past weeks stay');
  assert.ok(r.plan.weeks.every((w, i) => w.plannedKm <= makeState(STD).training.plan.weeks[i].plannedKm));
  assert.equal(props(st, '2026-12-29').some(x => x.kind === 'realign'), false);
  assert.equal(mat(st, '2026-12-29').adaptation.realign, false);
  assert.deepEqual(P.validatePlan(mat(st, '2026-12-29'), { runs: st.runs }).violations, []);
});

test('ui M5: the dose increase offers one more run or 10 % volume, and waits six weeks before it returns', () => {
  const o = Object.assign({}, STD, { raceDate: '2027-06-13' });
  const st = makeState(o);
  follow(st, o, '2026-12-07', '2027-01-24');
  const p = props(st, '2027-01-25').find(x => x.kind === 'doseIncrease');
  assert.ok(p, props(st, '2027-01-25').map(x => x.kind).join());
  assert.deepEqual(p.action.options.map(x => x.id), ['addRun', 'addVolume']);
  const vol = P.applyProposal({ plan: st.training.plan, proposal: p, option: 'addVolume', today: '2027-01-25' });
  const run = P.applyProposal({ plan: st.training.plan, proposal: p, option: 'addRun', today: '2027-01-25' });
  assert.equal(P.applyProposal({ plan: st.training.plan, proposal: p, option: 'x', today: '2027-01-25' }).error, 'optionInvalid');
  assert.deepEqual(run.plan.inputs.days, [0, 1, 3, 5, 6].filter(d => d !== p.action.options[0].day).concat([p.action.options[0].day]).sort().filter((d, i, l) => l.indexOf(d) === i));
  assert.equal(run.plan.inputs.days.length, 5);
  assert.ok(vol.plan.weeks[9].plannedKm > st.training.plan.weeks[9].plannedKm);
  for (const plan of [vol.plan, run.plan]) {
    const x = Object.assign({}, st, { training: Object.assign({}, st.training, { plan }) });
    const m = mat(x, '2027-01-25');
    assert.deepEqual(P.validatePlan(m, { runs: st.runs }).violations, []);
    assert.ok(m.weeks[m.currentWeek + 1].targetKm <= 1.1 * m.weeks[m.currentWeek].targetKm + 0.5 || m.weeks[m.currentWeek].kind !== 'build');
    assert.equal(props(x, '2027-02-01').some(y => y.kind === 'doseIncrease'), false, 'cool-down');
  }
});

test('ui M9: moveTargets names the safe days, the discouraged ones and why', () => {
  const st = makeState(STD);
  const m = mat(st, '2026-12-08');
  const thu = days(m).find(d => d.date === '2026-12-10');
  assert.equal(thu.session.key, true);
  const t = P.moveTargets({ materialized: m, date: '2026-12-10' });
  const of = (list, d) => (list.find(x => x.date === d) || {}).reasons;
  assert.deepEqual(of(t.discouraged, '2026-12-09'), ['keySpacing'], 'the day after Tuesday\'s fartlek');
  assert.ok(of(t.discouraged, '2026-12-13').includes('hasSession'));
  assert.deepEqual(of(t.blocked, '2026-12-07'), ['past']);
  assert.equal(t.best, t.allowed[0] ? t.allowed[0].date : null);
  assert.equal(of(t.allowed, '2026-12-11') !== undefined, true, JSON.stringify(t.allowed));
  assert.equal(t.best, '2026-12-11');
  // an allowed day keeps the session as it is; a discouraged one (keySpacing) would turn it into an easy run
  const move = to => { st.training.overrides = [{ date: '2026-12-10', kind: 'move', to, at: '2026-12-08' }]; return days(mat(st, '2026-12-08')).find(d => d.date === to).session; };
  assert.equal(move('2026-12-11').type, thu.session.type);
  assert.equal(move('2026-12-09').type, 'easy');
  st.training.overrides = [];
  // the race cannot be moved, and nothing can be moved onto it
  const race = P.moveTargets({ materialized: m, date: STD.raceDate });
  assert.deepEqual([race.allowed, race.discouraged, race.blocked, race.best], [[], [], [], null]);
  const eve = days(m).filter(d => d.session && d.session.key && d.date >= addDays(STD.raceDate, -6) && d.date < STD.raceDate)[0];
  assert.deepEqual(of(P.moveTargets({ materialized: mat(st, addDays(eve.date, -1)), date: eve.date }).blocked, STD.raceDate), ['race']);
  assert.deepEqual(P.moveTargets({ materialized: m, date: '2026-12-09' }).session, null);
});

test('ui M10 / M11: the race session carries its target and strategy; after the race the plan is finished and asks for the result', () => {
  const st = makeState(STD);
  follow(st, STD, '2026-12-07', addDays(STD.raceDate, -1));
  const m = mat(st, STD.raceDate);
  assert.equal(m.today.type, 'race');
  assert.ok(m.today.race.targetSeconds > 6000 && m.today.race.targetPace > 250);
  assert.ok(m.today.race.strategy.pacing.text.length > 10 && m.today.race.strategy.fuel.text);
  assert.match(m.today.race.text, /Podle aktuální kondice/);
  assert.equal(m.status, 'active');
  for (const d of [1, 2, 60]) {
    const x = mat(st, addDays(STD.raceDate, d));
    assert.equal(x.status, 'finished', String(d));
    assert.deepEqual([x.finish.askResult, x.finish.result, x.finish.daysSince, x.finish.over], [true, null, d, true]);
    assert.deepEqual([x.adaptation.missedStreak, x.adaptation.realign], [0, false]);
    assert.ok(x.events.includes('raceResultMissing') && !x.events.includes('realign'));
    assert.deepEqual(props(st, addDays(STD.raceDate, d)), []);
  }
  st.runs.push({ id: 'race', source: 'manual', date: STD.raceDate, type: 'race', distance: 21.1, movingSeconds: 7300, effort: 10, note: '', allOut: true });
  const done = mat(st, addDays(STD.raceDate, 1));
  assert.deepEqual([done.finish.askResult, done.finish.result], [false, { runId: 'race', seconds: 7300 }]);
  assert.ok(done.events.includes('raceResultLogged'));
  assert.equal(done.finish.nextPlanFrom, addDays(STD.raceDate, 10));
});

test('ui M13 / M14 / M15: week count of rolling plans, talk-test plans leave the waiting state, one reason per week', () => {
  const o = { t5: 1800, km: 25, longest: 9, days: [0, 2, 5], goal: 'fitness' };
  const st = makeState(o);
  follow(st, o, '2026-12-07', '2027-03-28');
  assert.deepEqual(mat(st, '2027-03-10').progress, { week: 14, of: null, rolling: true, block: 4, blockWeek: 2 });
  assert.deepEqual(mat(makeState(STD), '2026-12-15').progress, { week: 2, of: 16, rolling: false, block: null, blockWeek: null });
  // talk test (health answers not cleared): the logged run ends the wait, linked or not
  for (const linked of [true, false]) {
    const t = makeState(Object.assign({}, STD, { yes: 3, anchor: false }));
    const d0 = t.training.plan.test.sessionId.slice(5);
    assert.deepEqual([mat(t, d0).status, mat(t, d0).test.state, mat(t, d0).pacing], ['awaitingTest', 'pending', 'effort']);
    t.runs.push({ id: 'talk', source: 'manual', date: d0, type: 'easy', distance: 3, movingSeconds: 1250, effort: 3, note: '', planSessionId: linked ? t.training.plan.test.sessionId : null });
    const m = mat(t, addDays(d0, 1));
    assert.deepEqual([m.status, m.test.state, m.events.includes('awaitingTest')], ['active', 'done', false]);
  }
  const VOLUME = ['volumeFollows', 'volumeHold', 'lightWeek', 'rebuild', 'novice', 'repeatWeek', 'restartBase', 'recoveryWeek', 'taper', 'raceWeek', 'fitsDays', 'stepBack'];
  const st2 = makeState(STD);
  follow(st2, STD, '2026-12-07', '2027-01-10');
  for (const d of ['2027-01-11', '2027-01-18', '2027-01-25', '2027-02-08', '2027-03-08']) for (const w of mat(st2, d).weeks) {
    assert.ok(w.reasons.filter(r => VOLUME.includes(r.code)).length <= 1, d + ' week ' + (w.index + 1) + ': ' + w.reasons.map(r => r.code));
    for (const r of w.reasons) {
      if (r.params && 'target' in r.params) assert.ok(r.params.target >= 1 && r.params.target === w.targetKm, JSON.stringify(r) + ' / ' + w.targetKm);
      const text = I18n.t('planner.reason.' + r.code, r.params, 'cs');
      assert.doesNotMatch(text, /\{|planner\.|Cíl 0/, text);
    }
  }
});

// ---------------------------------------------------------------- data review

test('data M1: matchRaceResult prefers the linked run, then the race day, and ignores earlier races while the race is ahead', () => {
  const entry = { raceDate: '2027-04-11', meters: 10000, seconds: 3000 };
  const run = (id, date, extra) => Object.assign({ id, date, type: 'race', distance: 10, movingSeconds: 3100, effort: 10 }, extra);
  const early = run('early', '2027-04-08'), real = run('real', '2027-04-11', { movingSeconds: 2950 }), late = run('late', '2027-04-13');
  assert.equal(P.matchRaceResult(entry, [early, real, late]).runId, 'real');
  assert.equal(P.matchRaceResult(entry, [early, late]).runId, 'late', 'closest to the race day');
  assert.equal(P.matchRaceResult(entry, [early], { today: '2027-04-09' }), null, 'the race is still ahead');
  assert.equal(P.matchRaceResult(entry, [early], { today: '2027-04-13' }).runId, 'early');
  assert.equal(P.matchRaceResult(entry, [real, run('linked', '2027-04-12', { planSessionId: 'plan-2027-04-11' })]).runId, 'linked');
  assert.equal(P.matchRaceResult(entry, []), null, 'a deleted run gives null');
});

test('data minor 7: a stored plan with a missing or odd race distance never throws', () => {
  for (const meters of [null, 150, 3000, 300000]) {
    const st = makeState(STD);
    st.training.plan = clone(st.training.plan);
    st.training.plan.goal.meters = meters;
    const m = mat(st, '2026-12-08');
    assert.ok(m && m.events.includes('goalInvalid'), String(meters));
    assert.equal(m.meta.goalKey, 'half');
    assert.equal(days(m).find(d => d.date === STD.raceDate).session.type, 'race');
  }
});

test('texts: plurals, no masculine forms, no unexplained jargon in the planner strings', () => {
  assert.equal(I18n.t('planner.warning.planShort', { weeks: 2, n: 2 }, 'cs'), 'Do závodu zbývají jen 2 týdny, plán je kratší než obvykle.');
  assert.equal(I18n.t('planner.warning.planShort', { weeks: 5, n: 5 }, 'cs'), 'Do závodu zbývá jen 5 týdnů, plán je kratší než obvykle.');
  assert.equal(I18n.t('planner.warning.planLong', { weeks: 22, n: 22 }, 'cs'), 'Do závodu zbývá 22 týdnů, plán je delší než obvykle.');
  for (const key of I18n.keys('planner')) {
    const cs = I18n.t(key, { n: 5 }, 'cs');
    assert.doesNotMatch(cs, /hlavní motiv|\bmohl\b|nemocný|přesunul|odpočatý|kvalit[ayou]|nováček/i, key + ': ' + cs);
  }
  assert.match(I18n.t('planner.proposal.initial', {}, 'cs'), /skóre kondice .*číslo/);
  assert.ok(I18n.has('planner.term.fitnessScore', 'cs') && I18n.has('planner.term.fitnessScore', 'en'));
  // every code the engine can emit has a text in both languages
  for (const [group, codes] of Object.entries({
    reason: ['volumeFollows', 'volumeHold', 'lightWeek', 'rebuild', 'novice', 'fitsDays', 'repeatWeek', 'restartBase', 'recoveryWeek', 'taper', 'raceWeek', 'longCap', 'longAbsCap', 'longShare', 'afterBreakLong', 'timeBased', 'tuneUp',
      'tuneUpShorter', 'tuneUpTooLong', 'tuneUpPostponed', 'tuneUpDropped', 'afterBreak', 'afterRace', 'beforeRace', 'recentPain', 'retest', 'retestDue', 'retestChosen', 'keySpacing', 'screeningNotCleared', 'qualityReduced', 'easyShare',
      'testRescheduled', 'testPostponed', 'testTooLong', 'moveRefused', 'moved', 'skipped', 'rest', 'displaced', 'booked', 'override', 'postRace', 'graduated', 'stepBack', 'notCompleted', 'raceRed', 'raceNotReady', 'softenedEasy', 'softenedShorten', 'softenedMove', 'intensityLimited'],
    'readiness.reason': ['ill', 'pain', 'fatigue', 'soreness', 'restingHr', 'lowReadiness', 'efficiency', 'runPain', 'runPainMild', 'recentIll', 'recentPain'],
    error: ['noToday', 'noDays', 'raceDatePast', 'raceTooSoon', 'raceTooFar', 'raceUnsafe', 'beginnerDays'],
    warning: ['planShort', 'planLong', 'planExtended', 'bridge', 'longShort', 'adjacentDays', 'testTooLong', 'screeningMissing', 'intensityLimited', 'scoreOld', 'raceDateProposed', 'customDistance', 'weekly16', 'weekly30', 'long90', 'continuous30', 'addThirdDay', 'screeningNotCleared', 'effortBased', 'qualityReduced', 'testGap', 'testDateIgnored'],
    event: ['awaitingTest', 'testRescheduled', 'testPostponed', 'testGivenUp', 'testUnusable', 'repeatWeek', 'restartBase', 'retestScheduled', 'realign', 'finished', 'postRace', 'screeningExpired', 'tuneUpDropped', 'raceResultMissing', 'raceResultLogged', 'raceAtRisk', 'walkStepBack', 'goalInvalid', 'scoreOld', 'moveRefused'],
    proposal: ['initial', 'anchorUp', 'anchorDown', 'trendUp', 'retest', 'volumeReady', 'scoreOld', 'testGivenUp', 'graduated', 'doseIncrease', 'realign', 'addRun', 'addVolume', 'schedule', 'realignResult', 'accept', 'decline']
  })) for (const code of codes) for (const l of ['cs', 'en']) assert.ok(I18n.has('planner.' + group + '.' + code, l), group + '.' + code + ' ' + l);
});

test('C6: logging today\'s walk-to-run session moves on to the next step at once; a moved session keeps the order', () => {
  const o = { level: 'beginner', km: 0, days: [0, 2, 5], goal: '5k', raceDate: '2027-04-25' };
  const st = makeState(o);
  st.training.plan.test = null;
  const steps = today => sessions(mat(st, today)).filter(s => s.type === 'runWalk' && s.date > today).slice(0, 3).map(s => s.params.week * 3 + s.params.run);
  assert.deepEqual(steps('2026-12-07'), [1, 2, 3]);
  st.runs.push(...runOf(sessions(mat(st, '2026-12-07')).find(s => s.date === '2026-12-07'), '2026-12-07', o));
  assert.deepEqual(steps('2026-12-07'), [1, 2, 3], 'the same day, after logging it');
  assert.deepEqual(steps('2026-12-08'), [1, 2, 3]);
  st.training.overrides.push({ date: '2026-12-09', kind: 'move', to: '2026-12-10', at: '2026-12-08' });
  assert.deepEqual(steps('2026-12-08'), [1, 2, 3]);
  st.training.overrides.push({ date: '2026-12-09', kind: 'skip', at: '2026-12-08' });
  assert.deepEqual(steps('2026-12-08'), [1, 2, 3], 'a skipped step is done next time');
  // red day: an easier step, and it does not count
  st.recoveryLogs.push(log('2026-12-12', BAD));
  const red = mat(st, '2026-12-12').today;
  assert.equal(red.type, 'runWalk');
  assert.equal(red.readiness.level, 'red');
});
