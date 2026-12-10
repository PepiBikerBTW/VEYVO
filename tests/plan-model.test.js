// Můj plán page (src/ui/plan.js): the pure model half and the 'plan' i18n namespace.
// The page module exports its model under Node (module.exports) and skips the DOM part.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

globalThis.VeyvoFormat = require('../src/core/format.js');
globalThis.VeyvoI18n = require('../src/core/i18n.js');
globalThis.VeyvoRuns = require('../src/core/runs-model.js');
globalThis.VeyvoStore = require('../src/core/store.js');
globalThis.VeyvoWorkouts = require('../src/core/workouts.js');
globalThis.VeyvoTraining = require('../src/training-context.js');
globalThis.VeyvoPlatform = require('../src/platform.js');
for (const file of ['dom.js', 'icons.js', 'motion.js', 'charts.js', 'app.js']) require(path.join(__dirname, '..', 'src', 'ui', file));
const plan = require('../src/ui/plan.js');
const I18n = globalThis.VeyvoI18n, Runs = globalThis.VeyvoRuns, Workouts = globalThis.VeyvoWorkouts, Training = globalThis.VeyvoTraining;

const TODAY = '2026-11-27'; // Friday
const PROFILE = { name: 'Pepa', goalDistanceKm: 5, targetSeconds: 1200, days: [1, 6], onboarded: true };
const run = (date, type, distance, movingSeconds, effort) => ({ id: 'm-' + date, source: 'manual', date, type, distance, movingSeconds, effort, note: '' });
const RUNS = [run('2026-11-10', 'run', 5, 1290, 9), run('2026-11-21', 'long', 12, 4180, 6), run('2026-11-24', 'run', 5, 1262, 9)];
const PACES = Workouts.derivePaces({ best5kSeconds: 1262, targetSeconds: 1200 });
const LIBRARY = Workouts.library(PACES, { locale: 'cs' });
const tpl = id => LIBRARY.find(t => t.id === id);

test('plan i18n namespace is complete in Czech and English', () => {
  const report = I18n.audit('plan');
  assert.deepEqual(report.missing, { cs: [], en: [] });
  assert.deepEqual(report.incompletePlurals, []);
  assert.deepEqual(report.placeholderMismatch, []);
  I18n.setLocale('cs');
  assert.equal(I18n.t('plan.week.ago', { n: 2 }), 'Před 2 týdny');
  assert.equal(I18n.t('plan.week.ahead', { n: 5 }), 'Za 5 týdnů');
  assert.equal(I18n.t('plan.week.ahead', { n: 1 }), 'Za 1 týden');
  I18n.setLocale('en');
  assert.equal(I18n.t('plan.week.ago', { n: 1 }), '1 week ago');
  I18n.setLocale('cs');
});

test('plan texts contain no glyph icons or arrows (SVG icons only)', () => {
  const glyphs = /[←-⇿⌀-⏿■-➿⬀-⯿\u{1F000}-\u{1FAFF}]/u;
  const walk = (value, where) => {
    if (typeof value === 'string') assert.doesNotMatch(value, glyphs, where);
    else if (value && typeof value === 'object') Object.keys(value).forEach(k => walk(value[k], where + '.' + k));
  };
  walk(plan.MESSAGES, 'plan');
});

