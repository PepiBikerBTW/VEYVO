// Run dialog + recovery check-in: i18n completeness (namespaces 'run' and 'recovery') and the pure
// helpers exported as VeyvoUI.runDialog / VeyvoUI.recovery (time and distance parsing, effort bands,
// the pain line kept in the note, similar-run comparison, the rest verdict rule).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src');
globalThis.VeyvoFormat = require('../src/core/format.js');
globalThis.VeyvoI18n = require('../src/core/i18n.js');
globalThis.VeyvoRuns = require('../src/core/runs-model.js');
globalThis.VeyvoStore = require('../src/core/store.js');
globalThis.VeyvoWorkouts = require('../src/core/workouts.js');
globalThis.VeyvoTraining = require('../src/training-context.js');
globalThis.VeyvoPlatform = require('../src/platform.js');
for (const file of ['dom.js', 'icons.js', 'motion.js', 'charts.js', 'app.js', 'run-dialog.js', 'recovery.js']) require(path.join(SRC, 'ui', file));
const UI = globalThis.VeyvoUI;
const I18n = globalThis.VeyvoI18n;
const Store = globalThis.VeyvoStore;
const RD = UI.runDialog;
const REC = UI.recovery;

test('run and recovery namespaces are complete in Czech and English', () => {
  for (const ns of ['run', 'recovery']) {
    const report = I18n.audit(ns);
    const problems = [];
    const walk = (value, where) => {
      if (Array.isArray(value)) value.forEach(item => problems.push(where + ': ' + JSON.stringify(item)));
      else if (value && typeof value === 'object') Object.keys(value).forEach(k => walk(value[k], where + '.' + k));
    };
    walk(report, ns);
    assert.deepEqual(problems, [], ns + ' i18n audit');
  }
});

test('dialogs and the check-in component are registered under the documented names', () => {
  const app = UI.app;
  for (const name of ['run', 'runLog', 'runDetail', 'recovery']) assert.ok(app.dialogs.has(name), 'dialog ' + name);
  assert.ok(app.components.has('recoveryCheckin'));
});

test('time input: m:ss, h:mm:ss, minutes over 60, dot/comma separators and bare minutes', () => {
  assert.equal(RD.parseTime('21:02'), 1262);
  assert.equal(RD.parseTime('1:09:40'), 4180);
  assert.equal(RD.parseTime('69:40'), 4180);
  assert.equal(RD.parseTime('21.02'), 1262);
  assert.equal(RD.parseTime('21,02'), 1262);
  assert.equal(RD.parseTime(' 1.09.40 '), 4180);
  assert.equal(RD.parseTime('21'), 1260, 'bare number = minutes');
  assert.equal(RD.parseTime('21:7'), null);
  assert.equal(RD.parseTime('5.2'), null);
  assert.equal(RD.parseTime(''), null);
  // what the dialog hands to the store validates the same way
  assert.equal(Store.validateRun({ date: '2026-11-24', distance: RD.normalizeDistance('5,0 km'), time: RD.normalizeTime('21.02') }, { today: '2026-11-27' }).run.movingSeconds, 1262);
});

test('distance input: decimal comma or dot, optional km suffix', () => {
  assert.equal(RD.parseDistance('5,2'), 5.2);
  assert.equal(RD.parseDistance('5.2'), 5.2);
  assert.equal(RD.parseDistance('12 km'), 12);
  assert.equal(RD.parseDistance('0'), null);
  assert.equal(RD.parseDistance('abc'), null);
  assert.equal(RD.normalizeDistance(' 6,04 km '), '6,04');
});

test('effort descriptors: 1-3 easy, 4-6 moderate, 7-8 hard, 9-10 max', () => {
  assert.deepEqual([1, 3, 4, 6, 7, 8, 9, 10].map(RD.effortBand), ['easy', 'easy', 'moderate', 'moderate', 'hard', 'hard', 'max', 'max']);
  assert.equal(RD.effortBand(null), null);
  I18n.setLocale('cs');
  assert.equal(I18n.t('run.effort.band.' + RD.effortBand(7)), 'těžce');
});

