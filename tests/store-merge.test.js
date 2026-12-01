// VEYVO 0.7: the three-way merge of the account's backup (VeyvoStore.mergeDigest / mergeThreeWay), and the rule that no
// merge of any kind makes a health answer, illness or pain disappear.
const test = require('node:test');
const assert = require('node:assert/strict');
const Store = require('../src/core/store.js');
const F = require('./fixtures/plan-states.js');

const T = { today: '2026-12-01' };
const clone = x => JSON.parse(JSON.stringify(x));
const run = (id, date, km, o) => Object.assign({ id, source: 'manual', date, startTime: null, type: 'run', distance: km, movingSeconds: Math.round(km * 300), effort: 5, note: '' }, o);
const log = (date, o) => Object.assign({ date, sleepHours: 7, fatigue: 3, soreness: 2, note: '', readiness: null, ill: null, pain: null, restingHr: null }, o);
const no = [false, false, false, false, false, false, false], heart = [true, false, false, false, false, false, false], bone = [false, false, false, true, false, false, false];
const screening = (at, answers) => ({ version: 1, at, answers, cleared: !answers.some(Boolean) });
function start() {
  const s = Store.DEFAULT_STATE();
  s.profile.onboarded = true;
  s.runHistory = [run('m-1', '2026-11-01', 5), run('m-2', '2026-11-05', 8), run('m-3', '2026-11-10', 10)];
  s.recoveryLogs = [log('2026-11-01'), log('2026-11-05')];
  s.plannedWorkouts = [{ date: '2026-12-05', templateId: 'easy' }, { date: '2026-12-07', templateId: 'long' }];
  return Store.migrate(s);
}
const edit = (s, fn) => { const c = clone(s); fn(c); return Store.migrate(c); };
const parsed = (state, nutrition) => Store.parseBackup(Store.exportBackup(state, nutrition || null, {}));
/** base: the common state; o, t: what each side made of it. */
function merge(base, o, t, opts) {
  const x = Object.assign({}, T, opts);
  return Store.mergeThreeWay({ state: o, nutrition: x.oNut || null }, parsed(t, x.tNut), x.noBase ? null : Store.mergeDigest(base, x.baseNut || null), x);
}
const ids = s => s.runHistory.map(r => r.id);
const byId = (s, id) => s.runHistory.find(r => r.id === id);

test('digest: plain JSON without any content, the same on every device', () => {
  const s = edit(start(), c => { c.runHistory[0].note = 'bolí koleno'; c.training.safety.screening = screening('2026-11-20', heart); c.profile.name = 'Pepa'; });
  const d = Store.mergeDigest(s, '{"note":"banán"}');
  const text = JSON.stringify(d);
  for (const word of ['bolí', 'Pepa', 'banán', 'answers', 'distance', 'm-1', '2026-11', '2026-12', 'easy']) assert.equal(text.includes(word), false, word);
  assert.equal(Store.isMergeDigest(JSON.parse(text)), true);
  const shuffled = clone(s);
  shuffled.runHistory = shuffled.runHistory.map(r => Object.fromEntries(Object.entries(r).reverse()));
  assert.deepEqual(Store.mergeDigest(shuffled, { note: 'banán' }), d);
  for (const bad of [null, {}, { v: 2 }, [], 'x', Object.assign({}, d, { runs: null }), Object.assign({}, d, { n: 0 })]) assert.equal(Store.isMergeDigest(bad), false);
});