test('buildWeek: availability is checked before past-ness (past rest days read "Volno")', () => {
  const nextRun = Training.nextRunAfterRun(RUNS[2], PROFILE.days, TODAY, RUNS[2]);
  assert.equal(nextRun.date, '2026-11-29');
  const week = plan.buildWeek(Runs.sortRuns(RUNS), { todayKey: TODAY, profile: PROFILE, nextRun, planned: [], offset: 0 });
  assert.equal(week.monday, '2026-11-23');
  assert.equal(week.sunday, '2026-11-29');
  const by = Object.fromEntries(week.days.map(d => [d.date, d]));
  assert.equal(by['2026-11-23'].status, 'rest', 'past Monday is a rest day, not "Bez záznamu"');
  assert.equal(by['2026-11-23'].canLog, false);
  assert.equal(by['2026-11-24'].status, 'done');
  assert.equal(by['2026-11-24'].canLog, false);
  assert.equal(by['2026-11-24'].canAddAnother, true);
  assert.equal(by['2026-11-27'].status, 'rest', 'today is Friday, a rest day');
  assert.equal(by['2026-11-27'].isToday, true);
  assert.equal(by['2026-11-27'].canLog, false, 'no "+" on a rest day');
  assert.equal(by['2026-11-29'].status, 'planned');
  assert.equal(by['2026-11-29'].engine.distanceKm, nextRun.distanceKm);
  assert.equal(by['2026-11-29'].canLog, false, 'no "+" in the future');
  assert.deepEqual(week.summary, { count: 1, distanceKm: 5, movingSeconds: 1262, plannedCount: 1 });
});

test('buildWeek: unlogged past running day, today running day, library session overrides the engine', () => {
  const profile = Object.assign({}, PROFILE, { days: [0, 1, 4, 6] }); // Mon, Tue, Fri, Sun
  const nextRun = { kind: 'easy', date: '2026-11-29', distanceKm: 3, paceFast: 305, paceSlow: 365 };
  const planned = [{ date: '2026-11-29', templateId: 'intervals400' }, { date: '2026-11-25', templateId: 'threshold' }];
  const week = plan.buildWeek(RUNS, { todayKey: TODAY, profile, nextRun, planned, offset: 0 });
  const by = Object.fromEntries(week.days.map(d => [d.date, d]));
  assert.equal(by['2026-11-23'].status, 'unlogged');
  assert.equal(by['2026-11-23'].canLog, true);
  assert.equal(by['2026-11-27'].status, 'today');
  assert.equal(by['2026-11-27'].canLog, true);
  assert.equal(by['2026-11-29'].status, 'session');
  assert.equal(by['2026-11-29'].engine, null, 'the session replaces the suggested easy run');
  assert.equal(by['2026-11-25'].status, 'missed', 'a past session without a run');
  assert.equal(by['2026-11-25'].canLog, true, 'a missed session day can still get its result');
  assert.equal(by['2026-11-28'].status, 'rest');
  assert.equal(week.summary.plannedCount, 1);
});

test('week offsets: whole Monday weeks, clamped to ±52', () => {
  assert.equal(plan.weekOffsetOf('2026-11-23', TODAY), 0);
  assert.equal(plan.weekOffsetOf('2026-11-29', TODAY), 0);
  assert.equal(plan.weekOffsetOf('2026-11-22', TODAY), -1);
  assert.equal(plan.weekOffsetOf('2026-12-07', TODAY), 2);
  assert.equal(plan.weekOffsetOf('not-a-date', TODAY), 0);
  assert.equal(plan.clampOffset(80), 52);
  assert.equal(plan.clampOffset(-80), -52);
  assert.equal(plan.clampOffset('3'), 3);
  const far = plan.buildWeek(RUNS, { todayKey: TODAY, profile: PROFILE, offset: 999 });
  assert.equal(far.offset, 52);
  assert.equal(far.monday, Runs.addDays('2026-11-23', 52 * 7));
});

test('scheduleCandidates: 14 days from today, prefers the first free running day', () => {
  const nextRun = { kind: 'easy', date: '2026-11-29' };
  const pick = plan.scheduleCandidates(TODAY, { profile: PROFILE, planned: [{ date: '2026-11-29', templateId: 'easy' }], nextRun, runs: RUNS });
  assert.equal(pick.days.length, 14);
  assert.equal(pick.days[0].date, TODAY);
  assert.equal(pick.days[0].isToday, true);
  assert.equal(pick.days[13].date, '2026-12-10');
  assert.equal(pick.days[2].session.templateId, 'easy');
  assert.equal(pick.days[2].isEngine, true);
  assert.equal(pick.days[pick.preferred].date, '2026-12-01', 'Sunday has a session, so the next Tuesday');
  const none = plan.scheduleCandidates(TODAY, { profile: { days: [] } });
  assert.equal(none.preferred, 0, 'no days set = every day is a running day');
});