test('pain is kept as the last note line and parsed back in both languages', () => {
  const note = RD.joinNote('Mokro, kopce', { area: 'knee', level: 4 }, 'cs');
  assert.equal(note, 'Mokro, kopce\nBolest: koleno 4/10');
  assert.deepEqual(RD.splitPain(note), { note: 'Mokro, kopce', pain: { area: 'knee', level: 4 } });
  assert.deepEqual(RD.splitPain('Pain: calf / achilles'), { note: '', pain: { area: 'calf', level: null } });
  assert.deepEqual(RD.splitPain('Bolest: lýtko / achilovka 7/10\n'), { note: '', pain: { area: 'calf', level: 7 } });
  assert.deepEqual(RD.splitPain('Bolest: hlava 3/10'), { note: 'Bolest: hlava 3/10', pain: null }, 'unknown area stays plain text');
  assert.equal(RD.joinNote('Bez bolesti', null, 'cs'), 'Bez bolesti');
  // one parser for the dialog and the planner (VeyvoRuns, docs/plan-engine.md §7.2)
  assert.equal(RD.splitPain, globalThis.VeyvoRuns.parsePainLine);
  assert.equal(RD.painLine, globalThis.VeyvoRuns.painLine);
  assert.equal(RD.PAIN_AREAS, globalThis.VeyvoRuns.PAIN_AREAS);
  assert.ok(Store.validateRun({ date: '2026-11-24', distance: 5, time: '21:02', note }, { today: '2026-11-27' }).ok);
});

test('result comparison: most similar earlier run, time for equal distance, else pace', () => {
  const runs = [
    { id: 'a', date: '2026-11-10', type: 'run', distance: 5.0, movingSeconds: 1290 },
    { id: 'b', date: '2026-11-14', type: 'easy', distance: 6.1, movingSeconds: 2140 },
    { id: 'c', date: '2026-11-21', type: 'long', distance: 12.0, movingSeconds: 4180 },
    { id: 'd', date: '2026-11-24', type: 'run', distance: 5.0, movingSeconds: 1262 }
  ];
  assert.equal(RD.similarRun(runs, runs[3]).id, 'a');
  assert.deepEqual(RD.compareRuns(runs[3], runs[0]), { mode: 'time', delta: -28 });
  const easy = { id: 'e', date: '2026-11-27', type: 'easy', distance: 6.0, movingSeconds: 2090 };
  assert.equal(RD.similarRun(runs.concat([easy]), easy).id, 'b');
  assert.deepEqual(RD.compareRuns(easy, runs[1]), { mode: 'pace', delta: Math.round(2090 / 6 - 2140 / 6.1) });
  assert.equal(RD.similarRun(runs, { id: 'x', date: '2026-11-27', type: 'race', distance: 21.1, movingSeconds: 7000 }), null, 'nothing within 25 %');
  assert.equal(RD.similarRun(runs, runs[0]), null, 'only earlier runs count');
});

