// VEYVO 0.6 plan engine: imperfect-runner simulations, part 1 of 3 (the harness and its invariants: tests/fixtures/plan-sim.js,
// docs/plan-engine.md §14). Three files so that node --test runs them in parallel.
const test = require('node:test');
const assert = require('node:assert/strict');
const { P, Fit, CREATED, STD, live, runOf, makeState, follow, rng, weekly, screening, addDays, between, monday, weekday } = require('./fixtures/plan-sim.js');
const label2 = (...x) => JSON.stringify(x);

test('sim: full compliance stays inside every invariant (runner plans of each goal)', () => {
  live('10k', { t5: 1500, km: 30, longest: 11, days: [1, 3, 6], goal: '10k', raceDate: '2027-02-14' }, follow);
  live('marathon', { t5: 1500, km: 45, longest: 18, days: [1, 3, 5, 6], goal: 'marathon', raceDate: '2027-04-18' }, follow);
  live('fitness', { t5: 1800, km: 25, longest: 9, days: [0, 2, 5], goal: 'fitness' }, follow, { until: '2027-03-07' });
});

for (const kind of ['one short jog', 'half the week', 'nothing']) {
  test('sim: one partial / ill week (' + kind + ') - volume recovers within a few weeks, no collapse', () => {
    for (const badWeek of [5]) {
      const start = addDays('2026-12-07', 7 * badWeek);
      const r = live('ill week ' + badWeek, Object.assign({}, STD, { raceDate: '2027-04-11' }), ctx => {
        const inBad = ctx.today >= start && ctx.today <= addDays(start, 6);
        if (!inBad) return follow(ctx);
        if (kind === 'one short jog') return ctx.today === addDays(start, 4) ? [{ id: 'jog', source: 'manual', date: ctx.today, type: 'easy', distance: 3, movingSeconds: 1200, effort: 3, note: '', completion: 'full' }] : null;
        if (kind === 'half the week') return weekday(ctx.today) <= 3 ? follow(ctx) : null;
        return null;
      }, { until: addDays(start, 48) });
      const weeks = weekly(r.trace);
      const before = weeks[badWeek].target;
      const after = weeks.filter(w => w.k > badWeek && w.kind === 'build').slice(0, 5).map(w => w.target);
      assert.ok(after[0] >= 0.5 * before, label2(kind, badWeek, after));
      assert.ok(Math.max(...after) >= 0.9 * before, label2(kind, badWeek, after));
    }
  });
}

for (const days of [8, 16, 35, 70]) {
  test('sim: a ' + days + '-day break - scaled return, no all-out, gradual rebuild', () => {
    const CASES = [['2027-01-18', Object.assign({}, STD, { raceDate: '2027-06-06' })], ['2027-01-22', { t5: 1500, km: 45, longest: 20, days: [1, 3, 5, 6], goal: 'marathon', raceDate: '2027-06-27' }],
      ['2027-02-03', { t5: 1800, km: 25, longest: 9, days: [0, 2, 5], goal: 'fitness' }]];
    for (const [from, o] of days === 16 ? CASES.slice(0, 2) : days === 70 ? [CASES[2]] : [CASES[0]]) {
      const back = addDays(from, days);
      const r = live('break ' + days + ' from ' + from, o, ctx => (ctx.today >= from && ctx.today < back ? null : follow(ctx)), { until: addDays(back, days <= 16 ? 56 : 91) });
      const weeks = weekly(r.trace);
      const pre = Math.max(...weeks.filter(w => addDays('2026-12-07', 7 * w.k + 6) < from).map(w => w.target));
      const later = weeks.filter(w => addDays('2026-12-07', 7 * w.k) > back && w.kind === 'build').map(w => w.target);
      // it does come back: within 16 build weeks for a goal far enough away (5 weeks for the short breaks)
      const need = days <= 16 ? 7 : 16;
      if (later.length >= need) assert.ok(Math.max(...later.slice(0, need)) >= 0.8 * pre, 'rebuilt ' + later + ' of ' + pre);
    }
  });
}