test('workoutStats: exact sums when possible, documented estimate otherwise', () => {
  const easy = plan.workoutStats(tpl('easy').workout, PACES);
  assert.deepEqual(easy.distance, { meters: 5000, approx: false });
  assert.equal(easy.time.approx, true);
  assert.equal(easy.time.seconds, Math.round(5 * (305 + 365) / 2));
  assert.deepEqual(easy.target, { fast: 305, slow: 365 });

  const reps = plan.workoutStats(tpl('intervals400').workout, PACES);
  assert.equal(reps.distance.approx, true);
  assert.deepEqual(reps.target, { fast: 230, slow: 237 });

  const test5k = plan.workoutStats(tpl('test5k').workout, PACES);
  const est = Workouts.estimate(tpl('test5k').workout, { easyPaceSecPerKm: 335 });
  assert.equal(test5k.time.seconds, Math.round(est.seconds + 5 * (1262 / 5 - 335)), 'the all-out 5 km is timed at the best 5 km pace');
  assert.deepEqual(test5k.target, { label: 'Naplno' });

  const byFeel = plan.workoutStats(Workouts.library(null)[0].workout, null);
  assert.deepEqual(byFeel.distance, { meters: 5000, approx: false });
  assert.equal(byFeel.time, null, 'no pace known, no invented duration');
  assert.equal(plan.workoutStats({ steps: [] }, PACES), null);
});

test('paceBasis: the formula behind each library pace', () => {
  assert.deepEqual(plan.paceBasis('intervals400', PACES), { rule: 'rep400', from: 'goal', time: 1200, pace: 240, approx: false, diff: { lo: -10, hi: -3 } });
  assert.deepEqual(plan.paceBasis('intervals1k', PACES), { rule: 'rep1k', from: 'goal', time: 1200, pace: 240, approx: false, diff: { lo: 0, hi: 5 } });
  assert.deepEqual(plan.paceBasis('threshold', PACES), { rule: 'threshold', from: 'best', time: 1262, pace: 250, approx: true, diff: { lo: 8, hi: 15 } });
  assert.deepEqual(plan.paceBasis('easy', PACES), { rule: 'easy', from: 'best', time: 1262, pace: 1262 / 5, approx: false, diff: { lo: Math.round(305 - 1262 / 5), hi: Math.round(365 - 1262 / 5) } });
  assert.deepEqual(plan.paceBasis('test5k', PACES), { rule: 'test' });
  assert.deepEqual(plan.paceBasis('easy', null), { rule: 'byFeel' });
  assert.deepEqual(plan.paceBasis('easy', PACES, false), { rule: 'byFeel' });
  const goalOnly = Workouts.derivePaces({ best5kSeconds: null, targetSeconds: 1200 });
  assert.deepEqual(plan.paceBasis('threshold', goalOnly), { rule: 'threshold', from: 'goalPlus', time: 1200, pace: 255, approx: false, diff: { lo: 8, hi: 15 } });
  const bestOnly = Workouts.derivePaces({ best5kSeconds: 1262, targetSeconds: null });
  assert.equal(plan.paceBasis('intervals400', bestOnly).from, 'best');
});

test('paceContext: target range, goal pace and best 5 km pace on one track', () => {
  const c = plan.paceContext({ fast: 305, slow: 365 }, PACES);
  assert.ok(c.lo <= 240 && c.hi >= 365);
  assert.equal(c.goalPace, 240);
  assert.equal(c.bestPace, 1262 / 5);
  assert.ok(c.goal < c.best && c.best < c.band.from && c.band.from < c.band.to && c.band.to <= 1);
  assert.equal(plan.paceContext(null, PACES), null);
  assert.equal(plan.paceContext({ fast: 300, slow: 300 }, PACES), null);
  const noData = plan.paceContext({ fast: 305, slow: 365 }, null);
  assert.equal(noData.goal, null);
  assert.equal(noData.best, null);
});