test('result comparison: a fast session is compared only with the same session, never by average pace with another workout', () => {
  const runs = [
    { id: 'h', date: '2026-12-08', type: 'intervals', distance: 7.9, movingSeconds: 2884, planSessionId: 'plan-2026-12-08' },
    { id: 'e', date: '2026-12-10', type: 'easy', distance: 8.5, movingSeconds: 3000 },
    { id: 'i1', date: '2026-12-15', type: 'intervals', distance: 8.8, movingSeconds: 2900, planSessionId: 'plan-2026-12-15' },
    { id: 'i2', date: '2026-12-29', type: 'intervals', distance: 8.9, movingSeconds: 2880, planSessionId: 'plan-2026-12-29' }
  ];
  const kinds = { 'plan-2026-12-08': 'hills:Kopce 6× 200 m', 'plan-2026-12-15': 'intervals:Intervaly 3× 800 m', 'plan-2026-12-29': 'intervals:Intervaly 3× 800 m' };
  const kindOf = r => kinds[r.planSessionId] || null;
  assert.equal(RD.similarRun(runs, runs[3], kindOf).id, 'i1', 'the same 3× 800 m session');
  assert.equal(RD.similarRun(runs, runs[2], kindOf), null, 'not the hill session, not the easy run');
  assert.equal(RD.similarRun(runs, { id: 'x', date: '2026-12-30', type: 'intervals', distance: 8, movingSeconds: 2800 }, kindOf), null, 'reps without a plan session: no pace comparison');
  assert.equal(RD.similarRun(runs, { id: 'y', date: '2026-12-30', type: 'easy', distance: 8.2, movingSeconds: 2950 }, kindOf).id, 'e', 'an easy run is compared with an easy run, never with reps');
  for (const locale of ['cs', 'en']) assert.ok(RD.MESSAGES[locale].result.compareStructured && RD.MESSAGES[locale].result.compareSession, locale);
  // without a match: only a plan session promises a later comparison; intervals or tempo without one are never compared
  assert.equal(RD.compareNoneKey(runs[2], kindOf), 'compareSession');
  assert.equal(RD.compareNoneKey({ id: 'x', type: 'intervals', distance: 8 }, kindOf), 'compareStructured');
  assert.equal(RD.compareNoneKey({ id: 't', type: 'tempo', distance: 8 }, kindOf), 'compareStructured');
  assert.equal(RD.compareNoneKey({ id: 'z', type: 'easy', distance: 8 }, kindOf), 'compareNone');
  for (const locale of ['cs', 'en']) {
    const r = RD.MESSAGES[locale].result;
    assert.doesNotMatch(r.compareStructured, /znovu|again/, 'no promise that is never kept (' + locale + ')');
    assert.doesNotMatch(r.compareStructured, /úsek|meziklus|reps|jogs/i, 'a tempo run has no reps (' + locale + ')');
  }
});

test('recovery verdict uses the same rule as derived.recoveryAdvice (fatigue >= 8 or soreness >= 7)', () => {
  assert.equal(REC.verdict({ fatigue: 7, soreness: 6 }), null);
  assert.deepEqual(REC.verdict({ fatigue: 8, soreness: 2 }), { code: 'rest', fatigue: 8, soreness: null });
  assert.deepEqual(REC.verdict({ fatigue: null, soreness: 7 }), { code: 'rest', fatigue: null, soreness: 7 });
  assert.equal(REC.verdict({}), null);
  assert.deepEqual(REC.merge({ date: 'x', sleepHours: 7.2, fatigue: 4, soreness: 2 }, { fatigue: 9, soreness: null }), { sleepHours: 7.2, fatigue: 9, soreness: null });
  assert.deepEqual(REC.merge(null, {}), { sleepHours: null, fatigue: null, soreness: null });
});

// ---------------------------------------------------------------- result view (review fixes)
const OWNER = [
  ['2026-10-27', 'easy', 5.2, 1830, 4], ['2026-10-31', 'intervals', 6.0, 1890, 8], ['2026-11-03', 'long', 10.4, 3650, 6],
  ['2026-11-07', 'tempo', 7.0, 2180, 7], ['2026-11-10', 'run', 5.0, 1290, 9], ['2026-11-14', 'easy', 6.1, 2140, 4],
  ['2026-11-17', 'intervals', 6.5, 2010, 8], ['2026-11-21', 'long', 12.0, 4180, 6], ['2026-11-24', 'run', 5.0, 1262, 9]
];
function ownerState(extraRuns, planned) {
  return Object.assign(Store.DEFAULT_STATE(), {
    profile: { name: 'Pepa', goalDistanceKm: 5, targetSeconds: 1200, days: [1, 6], onboarded: true },
    runHistory: OWNER.concat(extraRuns || []).map(([date, type, distance, movingSeconds, effort], i) => ({ id: 'm-' + (i + 1), source: 'manual', date, startTime: null, type, distance, movingSeconds, effort, note: '' })),
    plannedWorkouts: planned || []
  });
}

