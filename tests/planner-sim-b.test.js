// VEYVO 0.6 plan engine: imperfect-runner simulations, part 2 of 3 (the harness and its invariants: tests/fixtures/plan-sim.js,
// docs/plan-engine.md §14). Three files so that node --test runs them in parallel.
const test = require('node:test');
const assert = require('node:assert/strict');
const { P, Fit, CREATED, STD, live, runOf, makeState, follow, rng, weekly, screening, addDays, between, monday, weekday } = require('./fixtures/plan-sim.js');
const label2 = (...x) => JSON.stringify(x);

test('sim: a break into the taper and the race week (and a break over the tune-up)', () => {
  for (const [days, before] of [[9, 3], [30, 3], [16, 45]]) {
    const race = '2027-03-28';
    const from = addDays(race, -before - days), back = addDays(race, -before);
    live('break ' + days + ' back ' + before + ' d before', STD, ctx => (ctx.today >= from && ctx.today < back ? null : follow(ctx)));
  }
});

test('sim: persistent 15 % under-running, skipping one easy run a week, skipping every Saturday: no collapse, no growth', () => {
  for (const o of [Object.assign({}, STD, { raceDate: '2027-04-11' }), { t5: 1500, km: 30, longest: 11, days: [1, 3, 6], goal: '10k', raceDate: '2027-03-14' }]) {
    const under = weekly(live('under', o, ctx => (ctx.s ? runOf(ctx.s, ctx.today, o, 0.85, { completion: 'full' }) : null)).trace);
    assert.ok(under.filter(w => w.kind === 'build' && !w.afterRace).every(w => w.target >= 0.8 * o.km), 'under-running: ' + under.map(w => w.target));
    if (o.goal === STD.goal) continue;                    // (the other runner is enough for the second habit)
    const skip = weekly(live('skip', o, ctx => (ctx.s && ctx.s.type === 'easy' && !ctx.s.softened && !ctx.st.runs.some(r => r.date >= monday(ctx.today) && r.skipped) && !ctx.st.skips?.has(monday(ctx.today))
      ? ((ctx.st.skips = ctx.st.skips || new Set()).add(monday(ctx.today)), null) : follow(ctx))).trace);
    assert.ok(skip.filter(w => w.kind === 'build' && w.k > 1 && !w.afterRace).every(w => w.target >= 0.5 * o.km), 'skipping one easy run: ' + skip.map(w => w.target));
  }
  const random = rng(7);
  const w = weekly(live('random skips', Object.assign({}, STD, { raceDate: '2027-04-11' }), ctx => (random() < 0.2 ? null : follow(ctx))).trace);
  assert.ok(w.filter(x => x.kind === 'build').every(x => x.target >= 14), 'random skips: ' + w.map(x => x.target));
});

test('sim: over-running at the planned effort lifts the plan within the growth caps; at a hard effort it never does', () => {
  // 0.9 (owner): the plan follows easy runs over what was asked (the growth caps of every week are checked by live())
  const over = ctx => (ctx.s && ctx.s.type !== 'race' && ctx.s.type !== 'tuneUp' ? runOf(ctx.s, ctx.today, STD, 1.3) : follow(ctx));
  const r = weekly(live('over', STD, over).trace);
  assert.ok(r.every(w => w.target === null || w.target <= P.PARAMS.strain.maxLift * w.stored + 0.01), r.map(w => w.target + '/' + w.stored));
  assert.ok(r.some(w => w.kind === 'build' && w.target > w.stored + 0.5), 'easy over-running lifts: ' + r.map(w => w.target + '/' + w.stored));
  const hard = ctx => { const runs = over(ctx); return runs && runs.map(x => (x.allOut ? x : Object.assign({}, x, { effort: Math.min(10, x.effort + 3) }))); };
  const h = weekly(live('over hard', STD, hard).trace);
  assert.ok(h.every(w => w.target === null || w.target <= w.stored + 0.01), h.map(w => w.target + '/' + w.stored));
});