test('profileBlocks: repeats expanded, faster steps taller', () => {
  const blocks = plan.profileBlocks(tpl('intervals400').workout, { easyPace: 335, refPace: 240 });
  assert.equal(blocks.length, 1 + 6 * 2 + 1);
  assert.equal(blocks[0].intensity, 'warmup');
  assert.equal(blocks[1].intensity, 'active');
  assert.ok(blocks[1].level > blocks[0].level && blocks[1].level > blocks[2].level);
  assert.ok(blocks.every(b => b.seconds > 0 && b.level > 0 && b.level <= 1));
});

test('prefill and logDate for "Zapsat výsledek"', () => {
  assert.deepEqual(plan.prefill({ nextRun: { kind: 'easy', distanceKm: 3 } }), { type: 'easy', distance: 3 });
  assert.deepEqual(plan.prefill({ nextRun: { kind: 'easy', returnAfterBreak: true, distanceKm: 3.5 } }), { type: 'easy' });
  assert.deepEqual(plan.prefill({ templateId: 'test5k' }), { type: 'test5k', distance: 5 });
  const stats = plan.workoutStats(tpl('threshold').workout, PACES);
  const p = plan.prefill({ templateId: 'threshold', stats });
  assert.equal(p.type, 'tempo');
  assert.equal(p.distance, Math.round(stats.distance.meters / 100) / 10);
  assert.equal(plan.logDate('2026-11-29', TODAY), TODAY, 'never a future date');
  assert.equal(plan.logDate('2026-11-24', TODAY), '2026-11-24');
  assert.equal(plan.logDate(null, TODAY), TODAY);
  assert.equal(plan.runTypeOf('intervals1k'), 'intervals');
  assert.equal(plan.runTypeOf('unknown'), 'easy');
});

// ---------------------------------------------------------------- 0.6 plan page helpers (docs/plan-engine.md)

const FX = require('./fixtures/plan-states.js');

test('plan texts: English has no Czech, banned words never appear', () => {
  const czech = /[áčďéěíňóřšťúůýžÁČĎÉĚÍŇÓŘŠŤÚŮÝŽ]/;
  const strings = (value, out) => { if (typeof value === 'string') out.push(value); else if (value && typeof value === 'object') Object.values(value).forEach(v => strings(v, out)); return out; };
  for (const s of strings(plan.MESSAGES.en, [])) assert.doesNotMatch(s, czech, 'English: ' + s);
  for (const s of strings(plan.MESSAGES, [])) assert.doesNotMatch(s, /výběh|indiánsk|VDOT/i, s);
  assert.equal(plan.MESSAGES.cs.flag.outOfRange, 'mimo ověřený rozsah');
  assert.equal(plan.MESSAGES.cs.proposal.accept, 'Potvrdit nová tempa');
  assert.equal(plan.MESSAGES.cs.proposal.decline, 'Ponechat současná');
  I18n.setLocale('cs');
  assert.equal(I18n.t('plan.header.weeksLeft', { n: 19 }), 'za 19 týdnů');
  assert.equal(I18n.t('plan.header.weeksLeft', { n: 2 }), 'za 2 týdny');
});

/** A Materialized plan (contract §4 shape) for halfRunner week 1, as derived.plan would hold it. */
function halfMaterialized() {
  const s = FX.halfRunner;
  const sess = (date, type, runType, key, km, workout) => ({ id: 'plan-' + date, date, type, runType, key, phase: 'base', nameKey: 'planner.session.' + type + '.name', params: { km }, workout, plannedKm: km, plannedMinutes: 50, loadAU: 200, reasons: [] });
  const B = Workouts.build;
  const easyW = { id: 'plan-2026-12-01', name: 'Lehký běh 8 km', source: 'plan', date: '2026-12-01', steps: [B.step('active', B.distance(8000), B.pace(363, 402))] };
  return {
    status: 'active', currentWeek: 0, today: null, next: null, events: [],
    weeks: s.training.plan.weeks.map((w, i) => ({
      start: w.start, index: i, phase: w.phase, kind: w.kind, targetKm: w.plannedKm, doneKm: i === 0 ? 0 : 0,
      reasons: i === 0 ? [{ code: 'volumeFollows', params: { target: 40, done: 37 } }] : [],
      days: i === 0 ? [
        { date: '2026-11-30', session: null, runIds: [], status: 'rest' },
        { date: '2026-12-01', session: sess('2026-12-01', 'easy', 'easy', false, 8, easyW), runIds: [], status: 'today' },
        { date: '2026-12-03', session: sess('2026-12-03', 'tempo', 'tempo', true, 9, null), runIds: [], status: 'planned' }
      ] : []
    }))
  };
}