test('result view: a backdated run does not claim a record or milestone that a later run holds', () => {
  I18n.setLocale('cs');
  // a forgotten 5 km in 21:20 on 17. 11.: a PB at the time (21:30 before), but 21:02 on 24. 11. is faster
  const d = UI.app.deriveFrom(ownerState([['2026-11-17', 'run', 5.0, 1280, 8]]), '2026-11-27');
  const back = d.runs.find(r => r.id === 'm-10');
  const raw = globalThis.VeyvoRuns.notesOf(d.notes, back.id);
  assert.ok(raw.some(n => n.code === 'personalBest5k'), 'the run log keeps the historical note');
  assert.equal(d.records.fastest5k.runId, 'm-9');
  assert.deepEqual(RD.resultNotes(raw, back, d).filter(n => n.code === 'personalBest5k'), [], 'no "new record" banner');
  // a forgotten 11 km on 15. 11. was the longest run then, the 12 km on 21. 11. is now
  const d2 = UI.app.deriveFrom(ownerState([['2026-11-15', 'long', 11.0, 3900, 6]]), '2026-11-27');
  const eleven = d2.runs.find(r => r.id === 'm-10');
  const raw2 = globalThis.VeyvoRuns.notesOf(d2.notes, eleven.id);
  assert.ok(raw2.some(n => n.code === 'longestRun'));
  assert.deepEqual(RD.resultNotes(raw2, eleven, d2).map(n => n.code).filter(c => c === 'longestRun' || c === 'distanceMilestone' || c === 'firstOver10k'), []);
  // the latest run that is the record keeps its banner
  const d3 = UI.app.deriveFrom(ownerState([['2026-11-26', 'run', 5.0, 1250, 9]]), '2026-11-27');
  const pb = d3.runs.find(r => r.id === 'm-10');
  assert.ok(RD.resultNotes(globalThis.VeyvoRuns.notesOf(d3.notes, pb.id), pb, d3).some(n => n.code === 'personalBest5k'));
});

test('result view: "Další běh" and "Do hodinek" follow derived.nextSession (a booked session before the engine run)', () => {
  I18n.setLocale('cs');
  const d = UI.app.deriveFrom(ownerState([], [{ date: '2026-11-28', templateId: 'long' }]), '2026-11-27');
  assert.deepEqual([d.nextSession.source, d.nextSession.date], ['planned', '2026-11-28']);
  const line = RD.nextLine(d);
  assert.match(line.line, /Dlouhý běh/, line.line);
  assert.match(line.line, /28\./, line.line);
  assert.equal(line.rel, 'zítra');
  const watch = RD.watchParams(d);
  assert.deepEqual([watch.date, watch.templateId, watch.workout.id], ['2026-11-28', 'long', d.nextSession.workout.id]);
  // without a booking it is the engine's run, and there is nothing to export on a rest verdict
  const e = UI.app.deriveFrom(ownerState(), '2026-11-27');
  assert.equal(RD.watchParams(e).date, '2026-11-29');
  assert.equal(RD.watchParams(e).templateId, undefined);
  assert.match(RD.nextLine(e).line, /3\skm/);
  const rest = UI.app.deriveFrom(ownerState([['2026-11-26', 'run', 5.0, 1300, 10]]), '2026-11-27');
  assert.equal(rest.nextRun.kind, 'rest');
  assert.equal(RD.watchParams(rest), null);
});

// ---------------------------------------------------------------- 0.6 plan feedback and readiness (docs/plan-engine.md §7)
test('run feedback mapping: feel, completion, race answers and heart rate go to the store only when asked', () => {
  const f = { feel: 'harder', completion: 'partial', course: 'hard', allOut: true, painArea: 'knee', painLevel: 4, hrAvg: 152, hrMax: 178 };
  // a new run from the plan: every answered field, the session id; race answers only when shown
  assert.deepEqual(RD.feedbackPatch(f, { isEdit: false, planSessionId: 'plan-2026-12-01', showPlan: true, showRace: false, showHr: true }),
    { feel: 'harder', completion: 'partial', planSessionId: 'plan-2026-12-01', pain: { area: 'knee', level: 4 }, averageHeartrate: 152, maxHeartrate: 178 });
  // a new run outside the plan with nothing answered sends nothing extra
  assert.deepEqual(RD.feedbackPatch({ painArea: 'none' }, { isEdit: false, showPlan: false, showRace: true, showHr: true }), {});
  // an edit clears a shown, emptied field with null; fields that are not shown stay untouched
  assert.deepEqual(RD.feedbackPatch({ feel: null, completion: 'full', painArea: 'none', allOut: false }, { isEdit: true, showPlan: true, showRace: true, showHr: false }),
    { feel: null, completion: 'full', course: null, allOut: false, pain: null });
  // unknown values never reach the store
  assert.deepEqual(RD.feedbackPatch({ feel: 'great', completion: 'most', course: 'flat', allOut: 'yes', painArea: 'back' }, { isEdit: false, showPlan: true, showRace: true }), {});
  assert.deepEqual(RD.FEELS, ['easier', 'asPlanned', 'harder']);
  assert.deepEqual(RD.COMPLETIONS, ['full', 'partial', 'stopped']);
});