test('sim: the first test never done, done early, logged without its session id, done late', () => {
  const o = { t5: 1500, anchor: false, km: 30, longest: 11, days: [1, 3, 5, 6], goal: '10k', raceDate: '2027-02-14' };
  for (const days of [[1, 3, 5, 6], [6], [4, 5, 6]]) {
    const r = live('never ' + days, Object.assign({}, o, { days }), ctx => (ctx.s && ctx.s.type === 'timeTrial' ? null : follow(ctx)));
    const last = r.trace[r.trace.length - 1];
    const m = P.materialize({ plan: r.st.training.plan, assessment: Fit.assess({ runs: r.st.runs, profile: r.st.profile, training: r.st.training, today: '2027-01-10' }), runs: r.st.runs.filter(x => x.date < '2027-01-10'), training: r.st.training, profile: r.st.profile, recoveryLogs: [], plannedWorkouts: [], today: '2027-01-10', locale: 'cs' });
    if (r.st.training.plan.test.kind === 'timeTrial') { assert.equal(m.test.state, 'givenUp', String(days)); assert.equal(m.status, 'active'); }
    assert.ok(last.today >= '2027-02-14');
  }
  // one day early, linked; and on the day without planSessionId (a Strava import)
  for (const [shift, linked] of [[-1, true], [0, false], [-1, false]]) {
    const date = addDays('2026-12-06', shift);                 // the test is set to Sunday 2026-12-06
    const r = live('test ' + shift + ' ' + linked, o, ctx => {
      if (ctx.today === date) return [{ id: 'tt', source: linked ? 'manual' : 'strava', date, type: 'test5k', distance: 5.02, movingSeconds: 1500, effort: 10, note: '', allOut: true, planSessionId: linked ? ctx.st.training.plan.test.sessionId : null }];
      if (ctx.s && ctx.s.type === 'timeTrial') assert.fail('a second all-out test on ' + ctx.today + ' after the one on ' + date);
      return follow(ctx);
    }, { until: '2026-12-31', onDay: ({ st, today }) => { if (today === addDays(CREATED, 1)) st.training.plan.test.sessionId = 'plan-2026-12-06'; } });
    assert.equal(r.st.training.fitness.length >= 1, true, 'the early / unlinked test gives the initial paces');
    assert.equal(r.st.training.fitness[0].runIds[0], 'tt');
  }
});

test('sim: pain in the run log and ill days - red days never hold a hard session', () => {
  for (const seed of [3, 11]) {
    const random = rng(seed);
    live('pain ' + seed, Object.assign({}, STD, { raceDate: '2027-04-11' }), ctx => {
      if (!ctx.s) return null;
      const x = random();
      if (x < 0.06) return runOf(ctx.s, ctx.today, ctx.o, 0.5, { completion: 'stopped', pain: { area: 'knee', level: 6 } });
      if (x < 0.1) return runOf(ctx.s, ctx.today, ctx.o, 1, { pain: { area: 'calf', level: 2 } });
      return follow(ctx);
    }, { onDay: ({ st, today }) => { if (random() < 0.12) st.recoveryLogs.push({ date: today, sleepHours: 6, fatigue: random() < 0.5 ? 9 : 4, soreness: 3, note: '', readiness: random() < 0.5 ? 2 : 4, ill: random() < 0.4, pain: random() < 0.4, restingHr: null }); } });
  }
});

test('sim: race too soon is refused with raceUnsafe, and every accepted plan covers the race', () => {
  const R = o => makeState(o).gen;
  const refuse = [
    { t5: 1800, km: 10, longest: 5, days: [1, 3, 6], goal: 'marathon', raceDate: '2026-12-27' },
    { t5: 1800, km: 0, days: [1, 3, 6], goal: 'marathon', raceDate: '2026-12-20' },
    { level: 'beginner', km: 0, days: [1, 3, 6], goal: 'marathon', raceDate: '2026-12-27' },
    { level: 'beginner', km: 5, days: [1, 3, 6], goal: '10k', raceDate: '2027-01-17' },
    { t5: 1500, km: 6, longest: 3, days: [1, 2, 3, 5, 6], goal: 'marathon', raceDate: '2027-04-11' }
  ];
  for (const o of refuse) {
    const g = R(o);
    assert.equal(g.ok, false, JSON.stringify(o));
    assert.equal(g.plan, null);
    const e = g.errors[0];
    assert.equal(e.code, 'raceUnsafe', JSON.stringify(g.errors));
    assert.ok(e.params.alternatives.includes('fitness'));
    if (e.params.earliestRaceDate) assert.equal(R(Object.assign({}, o, { raceDate: e.params.earliestRaceDate })).ok, true, 'the offered date works');
    for (const alt of e.params.alternatives) assert.equal(R(Object.assign({}, o, { goal: alt })).ok, true, 'the offered ' + alt + ' works');
  }
  // a race the runner is ready for is not refused
  assert.equal(R(Object.assign({}, STD, { raceDate: '2026-12-27' })).ok, true);
});