test('digest: when migrate() writes the same data differently, MERGE_NORM has to be raised', () => {
  // if this fails because the stored form changed: raise MERGE_NORM in src/core/store.js and put the new value here
  const s = Store.migrate(F.halfRunner);
  s.runHistory = s.runHistory.slice(0, 3).map((r, i) => Object.assign({}, r, i ? {} : { pain: { area: 'knee', level: 4 }, completion: 'partial', feel: 'harder' }));
  const full = edit(s, c => { c.recoveryLogs = [log('2026-11-20', { ill: true })]; c.training.safety.screening = screening('2026-11-20', heart); c.training.safety.painClearedAt = '2026-11-21'; c.training.overrides = [{ date: '2026-12-03', kind: 'skip', at: '2026-12-01' }]; });
  const text = JSON.stringify(Store.mergeDigest(full, { a: 1 }));
  let sum = 0;
  for (let i = 0; i < text.length; i++) sum = (sum * 31 + text.charCodeAt(i)) >>> 0;
  assert.deepEqual([Store.MERGE_NORM, sum], [1, 3961120622]);
});

test('runs: what one side changed is taken, deletions too; an edit survives a deletion; nothing is duplicated', () => {
  const b = start();
  const o = edit(b, c => { c.runHistory = c.runHistory.filter(r => r.id !== 'm-1'); c.runHistory.find(r => r.id === 'm-2').note = 'naše'; c.runHistory.push(run('m-o', '2026-11-20', 6)); });
  const t = edit(b, c => { c.runHistory = c.runHistory.filter(r => r.id !== 'm-2'); c.runHistory.find(r => r.id === 'm-3').distance = 11; c.runHistory.push(run('m-t', '2026-11-21', 7)); });
  const r = merge(b, o, t);
  assert.deepEqual(ids(r.state), ['m-2', 'm-3', 'm-o', 'm-t']);
  assert.deepEqual([byId(r.state, 'm-2').note, byId(r.state, 'm-3').distance], ['naše', 11]);
  assert.deepEqual(r.stats, { added: 1, updated: 1, removed: 0, logsRemoved: 0, planLost: false });
  // the other side sees it the same way and then nothing changes any more
  const other = merge(b, t, o);
  assert.deepEqual(ids(other.state), ids(r.state));
  assert.deepEqual(merge(t, r.state, r.state).state, r.state);
  assert.deepEqual(merge(t, t, r.state).state, r.state, 'a device with nothing new takes exactly what is on the server');
  // deleted there, untouched here
  assert.deepEqual(merge(b, b, edit(b, c => { c.runHistory.splice(1, 1); })).stats, { added: 0, updated: 0, removed: 1, logsRemoved: 0, planLost: false });
  // both edited one run: ours, blanks and pain from theirs
  const both = merge(b, edit(b, c => { c.runHistory[0].distance = 5.5; c.runHistory[0].effort = null; }), edit(b, c => { c.runHistory[0].distance = 6; c.runHistory[0].effort = 9; c.runHistory[0].pain = { area: 'knee', level: 6 }; }));
  assert.deepEqual([byId(both.state, 'm-1').distance, byId(both.state, 'm-1').effort, byId(both.state, 'm-1').pain], [5.5, 9, { area: 'knee', level: 6 }]);
  // without a common ancestor: the two-way merge, nothing is deleted
  assert.deepEqual(ids(merge(b, o, t, { noBase: true }).state), ['m-1', 'm-2', 'm-3', 'm-o', 'm-t']);
});