test('B5: an edit sends the heart rate only when the runner changed it', () => {
  const o = { isEdit: true, showHr: true, hrBefore: { avg: 168, max: null } };
  assert.deepEqual(RD.feedbackPatch({ painArea: 'none', hrAvg: 168, hrMax: null }, o), { pain: null });
  assert.deepEqual(RD.feedbackPatch({ painArea: 'none', hrAvg: 165, hrMax: 181 }, o), { pain: null, averageHeartrate: 165, maxHeartrate: 181 });
  assert.deepEqual(RD.feedbackPatch({ painArea: 'none', hrAvg: null, hrMax: null }, o), { pain: null, averageHeartrate: null }, 'an emptied field is a change');
});

test('run feedback round-trips through VeyvoStore; an old 0.5 pain line moves into run.pain on edit', () => {
  const today = '2026-12-01';
  const base = Store.DEFAULT_STATE();
  const input = Object.assign({ date: today, type: 'intervals', distance: '8', time: '45:00', effort: 8, note: 'Vítr' },
    RD.feedbackPatch({ feel: 'asPlanned', completion: 'full', painArea: 'calf', painLevel: 3, hrAvg: 160, hrMax: 181 },
      { isEdit: false, planSessionId: 'plan-2026-12-01', showPlan: true, showRace: false, showHr: true }));
  const added = Store.addRun(base, input, { today });
  assert.ok(added.ok, JSON.stringify(added.errors));
  const run = added.state.runHistory[0];
  assert.deepEqual([run.feel, run.completion, run.planSessionId, run.note], ['asPlanned', 'full', 'plan-2026-12-01', 'Vítr']);
  assert.deepEqual(run.pain, { area: 'calf', level: 3 });
  assert.deepEqual(RD.painOf(run), { area: 'calf', level: 3 });
  assert.deepEqual([run.averageHeartrate, run.maxHeartrate], [160, 181]);
  // a 0.5 run keeps its pain as the last note line; the edit form splits it off and saves it structured
  const old = Store.addRun(base, { date: '2026-11-24', type: 'run', distance: '5', time: '21:02', effort: 9, note: 'Rychle\nBolest: koleno 4/10' }, { today });
  const oldRun = old.state.runHistory[0];
  assert.deepEqual(RD.painOf(oldRun), { area: 'knee', level: 4 });
  const split = RD.splitPain(oldRun.note);
  const patch = Object.assign({ note: split.note }, RD.feedbackPatch({ painArea: split.pain.area, painLevel: split.pain.level }, { isEdit: true }));
  const edited = Store.updateRun(old.state, oldRun.id, patch, { today });
  assert.ok(edited.ok, JSON.stringify(edited.errors));
  const after = edited.state.runHistory[0];
  assert.equal(after.note, 'Rychle');
  assert.deepEqual(after.pain, { area: 'knee', level: 4 });
  assert.deepEqual(RD.painOf(after), { area: 'knee', level: 4 });
});

