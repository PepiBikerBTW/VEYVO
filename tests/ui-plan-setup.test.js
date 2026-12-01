// Plan setup dialog (src/ui/plan-setup.js, dialog 'planSetup'): the pure model half and the
// 'planSetup' i18n namespace, against the shared v3 fixture states (docs/plan-engine.md §10).
// The module exports its model under Node (module.exports) and skips the DOM part.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src');
const exists = rel => fs.existsSync(path.join(SRC, rel));

globalThis.VeyvoFormat = require('../src/core/format.js');
globalThis.VeyvoI18n = require('../src/core/i18n.js');
globalThis.VeyvoRuns = require('../src/core/runs-model.js');
globalThis.VeyvoStore = require('../src/core/store.js');
globalThis.VeyvoWorkouts = require('../src/core/workouts.js');
// The 0.6 engine (WP-A / WP-B) when present; the summary and create tests need both.
if (exists('core/fitness.js')) globalThis.VeyvoFitness = require('../src/core/fitness.js');
if (exists('core/planner.js')) globalThis.VeyvoPlanner = require('../src/core/planner.js');
globalThis.VeyvoTraining = require('../src/training-context.js');
globalThis.VeyvoPlatform = require('../src/platform.js');
for (const file of ['dom.js', 'icons.js', 'motion.js', 'charts.js', 'app.js', 'plan.js']) require(path.join(SRC, 'ui', file));
const ps = require('../src/ui/plan-setup.js');
const F = require('./fixtures/plan-states.js');
const I18n = globalThis.VeyvoI18n;
const Store = globalThis.VeyvoStore;
const HAS_ENGINE = !!(globalThis.VeyvoFitness && globalThis.VeyvoPlanner && typeof globalThis.VeyvoPlanner.generate === 'function');
const HAS_STORE_V3 = ['setIntake', 'recordScreening', 'startPlan', 'acceptFitness'].every(n => typeof Store[n] === 'function');

const ctxOf = (name, extra) => Object.assign({ state: F[name], today: F.TODAY[name] }, extra || {});
const answers = yes => F.SCREENING_IDS.map(id => id === yes);

test('planSetup i18n namespace is complete in Czech and English, natural texts, no glyph icons', () => {
  const report = I18n.audit('planSetup');
  const problems = [];
  const walk = (value, where) => {
    if (Array.isArray(value)) value.forEach(item => problems.push(where + ': ' + JSON.stringify(item)));
    else if (value && typeof value === 'object') Object.keys(value).forEach(k => walk(value[k], where + '.' + k));
  };
  walk(report, 'planSetup');
  assert.deepEqual(problems, []);
  const glyphs = /[←-⇿⌀-⏿■-➿⬀-⯿\u{1F000}-\u{1FAFF}]/u;
  const czech = /[áčďéěíňóřšťúůýžÁČĎÉĚÍŇÓŘŠŤÚŮÝŽ]/;
  const banned = /výběh|indiánsk|VDOT|PAR-Q/i;
  const strings = (value, out) => { if (typeof value === 'string') out.push(value); else if (value && typeof value === 'object') Object.values(value).forEach(v => strings(v, out)); return out; };
  for (const s of strings(ps.MESSAGES, [])) { assert.doesNotMatch(s, glyphs, s); assert.doesNotMatch(s, banned, s); }
  for (const s of strings(ps.MESSAGES.en, [])) assert.doesNotMatch(s, czech, 'English has no Czech: ' + s);
  // the §8 question texts are the contract's, verbatim
  assert.equal(ps.MESSAGES.cs.screening.q.heart, 'Máš srdeční onemocnění zjištěné lékařem?');
  assert.equal(ps.MESSAGES.en.screening.q.recentIllness, 'Do you have a fever or another acute illness now, or are you still recovering from one (last 14 days)?');
  assert.deepEqual(Object.keys(ps.MESSAGES.cs.screening.q), F.SCREENING_IDS, 'question order = stored answer order');
  assert.equal(ps.MESSAGES.cs.screening.doctor, 'Než začneš s maximálním výkonem, poraď se s lékařem. Do té doby plán vychází z úsilí, bez testu naplno.');
  I18n.setLocale('cs');
  assert.equal(I18n.t('planSetup.summary.weeksUnit', { n: 19 }), 'týdnů');
  assert.equal(I18n.t('planSetup.summary.weeksUnit', { n: 3 }), 'týdny');
  I18n.setLocale('en');
  assert.equal(I18n.t('planSetup.summary.weeksUnit', { n: 1 }), 'week');
  I18n.setLocale('cs');
});

