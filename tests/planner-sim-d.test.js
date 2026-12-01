// VEYVO 0.6 plan engine: messy-runner simulations (docs/plan-engine.md §14.16, the oracles of the second review:
// tests/fixtures/messy-sim.js). Every run lives a few seeds of every kind of runner; a big randomized run by hand:
//   VEYVO_SIM_SEEDS=200 node --test tests/planner-sim-d.test.js            (seeds 100000.., 150 days each)
//   VEYVO_SIM_FROM=5000 VEYVO_SIM_SEEDS=200 VEYVO_SIM_DAYS=150 ...         (another range)
const test = require('node:test');
const assert = require('node:assert/strict');
const { simulate, Log, PERSONAS } = require('./fixtures/messy-sim.js');

const none = log => {
  const list = log.list('blocker');
  assert.equal(list.length, 0, list.map(x => x.code + ' (' + x.n + ' x, ' + x.seeds + ' seeds): ' + JSON.stringify(x.ex[0])).join('\n'));
};

for (const name of Array.from(new Set(PERSONAS))) {
  test('messy sim: ' + name + ' - no blocker in what the runner is told to do', () => {
    const log = new Log();
    let seed = 400 + 97 * PERSONAS.indexOf(name), guard = 0;
    // seeds whose plan is refused cost nothing: the next one takes their place
    while (log.runners < 1 && guard++ < 25) simulate(seed++, { maxDays: 70, persona: name, fast: true }, log);
    assert.ok(log.days >= 60, name + ': ' + log.days + ' days');
    none(log);
    const alarms = log.list('soft').filter(x => x.code.indexOf('validatePlan') === 0);
    assert.deepEqual(alarms, [], 'validatePlan has no false alarms');
  });
}
test('messy sim: plans made right after a layoff, a race or a light return (the histories of B1 and M2)', () => {
  const log = new Log();
  for (const hist of ['breakBefore', 'returning', 'raced', 'spike']) { let seed = 7000, n = log.runners, guard = 0; while (log.runners < n + 1 && guard++ < 25) simulate(seed++, { maxDays: 30, hist, persona: 'perfect', fast: true }, log); }
  none(log);
});
test('messy sim: a moved test whose run syncs late is never followed by an automatic one within two weeks', () => {
  const log = new Log();
  simulate(310000375, { maxDays: 150 }, log);
  none(log);
});

const SEEDS = Number(process.env.VEYVO_SIM_SEEDS) || 0;
test('messy sim: the big randomized run (VEYVO_SIM_SEEDS)', { skip: !SEEDS && 'set VEYVO_SIM_SEEDS=<seeds> to run it' }, t => {
  const from = Number(process.env.VEYVO_SIM_FROM) || 100000, log = new Log();
  for (let seed = from; seed < from + SEEDS; seed++) simulate(seed, { maxDays: Number(process.env.VEYVO_SIM_DAYS) || 150 }, log);
  t.diagnostic(JSON.stringify({ days: log.days, plans: log.plans, runners: log.runners, refused: log.refused, soft: log.list('soft').map(x => [x.code, x.n, x.seeds]) }));
  none(log);
});