test('weekView: plan sessions overlay the week, the engine suggestion is not shown, targets and reasons carried', () => {
  const s = FX.halfRunner;
  const runs = Runs.sortRuns(s.runHistory);
  const mat = halfMaterialized();
  const nextRun = Training.nextRunAfterRun(runs[runs.length - 1], s.profile.days, '2026-12-01', null);
  const week = plan.weekView(runs, { todayKey: '2026-12-01', profile: s.profile, nextRun, planned: [], offset: 0, plan: mat });
  assert.equal(week.monday, '2026-11-30');
  assert.deepEqual(week.plan, { index: 0, phase: 'base', kind: 'build', targetKm: 40, doneKm: 0, reasons: [{ code: 'volumeFollows', params: { target: 40, done: 37 } }], tuneUp: false });
  const by = Object.fromEntries(week.days.map(d => [d.date, d]));
  assert.equal(by['2026-12-01'].status, 'today');
  assert.equal(by['2026-12-01'].plan.session.type, 'easy');
  assert.equal(by['2026-12-01'].canLog, true);
  assert.equal(by['2026-12-03'].status, 'planned');
  assert.equal(by['2026-12-03'].plan.session.key, true);
  assert.ok(week.days.every(d => !d.engine), 'with a plan the engine suggestion is not drawn');
  assert.equal(week.summary.plannedCount, 2);
  // a first test in the pre-week (R12) is drawn on its day although no stored week holds it
  const pre = Object.assign({}, mat, { next: { id: 'plan-2026-11-29', date: '2026-11-29', type: 'timeTrial', runType: 'test5k', key: true, workout: null } });
  const preWeek = plan.weekView(runs.filter(r => r.date < '2026-11-29'), { todayKey: '2026-11-27', profile: s.profile, nextRun: null, planned: [], offset: 0, plan: pre });
  assert.equal(preWeek.days.find(d => d.date === '2026-11-29').plan.session.type, 'timeTrial');
  assert.equal(preWeek.days.find(d => d.date === '2026-11-29').status, 'planned');
  // previous week: outside the plan -> no overlay, the history stays
  const prev = plan.weekView(runs, { todayKey: '2026-12-01', profile: s.profile, nextRun, planned: [], offset: -1, plan: mat });
  assert.equal(prev.plan, null);
  assert.ok(prev.summary.count >= 5);
  // a library session booked on a plan day wins that day
  const booked = plan.weekView(runs, { todayKey: '2026-12-01', profile: s.profile, nextRun, planned: [{ date: '2026-12-03', templateId: 'threshold', template: null, workout: null }], offset: 0, plan: mat });
  assert.equal(booked.days.find(d => d.date === '2026-12-03').status, 'session');
  // no plan: identical to buildWeek
  assert.deepEqual(plan.weekView(runs, { todayKey: '2026-12-01', profile: s.profile, nextRun, planned: [], offset: 0, plan: null }).days.map(d => d.status),
    plan.buildWeek(runs, { todayKey: '2026-12-01', profile: s.profile, nextRun, planned: [], offset: 0 }).days.map(d => d.status));
});