test('screeningStatus: version 1, valid 12 months to the same calendar date, a "yes" is not cleared', () => {
  const at = '2026-11-27';
  const rec = a => ({ screening: { version: 1, at, answers: a, cleared: a.every(x => !x) } });
  assert.equal(ps.screeningStatus(rec(answers(null)), '2026-12-01').status, 'cleared');
  assert.equal(ps.screeningStatus(rec(answers('boneJoint')), '2026-12-01').status, 'notCleared');
  assert.equal(ps.screeningStatus(rec(answers(null)), '2027-11-26').status, 'cleared', 'the day before the anniversary');
  assert.equal(ps.screeningStatus(rec(answers(null)), '2027-11-27').status, 'expired', 'valid while today < at + 1 year');
  assert.equal(ps.screeningStatus({ screening: Object.assign(rec(answers(null)).screening, { version: 0 }) }, '2026-12-01').status, 'none', 'an older question set counts as not answered');
  assert.equal(ps.screeningStatus({ screening: null }, '2026-12-01').status, 'none');
  assert.equal(ps.screeningStatus(null, '2026-12-01').status, 'none');
});

test('draftFromState: goal presets, the log-based weekly km only from 4+ weeks, longest run in 30 days', () => {
  const half = ps.draftFromState(F.halfRunner, { today: F.TODAY.halfRunner });
  assert.equal(half.preset, '21.1', '21.098 km is the half preset');
  assert.equal(half.raceDate, '2027-04-11');
  assert.deepEqual(half.days, [1, 3, 5, 6]);
  assert.equal(half.level, 'runner');
  assert.equal(half.longestKm, 14);
  assert.deepEqual(half.screening, answers(null), 'a valid cleared screening is prefilled');
  if (globalThis.VeyvoFitness) {
    assert.equal(half.weeklyKm, 40);
    assert.equal(half.weeklySource, 'log');
    const owner = ps.draftFromState(F.ownerV2, { today: F.TODAY.ownerV2 });
    assert.equal(owner.weeklyKm, 16, '15.8 km/week from 4 log weeks, rounded for the stepper');
    assert.equal(owner.weeksUsed, 4);
    const beg = ps.draftFromState(F.beginner, { today: F.TODAY.beginner });
    assert.equal(beg.weeklySource, 'intake', 'only 3 log weeks: the declared value, not the log');
    assert.equal(beg.weeklyKm, 6);
  }
  const fit = ps.draftFromState(F.fitnessGoal, { today: F.TODAY.fitnessGoal });
  assert.equal(fit.preset, 'fitness');
  assert.equal(fit.raceDate, '');
  const owner = ps.draftFromState(F.ownerV2, { today: F.TODAY.ownerV2 });
  assert.equal(owner.preset, '5');
  assert.equal(owner.target, '20:00');
  assert.equal(owner.level, null, 'no intake yet: the runner answers');
  assert.equal(owner.longestKm, 10.8);
  assert.deepEqual(owner.screening, answers(null).map(() => null));
  assert.equal(ps.draftFromState(F.halfRunner, { today: F.TODAY.halfRunner, reason: 'beginnerSwitch' }).level, 'beginner');
});

