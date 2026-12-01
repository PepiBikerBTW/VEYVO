// VEYVO 0.6 plan engine: imperfect-runner simulations, part 3 of 3 (the harness and its invariants: tests/fixtures/plan-sim.js,
// docs/plan-engine.md §14). Three files so that node --test runs them in parallel.
const test = require('node:test');
const assert = require('node:assert/strict');
const { P, Fit, CREATED, STD, live, runOf, makeState, follow, rng, weekly, screening, addDays, between, monday, weekday } = require('./fixtures/plan-sim.js');
const label2 = (...x) => JSON.stringify(x);

test('sim: adjacent running days share the volume (Sat+Sun, Mon+Tue, Fri-Sun)', () => {
  for (const days of [[5, 6], [0, 1], [4, 5, 6]]) for (const goal of days.length === 2 && days[0] === 5 ? ['half', '10k'] : ['half']) {
    const o = { t5: 1500, km: 30, longest: 13, days, goal, raceDate: '2027-03-28' };
    const st = makeState(o);
    assert.equal(st.gen.ok, true, JSON.stringify(st.gen.errors));
    assert.equal(st.gen.warnings.some(w => w.code === 'adjacentDays'), days.length === 2, String(days));
    live('adjacent ' + days + ' ' + goal, o, follow, { keep: true, until: '2027-02-21' }).trace.forEach(t => {
      if (t.kind !== 'build' || weekday(t.today) !== 0 || !t.longKm) return;
      const w = t.m.weeks[t.k];
      const share = days.length === 2 ? 0.65 : 0.55;
      assert.ok(t.longKm <= share * w.targetKm + 0.2, 'long share ' + t.longKm + ' of ' + w.targetKm);
    });
  }
});

test('sim: 3-10 km a week runners: no jumps, no all-out 5 km before they run that far, and the plan does grow', () => {
  for (const km of [3, 6, 8, 10]) for (const days of km === 6 ? [[1, 3, 6], [1, 3, 5, 6]] : [[1, 3, 6]]) {
    const o = { t5: 1800, anchor: false, km, longest: Math.max(1.5, km * 0.4), days, goal: 'fitness' };
    const st = makeState(o);
    assert.equal(st.training.plan.test.kind, 'talkTest', km + ' km/week: no 5 km all-out test');
    const r = live(km + ' km ' + days.length, o, follow, { until: '2027-03-21' });
    const w = weekly(r.trace).filter(x => x.kind === 'build');
    assert.ok(w[w.length - 1].target >= 1.2 * km, 'grows: ' + w.map(x => x.target));
  }
  // one 4 km week, then perfect compliance (the reviewer's freeze)
  const r = live('4 km week', { t5: 1800, km: 30, longest: 10, days: [1, 3, 6], goal: 'fitness' }, ctx => {
    if (ctx.today >= '2026-12-21' && ctx.today <= '2026-12-27') return ctx.today === '2026-12-23' ? [{ id: 'z', source: 'manual', date: ctx.today, type: 'easy', distance: 4, movingSeconds: 1800, effort: 3, note: '' }] : null;
    return follow(ctx);
  }, { until: '2027-02-28' });
  assert.ok(Math.max(...weekly(r.trace).filter(x => x.k >= 5 && x.k <= 9).map(x => x.target)) >= 28, weekly(r.trace).map(x => x.target).join());
});

test('sim: beginners - Couch to 5K never skips ahead (breaks, skipped runs, 2 and 3 days, stopped runs)', () => {
  const base = { level: 'beginner', km: 0, days: [0, 2, 5], goal: '5k', raceDate: '2027-04-25' };
  const done = live('beginner', base, follow);
  assert.ok(done.mem.walkDone >= 26, 'graduates: ' + done.mem.walkDone);
  for (const days of [9, 40]) live('beginner break ' + days, Object.assign({}, base, { raceDate: '2027-06-27' }), ctx => (ctx.today >= '2026-12-21' && ctx.today < addDays('2026-12-21', days) ? null : follow(ctx)), { until: days === 9 ? '2027-03-28' : '2027-02-28' });
  for (const days of [[2, 6], [5, 6]]) live('beginner ' + days, Object.assign({}, base, { days, raceDate: '2027-06-27' }), follow, { until: days.length === 2 ? '2027-03-28' : '2027-02-14' });
  const random = rng(21);
  live('beginner skips', Object.assign({}, base, { raceDate: '2027-07-25' }), ctx => {
    if (!ctx.s) return null;
    const x = random();
    if (x < 0.2) return null;
    if (x < 0.3 && ctx.s.type === 'runWalk') return runOf(ctx.s, ctx.today, ctx.o, 0.4, { completion: 'stopped' });
    return follow(ctx);
  });
  // half marathon beginner
  live('beginner half', Object.assign({}, base, { goal: 'half', raceDate: '2027-10-17', days: [1, 3, 6], km: 5 }), follow, { until: '2027-03-07' });
});