test('paceRows / proposalRows: E, M, HM, 10K, T, I, R from zones; the from -> to table for E/T/I/M', () => {
  const zones = { score: 38.31, easy: { fast: 363, slow: 402 }, marathon: 374, half: 337, tenK: 317, fifteenK: 328, threshold: 317, interval: { fast: 285, slow: 291 }, rep: 264, hr: null };
  assert.deepEqual(plan.paceRows(zones).map(r => [r.key, r.fast, r.slow]), [
    ['easy', 363, 402], ['marathon', 374, null], ['half', 337, null], ['tenK', 317, null], ['threshold', 317, null], ['interval', 285, 291], ['rep', 264, null]
  ]);
  assert.deepEqual(plan.paceRows(null), []);
  const after = Object.assign({}, zones, { easy: { fast: 350, slow: 388 }, threshold: 305 });
  const rows = plan.proposalRows({ zonesBefore: zones, zonesAfter: after });
  assert.deepEqual(rows.map(r => r.key), ['easy', 'threshold', 'interval', 'marathon']);
  assert.equal(rows[1].from.fast, 317);
  assert.equal(rows[1].to.fast, 305);
});

test('sessionStats: the planner numbers are the only distance and time of a plan session (M1)', () => {
  const B = Workouts.build;
  const open = { type: 'easy', plannedKm: 8.5, plannedMinutes: 54, workout: { id: 'plan-x', name: 'x', source: 'plan', steps: [B.step('active', B.distance(8500), B.open(), 'Lehce')] } };
  assert.deepEqual(plan.sessionStats(open), { distance: { meters: 8500, approx: false }, time: { seconds: 3240, approx: true }, target: null, hr: null });
  const hr = { type: 'easy', plannedKm: 6, plannedMinutes: 40, workout: { id: 'plan-y', name: 'y', steps: [B.step('active', B.time(2400), B.hr(60, 146))] } };
  assert.deepEqual(plan.sessionStats(hr), { distance: { meters: 6000, approx: true }, time: { seconds: 2400, approx: false }, target: null, hr: 146 });
  // a labelled easy step of a library or engine workout is never timed as an all-out one
  const lib = JSON.parse(JSON.stringify(tpl('easy').workout));
  lib.steps = [B.step('active', B.distance(8500), B.open(), 'Lehce')];
  const stats = plan.workoutStats(lib, PACES);
  assert.ok(stats.time.seconds / 8.5 > PACES.easy.fastSecPerKm, 'easy pace, not the 5 km pace');
  assert.equal(plan.sessionStats({ workout: null }), null);
});

test('libraryFor: no hard sessions for a beginner or after a "yes", no 5 km test when it must not be offered (C1, C2)', () => {
  const list = Workouts.library(PACES, { locale: 'cs' });
  const ids = o => plan.libraryFor(list, o).map(x => x.id);
  const all = list.map(x => x.id);
  assert.deepEqual(ids({}), all);
  assert.deepEqual(ids({ advice: { allowed: true, reasons: [] }, safety: { doctor: false, intensity: 'full' } }), all);
  assert.deepEqual(ids({ advice: { reasons: ['beginner', 'screening'] }, safety: { doctor: false } }), ['easy', 'long']);
  assert.deepEqual(ids({ advice: { reasons: ['screening'] }, safety: { doctor: true, intensity: 'easy' } }), ['easy', 'long']);
  const moderate = ids({ advice: { reasons: ['screening'] }, safety: { doctor: true, intensity: 'moderate' } });
  assert.ok(moderate.includes('threshold') && !moderate.includes('test5k') && !moderate.includes('intervals400'));
  // a test that cannot be run now stays visible, locked, with the reason
  assert.ok(ids({ advice: { reasons: ['planTest'] }, safety: {} }).includes('test5k'));
  assert.deepEqual(['planTest', 'volume', 'break', 'race', 'readiness', 'pain', 'recentHard', 'screening'].map(r => plan.lockOf('test5k', { allowed: false, reasons: [r] })),
    ['planTest', 'volume', 'break', 'race', 'readiness', 'pain', 'recentHard', 'screening']);
  assert.equal(plan.lockOf('test5k', { allowed: false, reasons: ['volume', 'screening'] }), 'screening', 'what the runner can do something about comes first');
  assert.equal(plan.lockOf('test5k', { allowed: false, reasons: ['newReason'] }), 'other', 'an unknown reason still locks it');
  assert.equal(plan.lockOf('test5k', { allowed: true, reasons: [] }), null);
  assert.equal(plan.lockOf('threshold', { allowed: false, reasons: ['screening'] }), null);
  assert.ok(ids({ advice: { reasons: ['screening'] }, safety: { doctor: false } }).includes('test5k'), 'unanswered: shown, but locked behind the questions');
});