test('goalOfDraft: Kondice has no distance; a custom distance plans for the nearest standard one', () => {
  assert.deepEqual(ps.goalOfDraft({ preset: 'fitness' }).type, 'fitness');
  const g = ps.goalOfDraft({ preset: 'custom', customKm: '12', raceDate: '2027-03-01', target: '1:00:00' });
  assert.equal(g.key, '10k');
  assert.equal(g.meters, 10000);
  assert.equal(g.snapped, true);
  assert.equal(g.targetSeconds, 3600);
  assert.equal(ps.goalOfDraft({ preset: 'custom', customKm: '15' }).key, 'half', '15 km is nearer the half in log distance');
  assert.equal(ps.goalOfDraft({ preset: '21.1', target: '' }).meters, 21097.5);
  assert.equal(ps.goalOfDraft({ preset: '42.2', target: '' }).key, 'marathon');
  assert.equal(ps.parseTime('21.02'), 1262);
  assert.equal(ps.parseTime(''), undefined);
  assert.equal(ps.parseTime('abc'), null);
});

test('candidateRows: races and tests count, an effort-9 run is only suggested until confirmed', () => {
  const s = F.ownerV2;
  const rows = ps.candidateRows(s.runHistory, { today: F.TODAY.ownerV2, confirm: {} });
  assert.deepEqual(rows.map(r => [r.run.id, r.kind, r.answer]), [
    ['m-fx-owner-9', 'counted', true],          // allOut: true (confirmed 21:02)
    ['m-fx-owner-5', 'suggested', null]         // effort 9, allOut unknown
  ]);
  const d = ps.draftFromState(s, { today: F.TODAY.ownerV2 });
  d.level = 'runner';
  assert.equal(ps.anchorOf(d, s.runHistory, F.TODAY.ownerV2).run.id, 'm-fx-owner-9');
  d.confirm = { 'm-fx-owner-9': false };
  assert.equal(ps.anchorOf(d, s.runHistory, F.TODAY.ownerV2), null, '"Spíš ne" on the only full candidate: no anchor');
  d.confirm = { 'm-fx-owner-9': false, 'm-fx-owner-5': true };
  assert.equal(ps.anchorOf(d, s.runHistory, F.TODAY.ownerV2).run.id, 'm-fx-owner-5', 'the confirmed effort-9 run anchors');
  // "Nemám závod": no anchor for this plan, the answers and the runs stay as they are
  assert.equal(ps.anchorOf(Object.assign({}, d, { noRace: true }), s.runHistory, F.TODAY.ownerV2), null);
  const input = ps.planInput(Object.assign({}, d, { noRace: true }), ctxOf('ownerV2'));
  assert.equal(input.noRace, true);
  assert.deepEqual(input.allOut, { 'm-fx-owner-9': false, 'm-fx-owner-5': true }, 'only the runner\'s own answers');
  assert.deepEqual(ps.planInput(ps.draftFromState(s, { today: F.TODAY.ownerV2 }), ctxOf('ownerV2')).allOut, {}, 'nothing answered, nothing sent');
  assert.deepEqual(ps.candidateRows(F.beginner.runHistory, { today: F.TODAY.beginner }), [], 'beginner: no candidates');
});

test('stepsFor: every plan is screened (beginners too) until a valid answer is stored', () => {
  const owner = ps.draftFromState(F.ownerV2, { today: F.TODAY.ownerV2 });
  owner.level = 'runner';
  assert.deepEqual(ps.stepsFor(owner, ctxOf('ownerV2')), ['goal', 'running', 'race', 'health', 'first', 'summary'], 'also when a race anchors the plan');
  assert.deepEqual(ps.stepsFor(owner, ctxOf('ownerV2', { reason: 'onboarding' })), ['running', 'race', 'health', 'first', 'summary'], 'onboarding just asked the goal');
  assert.deepEqual(ps.stepsFor(owner, ctxOf('ownerV2', { reason: 'onboarding', goal: true }))[0], 'goal', '"Změnit datum" brings the goal step back');
  // halfRunner has a valid cleared screening: not asked again, except for "regenerate"
  const half = ps.draftFromState(F.halfRunner, { today: F.TODAY.halfRunner });
  assert.ok(!ps.stepsFor(half, ctxOf('halfRunner')).includes('health'));
  assert.ok(ps.stepsFor(half, ctxOf('halfRunner', { reason: 'regenerate' })).includes('health'));
  // an expired screening counts as not answered
  const old = F.halfRunner;
  old.training.safety.screening.at = '2025-11-01';
  assert.ok(ps.stepsFor(half, { state: old, today: F.TODAY.halfRunner }).includes('health'));
  // beginner: no race step, but the health questions (C2)
  const beg = ps.draftFromState(F.beginner, { today: F.TODAY.beginner });
  const begCtx = ctxOf('beginner');
  begCtx.state.training.safety.screening = null;
  assert.deepEqual(ps.stepsFor(beg, begCtx), ['goal', 'running', 'health', 'first', 'summary']);
  // first marathon: always (marathonLowVolume has no run near 42 km)
  const mar = ps.draftFromState(F.marathonLowVolume, { today: F.TODAY.marathonLowVolume });
  assert.equal(ps.firstMarathon(mar, F.marathonLowVolume.runHistory), true);
  assert.ok(ps.stepsFor(mar, ctxOf('marathonLowVolume')).includes('health'));
  assert.deepEqual(ps.stepsFor(mar, ctxOf('marathonLowVolume', { reason: 'screening' })), ['health'], '"Projít zdravotní otázky znovu"');
});