test('run dialog: race questions, heart rate input, plan session lookup and the result classification', () => {
  assert.equal(RD.needsRaceQuestions('race', null), true);
  assert.equal(RD.needsRaceQuestions('test5k', 3), true);
  assert.equal(RD.needsRaceQuestions('run', 9), true, 'an effort-9 run is a suggested anchor');
  assert.equal(RD.needsRaceQuestions('run', 8), false);
  assert.equal(RD.needsRaceQuestions('tempo', 10), false);
  assert.equal(RD.parseHr(''), null);
  assert.equal(RD.parseHr(' 152 '), 152);
  assert.ok(Number.isNaN(RD.parseHr('15')));
  assert.ok(Number.isNaN(RD.parseHr('152,5')));
  assert.ok(Number.isNaN(RD.parseHr('300')));
  const tue = { id: 'plan-2026-12-01', date: '2026-12-01', type: 'tenKPace', runType: 'intervals', key: true, workout: { name: 'Úseky 5× 1 km v tempu na 10 km' } };
  const d = { today: '2026-12-01', weekStrip: [], plan: { status: 'active', weeks: [{ start: '2026-11-30', days: [{ date: '2026-12-01', session: tue }] }], today: tue, next: null } };
  assert.equal(RD.planSessionFor(d, { id: 'plan-2026-12-01' }), tue);
  assert.equal(RD.planSessionFor(d, { date: '2026-12-01' }), tue);
  assert.equal(RD.planSessionFor(d, { date: '2026-12-02' }), null);
  // without VeyvoPlanner the runner's own answers classify the run
  const run = { id: 'r1', date: '2026-12-01', planSessionId: 'plan-2026-12-01' };
  assert.equal(RD.classification(Object.assign({ feel: 'harder' }, run), d), 'harder');
  assert.equal(RD.classification(Object.assign({ completion: 'stopped', feel: 'easier' }, run), d), 'stopped');
  assert.equal(RD.classification(run, d), 'completed');
  assert.equal(RD.classification({ id: 'r2', date: '2026-12-02' }, d), 'unplanned');
  assert.equal(RD.classification(run, { plan: null }), null, 'no plan, no classification line');
  I18n.setLocale('cs');
  assert.equal(UI.app.t('run.result.plan.completed'), 'Splněno podle plánu.');
});

test('run result: "Nová tempa k potvrzení" after a test, "Plán je připravený" after the talk test, nextLine from the plan', () => {
  const state = { training: { dismissed: [], plan: { test: { kind: 'timeTrial', sessionId: 'plan-2026-11-29' } } } };
  const tt = { id: 'tt', date: '2026-11-29', planSessionId: 'plan-2026-11-29' };
  const d = { plan: { status: 'awaitingTest' }, proposals: [{ key: 'initial:tt', kind: 'initial', evidenceRunIds: [] }] };
  assert.equal(RD.proposalFor(tt, d, state).key, 'initial:tt');
  assert.equal(RD.proposalFor(tt, d, { training: Object.assign({}, state.training, { dismissed: [{ key: 'initial:tt' }] }) }), null);
  assert.equal(RD.proposalFor({ id: 'x', date: '2026-12-01' }, d, state), null);
  assert.equal(RD.proposalFor({ id: 'race1' }, { proposals: [{ key: 'anchor:race1', kind: 'anchorUp', evidenceRunIds: ['race1'] }] }, state).kind, 'anchorUp');
  assert.equal(RD.proposalFor({ id: 'race1' }, { proposals: [{ key: 'realign:w', kind: 'realign', evidenceRunIds: ['race1'] }] }, state), null);
  const talk = { training: { dismissed: [], plan: { test: { kind: 'talkTest', sessionId: 'plan-2026-11-28' } } } };
  assert.equal(RD.planReadyAfter({ id: 'tk', planSessionId: 'plan-2026-11-28' }, { plan: { status: 'active' }, proposals: [] }, talk), true);
  assert.equal(RD.planReadyAfter({ id: 'tk', planSessionId: 'plan-2026-11-28' }, { plan: { status: 'awaitingTest' }, proposals: [] }, talk), false);
  I18n.setLocale('cs');
  const session = { id: 'plan-2026-12-03', date: '2026-12-03', workout: { name: 'Lehký běh 6 km' } };
  const line = RD.nextLine({ today: '2026-12-01', nextSession: { source: 'plan', date: '2026-12-03', workout: session.workout, session } });
  assert.match(line.line, /Lehký běh 6\skm/);
  assert.match(line.rel, /za 2\sdny/);
});