test('runs: one run recorded on both devices, and a run that Strava took over on one of them, stay one record', () => {
  const b = start();
  const twin = merge(b, edit(b, c => c.runHistory.push(run('m-a', '2026-11-25', 5))), edit(b, c => c.runHistory.push(run('m-b', '2026-11-25', 5.05, { note: 'tam' }))));
  assert.deepEqual(ids(twin.state), ['m-1', 'm-2', 'm-3', 'm-a']);
  assert.equal(byId(twin.state, 'm-a').note, 'tam');
  const apart = merge(b, edit(b, c => c.runHistory.push(run('m-a', '2026-11-25', 5, { separate: true }))), edit(b, c => c.runHistory.push(run('m-b', '2026-11-25', 5.05))));
  assert.equal(apart.state.runHistory.length, 5, '"Je to jiný běh"');
  const strava = { id: 'strava-9', source: 'strava', stravaActivityId: '9', date: '2026-11-01', startTime: '08:00', type: 'run', distance: 5.01, movingSeconds: 1502 };
  const taken = Store.importStravaRuns(b, [strava]).state;
  assert.equal(ids(taken).includes('m-1'), false);
  assert.deepEqual(ids(merge(b, b, taken).state).sort(), ids(taken).sort(), 'untouched here');
  const note = edit(b, c => { c.runHistory[0].note = 'moje'; });
  for (const r of [merge(b, note, taken), merge(b, taken, note)]) {
    assert.deepEqual(ids(r.state).filter(i => i === 'm-1' || i === 'strava-9'), ['strava-9'], 'edited here: still one record');
    assert.equal(byId(r.state, 'strava-9').note, 'moje');
  }
  // a deleted Strava run stays deleted and ignored; an edited one comes back and is not ignored
  const del = Store.deleteRun(taken, 'strava-9').state;
  assert.deepEqual([ids(merge(taken, taken, del).state).includes('strava-9'), merge(taken, taken, del).state.ignoredStravaIds], [false, ['9']]);
  const kept = merge(taken, Store.updateRun(taken, 'strava-9', { note: 'x' }, T).state, del).state;
  assert.deepEqual([ids(kept).includes('strava-9'), kept.ignoredStravaIds], [true, []]);
  // deleted here after a fresh import, imported there too
  const back = merge(b, del, taken).state;
  assert.equal(ids(back).includes('strava-9'), false);
});

test('logs, planned sessions, profile, theme, nutrition: each part on its own', () => {
  const b = start();
  const o = edit(b, c => { c.profile.name = 'Pepa'; c.recoveryLogs[0].fatigue = 5; c.plannedWorkouts = c.plannedWorkouts.slice(1); c.theme = 'light'; c.strava.connected = true; });
  const t = edit(b, c => { c.profile.goalDistanceKm = 10; c.profile.targetSeconds = 2700; c.recoveryLogs = c.recoveryLogs.slice(0, 1); c.recoveryLogs.push(log('2026-11-11')); c.plannedWorkouts[1].templateId = 'tempo'; c.language = 'en'; c.health.enabled = true; });
  const r = merge(b, o, t, { baseNut: '{"a":1}', oNut: '{"a":1}', tNut: '{"a":2}' });
  assert.deepEqual([r.state.profile.name, r.state.profile.goalDistanceKm, r.state.profile.targetSeconds], ['Pepa', 10, 2700]);
  assert.deepEqual(r.state.recoveryLogs.map(l => [l.date, l.fatigue]), [['2026-11-01', 5], ['2026-11-11', 3]]);
  assert.deepEqual(r.state.plannedWorkouts, [{ date: '2026-12-07', templateId: 'tempo' }]);
  assert.deepEqual([r.state.theme, r.state.language, r.nutrition], ['light', 'en', { a: 2 }]);
  assert.deepEqual([r.state.strava.connected, r.state.health.enabled], [true, false], 'connections belong to the device');
  // both changed: ours; a goal is one thing (distance, date and time are never mixed)
  const g = merge(b, edit(b, c => { c.profile.goalType = 'fitness'; c.profile.raceDate = null; }), edit(b, c => { c.profile.goalDistanceKm = 42.2; c.profile.raceDate = '2027-04-11'; c.profile.targetSeconds = null; }));
  assert.deepEqual([g.state.profile.goalType, g.state.profile.goalDistanceKm, g.state.profile.raceDate], ['fitness', 5, null]);
  assert.deepEqual(merge(b, edit(b, c => { c.profile.name = 'A'; }), edit(b, c => { c.profile.name = 'B'; }), { baseNut: null, oNut: '{"x":1}', tNut: '{"x":2}' }).nutrition, { x: 1 });
});