test('testChoice: cleared -> time trial (talk test optional); any "yes" removes the time trial; beginners talk; an anchor needs no test', () => {
  const s = F.ownerV2;
  const d = ps.draftFromState(s, { today: F.TODAY.ownerV2 });
  d.level = 'runner';
  assert.equal(ps.testChoice(d, ctxOf('ownerV2')).kind, null, 'anchored by the 21:02: "Test není potřeba"');
  assert.equal(ps.testChoice(d, ctxOf('ownerV2')).anchor.run.id, 'm-fx-owner-9');
  d.confirm = { 'm-fx-owner-9': false };
  d.screening = answers(null);
  let tc = ps.testChoice(d, ctxOf('ownerV2'));
  assert.deepEqual([tc.kind, tc.options, tc.reason], ['timeTrial', ['timeTrial', 'talkTest'], 'cleared']);
  d.testKind = 'talkTest';
  assert.equal(ps.testChoice(d, ctxOf('ownerV2')).kind, 'talkTest', 'the runner may pick the talk test');
  d.screening = answers('chestPain');
  tc = ps.testChoice(d, ctxOf('ownerV2'));
  assert.deepEqual([tc.kind, tc.options, tc.reason], ['talkTest', ['talkTest'], 'screening'], 'a "yes": no time trial option at all');
  d.screening = answers(null).map(() => null);
  assert.equal(ps.testChoice(d, ctxOf('ownerV2')).kind, 'talkTest', 'unanswered never schedules an all-out test');
  // the stored screening is used when the step is not shown
  const beg = ps.draftFromState(F.beginner, { today: F.TODAY.beginner });
  assert.deepEqual(ps.testChoice(beg, ctxOf('beginner')).options, ['talkTest']);
  assert.equal(ps.effectiveScreening(beg, Object.assign(ctxOf('beginner'), { steps: ['running'] })), 'notCleared', 'beginner fixture has one "yes"');
});

test('testDays: the planner test window from tomorrow, no test within 2 days after a hard run (D10)', () => {
  const runs = [{ id: 'a', date: '2026-11-28', type: 'intervals', distance: 8, movingSeconds: 2600, effort: 8 }];
  const pick = ps.testDays('2026-11-27', { days: [1, 3, 6], runs });
  assert.equal(pick.days.length, 9, 'Friday: tomorrow up to the Sunday of plan week 1 (VeyvoPlanner.testWindow)');
  assert.equal(pick.days[0].date, '2026-11-28', 'from tomorrow');
  assert.equal(pick.days[8].date, '2026-12-06');
  assert.equal(ps.testDays('2026-11-23', { days: [1], runs: [] }).days.length, 13, 'Monday: 13 days, within the 14-day limit');
  assert.equal(ps.testDays('2026-11-27', { days: [1], runs: [], count: 14 }).days.length, 14, 'count overrides');
  const by = Object.fromEntries(pick.days.map(x => [x.date, x]));
  assert.equal(by['2026-11-29'].blocked, true, 'Sunday is the day after the intervals');
  assert.equal(by['2026-11-30'].blocked, true, 'Monday is 2 days after');
  assert.equal(by['2026-12-01'].blocked, false);
  assert.equal(pick.preferred, '2026-12-01', 'the first free running day (Tuesday)');
  const late = ps.testDays('2026-11-27', { days: [1, 3, 6], runs: [], raceDate: '2026-12-13', kind: 'timeTrial' });
  assert.equal(late.days.find(x => x.date === '2026-12-03').race, true, '10 days before the race');
  assert.equal(ps.testDays('2026-11-27', { days: [1], runs: [], raceDate: '2026-12-06', kind: 'timeTrial' }).preferred, null, 'no day left');
  assert.ok(ps.testDays('2026-11-27', { days: [1], runs: [], raceDate: '2026-12-13', kind: 'talkTest' }).preferred, 'a talk test only stays off the eve');
  assert.equal(ps.testDays('2026-11-27', { days: [6], runs: [] }).preferred, '2026-11-29', 'R12: the ui-plan flow books the TT on Sun 29. 11.');
});