test('sim: screening yes before and after creation - every pending all-out session is swapped', () => {
  for (const yes of [0, 3, 6]) {
    const o = Object.assign({}, STD, { yes, anchor: yes === 0 ? false : undefined }, yes === 3 ? {} : { goal: '10k', raceDate: '2027-02-21' });      // (a serious yes: no half marathon plan)
    const r = live('yes ' + yes, o, follow, { until: yes === 0 ? undefined : '2027-02-07' });
    assert.equal(r.st.runs.some(x => x.type === 'test5k' && x.id !== 'tt0'), false);
  }
  // created cleared, "yes" on the morning of the test / mid-plan
  for (const [when, yes] of [['2026-12-04', 1], ['2027-01-20', 3], ['2027-01-20', 1]]) {
    live('yes later ' + when, Object.assign({}, STD, { anchor: false }), follow, { until: addDays(when, 21), onDay: ({ st, today }) => { if (today === when) st.training.safety = { screening: Object.assign(screening(yes), { at: today }), firstMarathonAdvice: null }; } });
  }
});

test('sim: early-week races, moved sessions onto race, tune-up and test days', () => {
  for (const rd of ['2027-02-15', '2027-02-20']) live('race on ' + rd, { t5: 1320, km: 45, longest: 14, days: [1, 3, 5, 6], goal: '10k', raceDate: rd }, follow);
  live('marathon Monday', { t5: 1500, km: 50, longest: 18, days: [1, 3, 5, 6], goal: 'marathon', raceDate: '2027-04-12' }, follow);
  const random = rng(99);
  live('moves', { t5: 1320, km: 45, longest: 14, days: [1, 3, 5, 6], goal: '10k', raceDate: '2027-02-21' }, follow, {
    onDay: ({ st, today }) => { if (random() < 0.25) st.training.overrides.push({ date: addDays(today, Math.floor(random() * 5)), kind: random() < 0.7 ? 'move' : 'easy', to: addDays(today, 1 + Math.floor(random() * 6)), at: today }); st.training.overrides = st.training.overrides.filter(x => x.kind !== 'move' || x.to !== x.date); }
  });
});

test('sim: age and heart-rate outliers never break the plan or raise the easy cap', () => {
  for (const [max, avg, allOut, birthYear] of [[280, 200, true, 1986], [255, 200, true, 1986], [100, 90, true, 1986], [150, 140, false, 1986], [300, 299, true, null], [60, 59, true, null], [190, 182, true, 1906], [190, 182, true, 1986]]) {
    const st = makeState(STD);
    const run = st.runs.find(r => r.id === 'tt0');
    Object.assign(run, { maxHeartrate: max, averageHeartrate: avg, allOut });
    st.profile.birthYear = birthYear;
    const a = Fit.assess({ runs: st.runs, profile: st.profile, training: st.training, today: addDays(CREATED, 1) });
    const m = P.materialize({ plan: st.training.plan, assessment: a, runs: st.runs, training: st.training, profile: st.profile, recoveryLogs: [], plannedWorkouts: [], today: addDays(CREATED, 1), locale: 'cs' });
    assert.ok(m, [max, avg].join());
    const caps = a.hr && a.hr.caps;
    if (caps && caps.easyMax !== null) assert.ok(caps.easyMax >= 90 && caps.easyMax <= 176, max + ' -> ' + caps.easyMax);
    if (max === 280 || max === 255 || max === 100 || allOut === false) assert.equal(a.hr.max.source, 'tanaka', String(max));
    assert.equal(P.validatePlan(m, { runs: st.runs }).ok, true);
  }
});