test('revertTarget: only after an accepted change, back to the previous score', () => {
  assert.equal(plan.revertTarget(FX.halfRunner.training), null, 'only the initial entry');
  const tr = { fitness: [{ at: '2026-11-29', score: 38.31, source: 'initial' }, { at: '2027-01-03', score: 40.2, source: 'test' }] };
  assert.deepEqual(plan.revertTarget(tr), { from: 40.2, to: 38.31, at: '2027-01-03' });
  tr.fitness.push({ at: '2027-01-04', score: 38.31, source: 'revert' });
  assert.equal(plan.revertTarget(tr), null, 'no revert of a revert');
});

test('mainSet: the repeat block first, else the longest active step; sessionPrefill carries planSessionId', () => {
  const B = Workouts.build;
  const w = { id: 'plan-2026-12-03', name: 'Úseky 5× 1 km', source: 'plan', steps: [
    B.step('warmup', B.time(600)),
    B.repeat(5, [B.step('active', B.distance(1000), B.pace(310, 316)), B.step('recovery', B.time(120))]),
    B.step('cooldown', B.time(600))] };
  assert.equal(plan.mainSet(w).kind, 'repeat');
  assert.equal(plan.mainSet(w).count, 5);
  assert.equal(plan.mainSet({ steps: [B.step('active', B.distance(8000))] }), null, 'a single-step run has no separate main set');
  const tt = { steps: [B.step('warmup', B.time(600)), B.repeat(4, [B.step('active', B.time(20)), B.step('recovery', B.time(40))]), B.step('active', B.distance(5000), null, 'Naplno'), B.step('cooldown', B.time(600))] };
  assert.equal(plan.mainSet(tt).label, 'Naplno', 'the 5 km all-out, not the strides');
  assert.deepEqual(plan.sessionPrefill({ id: 'plan-2026-11-29', type: 'timeTrial', runType: 'test5k', plannedKm: 8 }), { type: 'test5k', planSessionId: 'plan-2026-11-29', distance: 5 });
  assert.deepEqual(plan.sessionPrefill({ id: 'plan-2026-12-01', type: 'easy', runType: 'easy', plannedKm: 8.04 }), { type: 'easy', planSessionId: 'plan-2026-12-01', distance: 8 });
  assert.deepEqual(plan.sessionPrefill(null), { type: 'easy' });
});

test('planHeaderInfo: weeks to the race; Kondice in 4-week blocks; activePlan; displayParams', () => {
  const half = FX.halfRunner;
  assert.deepEqual(plan.planHeaderInfo(half.training.plan, { currentWeek: 0 }, '2026-12-01'),
    { type: 'race', meters: 21097.5, raceDate: '2027-04-11', current: 0, total: 19, over: false, weeksLeft: 18 });
  assert.equal(plan.planHeaderInfo(half.training.plan, { currentWeek: 18, finish: { over: true } }, '2027-05-01').over, true);
  const late = plan.planHeaderInfo(FX.fitnessGoal.training.plan, { currentWeek: 14, weeks: new Array(16), progress: { week: 15, of: null, block: 4, blockWeek: 3 } }, '2027-03-10');
  assert.deepEqual([late.total, late.block, late.weekInBlock], [16, 4, 3], 'a rolling plan counts on past its stored weeks (M13)');
  const fit = FX.fitnessGoal;
  const info = plan.planHeaderInfo(fit.training.plan, { currentWeek: 6 }, '2027-01-13');
  assert.deepEqual([info.type, info.block, info.weekInBlock], ['fitness', 2, 3], '"Kondice · blok 2, týden 3"');
  assert.ok(plan.activePlan(half));
  assert.equal(plan.activePlan(FX.ownerV2), null);
  assert.deepEqual(plan.displayParams({ target: 22.5, done: 20, date: '2026-12-03', code: 'x' }, k => 'D' + k, v => 'N' + v),
    { target: 'N22.5', done: 20, date: 'D2026-12-03', code: 'x' });
});