test('validateStep: required answers per step, race date in the future, time format', () => {
  const today = '2026-11-27';
  const d = ps.draftFromState(F.ownerV2, { today });
  assert.deepEqual(ps.validateStep('goal', d, { today }), {});
  assert.deepEqual(ps.validateStep('goal', Object.assign({}, d, { raceDate: '2026-11-20' }), { today }), { raceDate: 'race-date-past' });
  assert.deepEqual(ps.validateStep('goal', Object.assign({}, d, { raceDate: '2028-06-01' }), { today }), { raceDate: 'raceDateFar' });
  assert.deepEqual(ps.raceDateRange(today), { min: '2026-12-07', max: '2028-01-23' }, 'the plan starts 30. 11. and has 2 to 60 weeks');
  assert.deepEqual(ps.validateStep('goal', Object.assign({}, d, { raceDate: '2026-12-06' }), { today }), { raceDate: 'raceDateSoon' });
  assert.deepEqual(ps.validateStep('goal', Object.assign({}, d, { raceDate: '2026-12-07' }), { today }), {});
  assert.deepEqual(ps.validateStep('goal', Object.assign({}, d, { preset: '10', target: '20:00' }), { today }), { target: 'target-implausible' }, 'faster than the world record');
  assert.deepEqual(ps.validateStep('goal', Object.assign({}, d, { target: '20:xx' }), { today }), { target: 'targetFormat' });
  assert.deepEqual(ps.validateStep('goal', Object.assign({}, d, { preset: 'custom', customKm: '0' }), { today }), { distance: 'goal-distance-invalid' });
  assert.deepEqual(ps.validateStep('goal', Object.assign({}, d, { preset: 'fitness', target: 'junk' }), { today }), {}, 'Kondice ignores the target');
  assert.deepEqual(ps.validateStep('running', d, { today }), { level: 'levelRequired', weeklyHours: 'hoursRequired', injury: 'injuryRequired' });
  const full = Object.assign({}, d, { level: 'runner', weeklyHours: 'lt5', injury: false });
  assert.deepEqual(ps.validateStep('running', full, { today }), {});
  assert.deepEqual(ps.validateStep('health', full, { today }), { screening: 'screeningUnanswered' });
  assert.deepEqual(ps.validateStep('health', Object.assign({}, full, { screening: answers('heart') }), { today }), {});
});