test('training: an ended plan stays ended, a new one wins over an old one, two new ones keep the other in the history', () => {
  const b = Store.migrate(F.halfRunner), plan = b.training.plan;
  const ended = Store.archivePlan(b, T).state;
  assert.equal(merge(b, b, ended).state.training.plan, null);
  assert.equal(merge(b, ended, b).state.training.plan, null);
  assert.equal(merge(b, ended, b, { noBase: true }).state.training.plan.id, plan.id, 'the two-way merge cannot know it');
  const n = Store.startPlan(b, F.fitnessGoal.training.plan, T).state;
  const r = merge(b, b, n).state.training;
  assert.deepEqual([r.plan.id, r.history.map(h => h.id)], [n.training.plan.id, n.training.history.map(h => h.id)]);
  const mine = Store.startPlan(b, F.marathonLowVolume.training.plan, T).state;
  const two = merge(b, mine, n).state.training;
  assert.equal(two.plan.id, mine.training.plan.id);
  assert.ok(two.history.some(h => h.id === n.training.plan.id) && two.history.some(h => h.id === plan.id), 'both other plans are in the history');
  assert.equal(two.history.some(h => h.id === two.plan.id), false);
  // accepted paces, declined proposals and day changes of both sides
  let o = Store.acceptFitness(b, { score: 41, source: 'race', runIds: [] }, T).state, t = Store.declineProposal(b, 'anchor:m-1', T).state;
  o = Store.addOverride(o, { date: '2026-12-03', kind: 'skip' }, T).state;
  t = Store.addOverride(t, { date: '2026-12-04', kind: 'easy' }, T).state;
  const m = merge(b, o, t).state.training;
  assert.equal(m.fitness.at(-1).score, 41);
  assert.ok(m.dismissed.some(d => d.key === 'anchor:m-1'));
  assert.deepEqual(m.overrides.filter(x => x.date >= '2026-12-03' && x.date <= '2026-12-04').map(x => x.date).sort(), ['2026-12-03', '2026-12-04']);
  // removed here, untouched there
  const undone = Store.removeOverride(o, '2026-12-03', 'skip').state;
  assert.equal(merge(o, undone, o).state.training.overrides.some(x => x.date === '2026-12-03'), false);
  // atomic: the plan and what belongs to it from one side
  const whole = merge(b, o, n, { atomic: true }).state.training;
  assert.deepEqual([whole.plan.id, whole.fitness], [n.training.plan.id, n.training.fitness]);
});

test('health answers: the newer ones win, on the same day every "yes"; a newer answer of one side is taken', () => {
  const b = start(), set = (at, answers) => edit(b, c => { c.training.safety.screening = answers ? screening(at, answers) : null; });
  const answers = (o, t, opts) => merge(opts && opts.base ? opts.base : b, o, t, opts).state.training.safety.screening;
  for (const noBase of [false, true]) {
    assert.deepEqual(answers(set('2026-11-20', heart), set('2026-11-10', no), { noBase }).answers, heart);
    assert.deepEqual(answers(set('2026-11-10', no), set('2026-11-20', heart), { noBase }).answers, heart, 'a newer yes of the other side, noBase ' + noBase);
    assert.deepEqual(answers(set('2026-11-20', no), set('2026-11-10', heart), { noBase }).answers, no, 'a newer no');
    const tie = answers(set('2026-11-20', heart), set('2026-11-20', bone), { noBase });
    assert.deepEqual([tie.answers, tie.cleared], [[true, false, false, true, false, false, false], false], 'the same day: every yes');
    assert.deepEqual(answers(set('2026-11-20', no), set('2026-11-20', heart), { noBase }).answers, heart);
    assert.deepEqual(answers(set(null, null), set('2026-11-10', heart), { noBase }).answers, heart);
  }
  // one side answered again on the same day, the other one did not: that is the newer answer
  assert.deepEqual(answers(set('2026-11-20', heart), set('2026-11-20', no), { base: set('2026-11-20', heart) }).answers, no);
  assert.deepEqual(answers(set('2026-11-20', no), set('2026-11-20', heart), { base: set('2026-11-20', no) }).answers, heart);
  // a new "yes" of one side counts whatever the dates say: a clock may be a day ahead
  const ahead = set('2026-11-21', no);
  for (const [o, t] of [[ahead, set('2026-11-20', heart)], [set('2026-11-20', heart), ahead]]) assert.deepEqual(answers(o, t, { base: ahead }).answers, heart);
  // an older date never takes a yes back, and neither does a lost record
  assert.deepEqual(answers(set('2026-11-20', heart), set('2026-11-01', no), { base: set('2026-11-20', heart) }).answers, heart);
  assert.deepEqual(answers(set('2026-11-20', heart), set(null, null), { base: set('2026-11-20', heart) }).answers, heart);
});