test('paceBasis: paces from an accepted fitness score start from its 5 km time, and the caption is computed from the numbers shown', () => {
  // the owner after a 20:45 5 km: 5 km pace 4:09, reps from the R and I zones (VeyvoFitness.legacyPaces shape)
  const fit = {
    goalSecPerKm: 240, currentSecPerKm: 249,
    easy: { fastSecPerKm: 353, slowSecPerKm: 378 }, rep400: { fastSecPerKm: 217, slowSecPerKm: 221 },
    rep1k: { fastSecPerKm: 239, slowSecPerKm: 244 }, threshold: { fastSecPerKm: 265, slowSecPerKm: 270 },
    basis: { best5kSeconds: 1245, targetSeconds: 1200, currentFromGoal: false, goalFromBest: false, score: 48, source: 'fitness' }
  };
  const b400 = plan.paceBasis('intervals400', fit);
  assert.deepEqual([b400.from, b400.time, b400.pace, b400.diff], ['fitness', 1245, 249, { lo: -32, hi: -28 }], 'from the fitness 5 km, never from the goal');
  assert.deepEqual(plan.paceBasis('intervals1k', fit).diff, { lo: -10, hi: -5 });
  assert.deepEqual(plan.paceBasis('threshold', fit).diff, { lo: 16, hi: 21 });
  assert.equal(plan.paceBasis('long', fit).from, 'fitness');
  I18n.setLocale('cs');
  assert.equal(I18n.t('plan.basis.diff.faster', { a: 28, b: 32 }), 'o 28–32 s/km rychleji');
  assert.equal(I18n.t('plan.basis.diff.slower', { a: 16, b: 21 }), 'o 16–21 s/km pomaleji');
  for (const loc of ['cs', 'en']) {
    assert.ok(I18n.has('plan.basis.fromFitness', loc), loc);
    assert.ok(!/cílov|goal pace/.test(I18n.t('plan.library.purpose.intervals1k', null, loc)), 'no goal pace in the 1 km blurb (' + loc + ')');
  }
});

test('buildWeek: running days before the first logged run or the plan are never "Bez záznamu"', () => {
  const runs = [run('2026-11-29', 'easy', 8, 2100, 4)];
  assert.equal(plan.trackingSince(runs, '2026-11-29', '2026-11-29'), '2026-11-29');
  assert.equal(plan.trackingSince(runs, '2026-12-05', '2026-12-06'), '2026-11-29', 'the earlier of the two');
  assert.equal(plan.trackingSince([], null, '2026-11-29'), '2026-11-29', 'nothing known: today');
  const profile = Object.assign({}, PROFILE, { days: [1, 3, 5, 6] });
  const since = plan.trackingSince(runs, '2026-11-29', '2026-11-29');
  const week = plan.buildWeek(runs, { todayKey: '2026-11-29', profile, planned: [], offset: 0, since });
  const by = Object.fromEntries(week.days.map(d => [d.date, d]));
  for (const date of ['2026-11-24', '2026-11-26', '2026-11-28']) {
    assert.equal(by[date].status, 'open', date + ' is a running day, not "Not logged"');
    assert.equal(by[date].canLog, true, 'and can still be backfilled');
  }
  const later = plan.buildWeek(runs, { todayKey: '2026-12-06', profile, planned: [], offset: 0, since });
  assert.equal(Object.fromEntries(later.days.map(d => [d.date, d]))['2026-12-01'].status, 'unlogged', 'after it, an empty running day is');
});