test('profilePatch / intakePatch: v3 goal fields, the stored half value is kept, Kondice clears the race date', () => {
  const half = F.halfRunner;
  const d = ps.draftFromState(half, { today: F.TODAY.halfRunner });
  assert.deepEqual(ps.profilePatch(d, half.profile), { days: [1, 3, 5, 6], goalType: 'race', goalDistanceKm: 21.098, raceDate: '2027-04-11', targetSeconds: 7200 });
  d.preset = 'fitness';
  assert.deepEqual(ps.profilePatch(d, half.profile), { days: [1, 3, 5, 6], goalType: 'fitness', raceDate: null });
  assert.deepEqual(ps.intakePatch(Object.assign(d, { level: 'runner', weeklyKm: 40, longestKm: 14, weeklyHours: 'lt5', injury: false }), '2026-12-01'),
    { level: 'runner', weeklyKm: 40, longestKm: 14, weeklyHours: 'lt5', injury: false, at: '2026-12-01', weeklyKmAt: '2026-12-01', longestKmAt: '2026-11-01' },
    'a longest run taken from the log keeps the day it was run');
  // the runner typed another value: from today
  assert.equal(ps.intakePatch(Object.assign({}, d, { longestKm: 15, longestSource: null }), '2026-12-01').longestKmAt, '2026-12-01');
  if (HAS_STORE_V3) {
    const r = Store.setProfile(F.ownerV2, ps.profilePatch(Object.assign(ps.draftFromState(F.ownerV2, { today: '2026-11-27' }), { preset: '21.1', raceDate: '2027-04-11', target: '' }), F.ownerV2.profile), { today: '2026-11-27' });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(r.state.profile.raceDate, '2027-04-11');
    assert.equal(r.state.profile.goalDistanceKm, 21.1);
  }
});

test('summary(halfRunner): plan length, phases, first weeks and the prediction from the engine', { skip: !HAS_ENGINE && 'VeyvoPlanner (WP-B) not present yet' }, () => {
  const s = F.halfRunner;
  const today = '2026-11-27';
  s.training = F.emptyTraining();
  s.training.safety = F.halfRunner.training.safety;
  s.runHistory = s.runHistory.filter(r => r.date < today);
  const d = ps.draftFromState(s, { today });
  Object.assign(d, { level: 'runner', weeklyKm: 40, longestKm: 14, weeklyHours: 'lt5', injury: false, testDate: '2026-11-29' });
  const sm = ps.summary(d, { state: s, today, locale: 'cs', reason: 'settings' });
  assert.equal(sm.ok, true, JSON.stringify(sm.errors));
  assert.equal(sm.weeks, 19);
  assert.equal(sm.startDate, '2026-11-30');
  assert.equal(sm.plan.goal.raceDate, '2027-04-11');
  assert.equal(sm.test.kind, 'timeTrial');
  assert.equal(sm.test.sessionId, 'plan-2026-11-29');
  assert.ok(sm.phases.length >= 3);
  assert.equal(sm.phases.reduce((n, p) => n + p.weeks, 0), 19);
  assert.ok(sm.firstWeeks.length >= 2);
  assert.equal(s.training.plan, null, 'the preview stores nothing');
});

test('no dead ends: every refusal offers what to change, and the change makes a plan', { skip: !HAS_ENGINE && 'no engine' }, () => {
  const s = F.halfRunner;
  const today = '2026-11-27';
  s.training = F.emptyTraining();
  s.training.safety = F.halfRunner.training.safety;
  s.runHistory = s.runHistory.filter(r => r.date < today);
  const base = Object.assign(ps.draftFromState(s, { today }), { level: 'runner', weeklyKm: 12, longestKm: 5, weeklyHours: 'lt5', injury: false, preset: '42.2', target: '' });
  const ctx = { state: s, today, locale: 'cs', reason: 'settings' };
  // runs say 40 km a week; a marathon in 3 weeks is refused
  const unsafe = ps.summary(Object.assign({}, base, { raceDate: '2026-12-20' }), ctx);
  assert.equal(unsafe.ok, false);
  assert.equal(unsafe.errors[0].code, 'raceUnsafe');
  const fx = ps.fixesFor(unsafe.errors);
  assert.ok(fx.date && fx.goals.includes('fitness'));
  for (const fix of fx.dates.map(date => ({ date })).concat(fx.goals.map(goal => ({ goal })))) {
    const d = ps.applyFix(Object.assign({}, base, { raceDate: '2026-12-20' }), fix);
    const ok = ps.summary(d, ctx);
    assert.equal(ok.ok, true, JSON.stringify(fix) + ' ' + JSON.stringify(ok.errors));
  }
  for (const code of ['raceTooSoon', 'raceTooFar', 'raceDatePast', 'raceUnsafe']) assert.ok(ps.fixesFor([{ code, params: {} }]).goals.includes('fitness'), code);
  assert.equal(ps.fixesFor([{ code: 'beginnerDays', params: {} }]).days, true);
  assert.equal(ps.fixesFor([{ code: 'test-date-blocked', params: {} }]).test, true);
});