test('illness, pain and their confirmations: a restriction never disappears through a merge', () => {
  const b = start();
  const ill = edit(b, c => { c.recoveryLogs[1].ill = true; }), noted = edit(b, c => { c.recoveryLogs[1].fatigue = 9; c.recoveryLogs[1].ill = false; });
  for (const noBase of [false, true]) {
    assert.equal(merge(b, noted, ill, { noBase }).state.recoveryLogs[1].ill, true);
    assert.equal(merge(b, ill, noted, { noBase }).state.recoveryLogs[1].ill, true);
    const sore = edit(b, c => { c.runHistory[1].pain = { area: 'calf', level: 7 }; c.runHistory[1].completion = 'stopped'; }), mild = edit(b, c => { c.runHistory[1].pain = { area: 'calf', level: 1 }; c.runHistory[1].completion = 'full'; c.runHistory[1].note = 'ok'; });
    const r = byId(merge(b, mild, sore, { noBase }).state, 'm-2');
    assert.deepEqual([r.pain.level, r.completion], [7, 'stopped']);
  }
  // only one side took the tick back, the other did not touch it: that is the newer answer
  assert.equal(merge(ill, ill, edit(ill, c => { c.recoveryLogs[1].ill = false; })).state.recoveryLogs[1].ill, false);
  // "the pain is gone" of one device does not cover pain it did not know
  const cleared = Store.confirmSafety(b, 'pain', { today: '2026-11-28' }).state;
  const hurt = edit(b, c => { c.runHistory.push(run('m-p', '2026-11-28', 4, { pain: { area: 'knee', level: 6 } })); });
  for (const noBase of [false, true]) {
    assert.equal('painClearedAt' in merge(b, cleared, hurt, { noBase }).state.training.safety, false);
    if (!noBase) assert.equal('painClearedAt' in merge(b, hurt, cleared, { noBase }).state.training.safety, false);
  }
  assert.equal(merge(b, b, cleared).state.training.safety.painClearedAt, '2026-11-28', 'nothing speaks against it');
  const old = edit(b, c => { c.runHistory[0].pain = { area: 'knee', level: 6 }; });
  assert.equal(merge(b, old, cleared).state.training.safety.painClearedAt, '2026-11-28', 'older pain is what it was about');
  // "a doctor cleared me" belongs to its answers
  const asked = Store.recordScreening(b, { answers: heart }, { today: '2026-11-20' }).state, doc = Store.confirmSafety(asked, 'doctor', { today: '2026-11-21' }).state;
  assert.equal(merge(asked, asked, doc).state.training.safety.doctorConfirmedAt, '2026-11-21');
  const again = Store.recordScreening(asked, { answers: [true, true, false, false, false, false, false] }, { today: '2026-11-25' }).state;
  for (const [o, t] of [[doc, again], [again, doc]]) assert.equal('doctorConfirmedAt' in merge(asked, o, t).state.training.safety, false);
  // an injury of the last year stays on the same day
  const inj = v => edit(b, c => { c.training.intake.injury = v; c.training.intake.at = '2026-11-20'; });
  for (const noBase of [false, true]) for (const [o, t] of [[inj(true), inj(false)], [inj(false), inj(true)]]) assert.equal(merge(b, o, t, { noBase }).state.training.intake.injury, true);
});