test('readiness check: verdict levels from today\'s answers, the 3-tap verdict unchanged, the runner\'s choice', () => {
  // verdict() stays the fatigue / soreness rule even when readiness answers are present
  assert.equal(REC.verdict({ fatigue: 5, soreness: 2, ill: true, readiness: 1 }), null);
  assert.equal(REC.readinessLevel({}), null);
  assert.equal(REC.readinessLevel({ ill: null, pain: null, readiness: null, restingHr: null }), null);
  assert.deepEqual(REC.readinessLevel({ ill: false, pain: false, readiness: 4 }), { level: 'green', reasons: [] });
  assert.deepEqual(REC.readinessLevel({ ill: false, pain: false, readiness: 2 }), { level: 'yellow', reasons: [{ code: 'readiness', n: 2 }] });
  assert.deepEqual(REC.readinessLevel({ ill: true, pain: false, readiness: 2 }), { level: 'red', reasons: [{ code: 'ill' }] });
  assert.deepEqual(REC.readinessLevel({ pain: true }).level, 'red');
  assert.deepEqual(REC.readinessLevel({ readiness: 5, fatigue: 8 }), { level: 'red', reasons: [{ code: 'fatigue', n: 8 }] }, 'the 0.3 rest rule maps to red');
  assert.deepEqual(REC.readinessLevel({ soreness: 7 }).level, 'red');
  // merge keeps the 3-tap fields by default and the nine-key log with ALL_FIELDS
  assert.deepEqual(REC.merge({ date: 'x', sleepHours: 7, fatigue: 3, soreness: 1, readiness: 4, ill: false, pain: null, restingHr: 52 }, { pain: true, restingHr: null }, REC.ALL_FIELDS),
    { sleepHours: 7, fatigue: 3, soreness: 1, readiness: 4, ill: false, pain: true, restingHr: null });
  // the choice: yellow defaults to "Zkrátit"; an override for that date wins; other dates do not matter
  assert.deepEqual(REC.readinessChoice([], '2026-12-01', 'yellow'), { kind: 'shorten', explicit: false });
  assert.deepEqual(REC.readinessChoice([{ date: '2026-12-01', kind: 'move', to: '2026-12-02' }], '2026-12-01', 'yellow'), { kind: 'move', explicit: true });
  assert.deepEqual(REC.readinessChoice([{ date: '2026-11-30', kind: 'rest' }], '2026-12-01', 'red'), { kind: null, explicit: false });
  assert.deepEqual(REC.readinessChoice([{ date: '2026-12-01', kind: 'easy' }, { date: '2026-12-01', kind: 'rest' }], '2026-12-01', 'red'), { kind: 'rest', explicit: true });
  assert.deepEqual(REC.CHOICES, { yellow: ['shorten', 'move'], red: ['easy', 'rest'] });
  I18n.setLocale('cs');
  assert.match(UI.app.t('recovery.ready.verdict.yellow'), /^Zkrať hlavní část asi o\střetinu\.$/);
  assert.match(UI.app.t('recovery.ready.verdict.yellowMove'), /nebo ji přesuň o\sden/);
});

test('readiness answers save through VeyvoStore.upsertRecovery into the same day log', () => {
  const today = '2026-12-01';
  const r = Store.upsertRecovery(Store.DEFAULT_STATE(), { date: today, fatigue: 4 }, { today });
  assert.ok(r.ok);
  const r2 = Store.upsertRecovery(r.state, { date: today, readiness: 2, ill: false, pain: false, restingHr: 58 }, { today });
  assert.ok(r2.ok, JSON.stringify(r2.errors));
  const log = r2.state.recoveryLogs[0];
  assert.deepEqual([log.fatigue, log.readiness, log.ill, log.pain, log.restingHr], [4, 2, false, false, 58]);
  assert.equal(REC.readinessLevel(REC.merge(log, {}, REC.ALL_FIELDS)).level, 'yellow');
});