test('firstTest: what the planner really schedules decides the first-session step', { skip: !HAS_ENGINE && 'no engine' }, () => {
  const s = F.halfRunner;
  const today = '2026-11-27';
  s.training = F.emptyTraining();
  s.training.safety = F.halfRunner.training.safety;
  s.runHistory = [];
  const ctx = { state: s, today, locale: 'cs', reason: 'settings' };
  const d = Object.assign(ps.draftFromState(s, { today }), { level: 'runner', weeklyKm: 40, longestKm: 14, weeklyHours: 'lt5', injury: false });
  assert.equal(ps.firstTest(d, ctx).kind, 'timeTrial');
  const small = ps.firstTest(Object.assign({}, d, { preset: '5', target: '', raceDate: '', weeklyKm: 8, longestKm: 3 }), ctx);
  assert.deepEqual([small.kind, small.reason], ['talkTest', 'volume'], '3 km runs: no 5 km all-out');
  const near = ps.firstTest(Object.assign({}, d, { preset: '10', target: '', raceDate: '2026-12-07' }), ctx);
  assert.equal(near.kind, null, 'no test fits before a race in ten days');
  assert.equal(near.reason, 'noRoom');
});

test('planInput + app.plan.createState: one pure write (intake, screening, plan, initial paces from a race)', { skip: !(HAS_ENGINE && HAS_STORE_V3) && 'engine or v3 store not present yet' }, () => {
  const s = F.marathonLowVolume;
  const today = '2026-11-28';
  s.training = F.emptyTraining();
  s.runHistory = s.runHistory.filter(r => r.date < today);
  const d = ps.draftFromState(s, { today });
  Object.assign(d, { level: 'runner', weeklyKm: 22, longestKm: 12, weeklyHours: 'lt5', injury: true, screening: answers(null) });
  const steps = ps.stepsFor(d, { state: s, today });
  const create = draft => globalThis.VeyvoUI.app.plan.createState(s, ps.planInput(draft, { state: s, today, steps }), today);
  const r = create(d);
  if (!r.ok) { // too little time for this marathon: refused with an earliest date
    assert.equal(r.errors[0].code, 'raceUnsafe', JSON.stringify(r.errors));
    Object.assign(d, ps.applyFix(d, { date: r.errors[0].params.earliestRaceDate }));
  }
  const ok = create(d);
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(ok.state.training.plan.status, 'active');
  assert.equal(ok.state.training.intake.injury, true);
  assert.equal(ok.state.training.safety.screening.cleared, true);
  assert.equal(ok.state.training.safety.firstMarathonAdvice, today, 'first marathon advice recorded');
  assert.equal(ok.state.training.fitness.length, 1, 'the half marathon anchors the plan: initial paces accepted');
  assert.equal(ok.state.training.fitness[0].source, 'initial');
  assert.equal(ok.state.training.fitness[0].fromMeters, 21097.5, 'with the basis of its paces');
  const none = create(Object.assign({}, d, { noRace: true }));
  assert.equal(none.state.training.fitness.length, 0, '"Nemám závod": nothing accepted');
  assert.deepEqual(none.state.runHistory, s.runHistory, 'and no run changed');
  assert.equal(s.training.plan, null, 'input state untouched');
});