test('what a merge would take away: runs, logs and the plan are counted, a run that lives on as its Strava copy is not', () => {
  const b = edit(start(), c => { c.training.plan = clone(F.halfRunner.training.plan); for (let i = 0; i < 12; i++) c.recoveryLogs.push(log('2026-10-' + String(10 + i))); });
  const stats = t => merge(b, b, t).stats;
  const strava = b.runHistory.map((r, i) => ({ id: 'strava-' + i, source: 'strava', stravaActivityId: String(50 + i), date: r.date, startTime: '07:00', type: 'run', distance: r.distance, movingSeconds: r.movingSeconds }));
  assert.deepEqual(stats(Store.importStravaRuns(b, strava).state), { added: 0, updated: 3, removed: 0, logsRemoved: 0, planLost: false });
  assert.deepEqual(stats(edit(b, c => { c.runHistory = []; c.recoveryLogs = []; c.training.plan = null; })), { added: 0, updated: 0, removed: 3, logsRemoved: 14, planLost: true });
  assert.equal(stats(Store.archivePlan(b, T).state).planLost, false, 'an ended plan is in the history');
  assert.equal(stats(Store.startPlan(b, F.fitnessGoal.training.plan, T).state).planLost, false, 'a new plan too');
});

test('two long offline devices: thousands of new runs on both sides merge quickly', () => {
  const b = start(), many = (tag, n, off) => Array.from({ length: n }, (_, i) => run('m-' + tag + i, F.addDays('2018-01-01', (i + off) % 2900), 4 + (i % 50) / 10, { startTime: String(i % 24).padStart(2, '0') + ':10' }));
  const o = edit(b, c => { c.runHistory.push(...many('o', 1500, 0)); }), t = edit(b, c => { c.runHistory.push(...many('t', 1500, 700)); });
  const from = process.hrtime.bigint(), r = merge(b, o, t), ms = Number(process.hrtime.bigint() - from) / 1e6;
  assert.ok(r.state.runHistory.length >= 1500 && ms < 4000, Math.round(ms) + ' ms');
});

test('any two changes merge to a state that saves and loads, in both directions, and settles', () => {
  const b = start();
  const changes = [
    s => edit(s, c => { c.runHistory.splice(0, 1); }), s => edit(s, c => { c.runHistory[1].note = 'n'; }), s => edit(s, c => { c.runHistory.push(run('m-x', '2026-11-29', 3)); }),
    s => edit(s, c => { c.recoveryLogs[0].pain = true; }), s => edit(s, c => { c.recoveryLogs = []; }), s => Store.recordScreening(s, { answers: heart }, T).state,
    s => Store.setProfile(s, { days: [0, 3] }, T).state, s => Store.startPlan(s, F.halfRunner.training.plan, T).state, s => Store.acceptFitness(s, { score: 33, source: 'race', runIds: ['m-1'] }, T).state,
    s => edit(s, c => { c.plannedWorkouts = []; }), s => Store.setIntake(s, { weeklyKm: 25 }, T).state
  ];
  for (const x of changes) for (const y of changes) {
    const o = x(b), t = y(b), r = merge(b, o, t);
    assert.equal(r.ok, true);
    assert.deepEqual(Store.migrate(r.state), r.state);
    assert.equal(r.state.training.plan === null || Store.normalizePlan(r.state.training.plan) !== null, true);
    // the other device takes it over as it is
    assert.deepEqual(merge(t, t, r.state).state, r.state);
    assert.deepEqual(merge(b, r.state, t).state, r.state, 'merging the same thing again changes nothing');
  }
  assert.equal(Store.mergeThreeWay({ state: b }, { ok: false }, Store.mergeDigest(b)).ok, false);
  const frozen = (function freeze(x) { if (x && typeof x === 'object') { Object.freeze(x); Object.values(x).forEach(freeze); } return x; })(clone(b));
  assert.equal(Store.mergeThreeWay({ state: frozen, nutrition: null }, parsed(changes[1](b)), Store.mergeDigest(b), T).ok, true, 'pure');
});