test('B1: a declared longest run or weekly km older than 30 days is asked again, never prefilled or dated anew', () => {
  const intake = { level: 'runner', weeklyKm: 45, longestKm: 18, weeklyHours: 'lt5', injury: false, at: '2026-09-21' };
  const state = Store.migrate(Object.assign({}, Store.DEFAULT_STATE(), { training: Object.assign(Store.DEFAULT_TRAINING(), { intake }) }));
  const draft = ps.draftFromState(state, { today: '2026-10-28' });
  assert.deepEqual([draft.weeklyKm, draft.longestKm], [null, null]);
  assert.deepEqual([draft.weeklyOld, draft.longestOld], [{ km: 45, at: '2026-09-21' }, { km: 18, at: '2026-09-21' }], 'shown with the day it was entered');
  assert.equal(ps.intakePatch(draft, '2026-10-28').longestKm, null);
  assert.deepEqual(ps.validateStep('running', Object.assign({}, draft), { today: '2026-10-28' }), { weeklyKm: 'weeklyKmRequired' });
  // changing another answer (Settings › Čas na běhání) does not make it fresh
  const edited = Store.setIntake(state, { weeklyHours: '5to8' }, { today: '2026-10-28' }).state;
  assert.equal(edited.training.intake.at, '2026-10-28');
  assert.deepEqual([Store.intakeDate(edited.training.intake, 'longestKm'), Store.intakeDate(edited.training.intake, 'weeklyKm')], ['2026-09-21', '2026-09-21']);
  assert.equal(ps.draftFromState(edited, { today: '2026-10-28' }).longestKm, null);
  assert.deepEqual([Store.freshIntake(edited.training.intake, '2026-10-28').longestKm, Store.freshIntake(edited.training.intake, '2026-10-21').longestKm], [null, 18]);
  // 30 days: still prefilled, with its own date, and saving it untouched keeps that date
  const fresh = ps.draftFromState(state, { today: '2026-10-21' });
  assert.deepEqual([fresh.longestKm, fresh.longestSource, fresh.longestAt], [18, 'intake', '2026-09-21']);
  const again = Store.setIntake(state, ps.intakePatch(fresh, '2026-10-21'), { today: '2026-10-21' }).state.training.intake;
  assert.deepEqual([again.at, again.longestKmAt, again.weeklyKmAt], ['2026-10-21', '2026-09-21', '2026-09-21']);
  // the dates survive a save, a backup and a merge; without one nothing is known
  assert.deepEqual(Store.migrate(JSON.parse(JSON.stringify(edited))).training.intake, edited.training.intake);
  assert.equal(ps.draftFromState(Store.migrate(Object.assign({}, state, { training: Object.assign({}, state.training, { intake: Object.assign({}, intake, { at: null }) }) })), { today: '2026-09-22' }).longestKm, null);
  // entered again today: the new answer is from today
  const typed = Store.setIntake(edited, { longestKm: 18, longestKmAt: '2026-10-28' }, { today: '2026-10-28' }).state.training.intake;
  assert.equal(Store.intakeDate(typed, 'longestKm'), '2026-10-28');
  assert.equal(Store.setIntake(edited, { longestKm: 12, longestKmAt: '2099-01-01' }, { today: '2026-10-28' }).state.training.intake.longestKmAt, undefined, 'never a date in the future');
  assert.deepEqual(Store.setIntake(edited, { longestKm: 12, longestKmAt: 'soon' }, { today: '2026-10-28' }).errors, ['intake-invalid']);
});

test('fixesFor: the minimum days, a doctor first and the age are no dead ends', () => {
  assert.deepEqual(ps.fixesFor([{ code: 'minDays', params: { goal: 'marathon', need: 3, days: 1, alternatives: ['10k', 'fitness'] } }]),
    { date: false, days: true, test: false, doctor: false, birthYear: false, dates: [], goals: ['10k', 'fitness'] });
  const doctor = ps.fixesFor([{ code: 'doctorFirst', params: { answers: ['heart'], alternatives: ['10k', '5k', 'fitness'] } }]);
  assert.deepEqual([doctor.doctor, doctor.goals], [true, ['10k', '5k', 'fitness']]);
  assert.equal(ps.fixesFor([{ code: 'ageMin', params: { min: 18, age: 13 } }]).birthYear, true);
  const draft = ps.draftFromState(F.halfRunner, { today: F.TODAY.halfRunner });
  assert.equal(ps.planInput(draft, { state: F.halfRunner, today: F.TODAY.halfRunner }).doctorConfirmed, undefined);
  assert.equal(ps.planInput(ps.applyFix(draft, { doctor: true }), { state: F.halfRunner, today: F.TODAY.halfRunner }).doctorConfirmed, true);
});
