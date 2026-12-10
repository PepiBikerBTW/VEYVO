// Přehled (home) page: i18n completeness and the pure view-model helpers exported as VeyvoUI.home
// (focus session, today headline, derived note tags, next-run figure, planned km this week).
// The derived object is built from the core modules the same way VeyvoUI.app.derived() does.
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
for (const file of ['dom.js', 'icons.js', 'motion.js', 'charts.js', 'app.js', 'home.js']) require(path.join(SRC, 'ui', file));
const Home = globalThis.VeyvoUI.home;
const I18n = globalThis.VeyvoI18n;
const Runs = globalThis.VeyvoRuns, Training = globalThis.VeyvoTraining, Workouts = globalThis.VeyvoWorkouts;
const NB = '\u00a0';

// The owner's demo history (tests/visual/screenshots.cjs), Tue + Sun runner, goal 5 km under 20:00.
const BASE = [
  ['2026-10-27', 'easy', 5.2, 1830, 4], ['2026-10-31', 'intervals', 6.0, 1890, 8], ['2026-11-03', 'long', 10.4, 3650, 6],
  ['2026-11-07', 'tempo', 7.0, 2180, 7], ['2026-11-10', 'run', 5.0, 1290, 9], ['2026-11-14', 'easy', 6.1, 2140, 4],
  ['2026-11-17', 'intervals', 6.5, 2010, 8], ['2026-11-21', 'long', 12.0, 4180, 6], ['2026-11-24', 'run', 5.0, 1262, 9]
];
const runsOf = list => list.map(([date, type, distance, movingSeconds, effort], i) => ({ id: 'm-' + (i + 1), source: 'manual', date, type, distance, movingSeconds, effort, note: '' }));
const PROFILE = { name: 'Pepa', goalDistanceKm: 5, targetSeconds: 1200, days: [1, 6], onboarded: true };

/** Same fields and rules as computeDerived() in src/ui/app.js. */
function derive({ runs = runsOf(BASE), today, profile = PROFILE, recovery = [], planned = [], locale = 'cs' }) {
  I18n.setLocale(locale);
  const sorted = Runs.sortRuns(runs);
  const past = sorted.filter(r => r.date <= today);
  const latestRun = past.length ? past[past.length - 1] : null;
  const findLast = (list, f) => { for (let i = list.length - 1; i >= 0; i--) if (f(list[i])) return list[i]; return null; };
  const baselineRun = findLast(sorted, r => r.type === 'test5k' && Runs.isFiveKAttempt(r)) || findLast(sorted, r => Runs.isFiveKAttempt(r));
  const nextRun = latestRun ? Training.nextRunAfterRun(latestRun, profile.days, today, baselineRun) : null;
  const records = Runs.records(sorted);
  const paces = Workouts.derivePaces({ best5kSeconds: records.fastest5k ? records.fastest5k.value : null, targetSeconds: profile.targetSeconds });
  const library = Workouts.library(paces, { locale });
  const plannedList = planned.map(p => {
    const template = library.find(x => x.id === p.templateId) || null;
    return Object.assign({}, p, { template, workout: template ? Object.assign({}, template.workout, { id: template.workout.id + '-' + p.date, date: p.date }) : null });
  });
  const pForNext = nextRun && nextRun.date ? plannedList.find(p => p.date === nextRun.date) : null;
  const recoveryToday = recovery.find(l => l.date === today) || null;
  return {
    today, locale, profile, runs: sorted, runsDesc: sorted.slice().reverse(), hasRuns: sorted.length > 0, latestRun, baselineRun,
    weekly: Runs.weeklyTotals(sorted, today, 12), goal: Runs.goalProgress(profile, sorted), records, notes: Runs.runNotes(sorted, profile),
    nextRun, nextWorkout: pForNext ? pForNext.workout : (nextRun ? Workouts.fromNextRun(nextRun, profile, { locale }) : null),
    planned: plannedList,
    weekStrip: Runs.weekStrip(sorted, { todayKey: today, profile, nextRun }).map(day => {
      const p = plannedList.find(x => x.date === day.date);
      return p ? Object.assign({}, day, { plannedWorkout: p }) : day;
    }),
    recoveryToday,
    recoveryAdvice: recoveryToday && (recoveryToday.fatigue >= 8 || recoveryToday.soreness >= 7) ? { code: 'rest', fatigue: recoveryToday.fatigue, soreness: recoveryToday.soreness } : null,
    paces, library
  };
}

test('home namespace is complete in Czech and English', () => {
  assert.deepEqual(I18n.audit('home'), { missing: { cs: [], en: [] }, incompletePlurals: [], placeholderMismatch: [] });
});

test('focus session: the engine run on Sunday, with the engine pace range', () => {
  const d = derive({ today: '2026-11-27' });
  const s = Home.focusSession(d);
  assert.equal(s.date, '2026-11-29');
  assert.equal(s.source, 'engine');
  assert.equal(s.distanceKm, 3);
  assert.deepEqual([s.paceFast, s.paceSlow], [305, 365]);
  assert.equal(s.isToday, false);
  assert.equal(s.canLog, false, 'a future run cannot be logged yet');
  assert.equal(s.workout.name, 'Lehký běh 3 km');
});

test('focus session: on the planned day itself the run is today and can be logged', () => {
  const d = derive({ today: '2026-11-29' });
  assert.equal(d.nextRun.date, '2026-12-01', 'derived.nextRun always starts tomorrow');
  const s = Home.focusSession(d);
  assert.equal(s.date, '2026-11-29');
  assert.equal(s.source, 'today');
  assert.equal(s.isToday, true);
  assert.equal(s.canLog, true);
  // once today's run is logged, the next engine run takes over
  const logged = derive({ today: '2026-11-29', runs: runsOf(BASE.concat([['2026-11-29', 'easy', 3.1, 1080, 4]])) });
  assert.equal(Home.focusSession(logged).date, '2026-12-01');
});

test('focus session: a planned library session before the engine date wins; max effort means rest', () => {
  const d = derive({ today: '2026-11-27', planned: [{ date: '2026-11-28', templateId: 'intervals400' }] });
  const s = Home.focusSession(d);
  assert.equal(s.kind, 'planned');
  assert.equal(s.date, '2026-11-28');
  assert.equal(s.type, 'intervals');
  assert.deepEqual(Home.figure(s), { value: '6×400', unit: 'm' });
  const maxed = runsOf(BASE.map((r, i) => i === BASE.length - 1 ? [r[0], r[1], r[2], r[3], 10] : r));
  const rest = derive({ today: '2026-11-26', runs: maxed });
  assert.equal(Home.focusSession(rest).kind, 'rest');
  // the rest verdict after a 10/10 effort (Tuesday 24. 11.) lasts a few days only, then the next run is planned
  const after = Home.focusSession(derive({ today: '2026-11-27', runs: maxed }));
  assert.equal(after.kind, 'easy');
  assert.equal(after.source, 'engine');
  assert.equal(after.date, '2026-11-29');
  assert.equal(Home.focusSession(derive({ today: '2026-11-27', runs: [] })), null);
});

test('today headline: free day, run day, logged, check-in says rest, first launch (Czech typography)', () => {
  let d = derive({ today: '2026-11-27' });
  let hl = Home.headline(d, Home.focusSession(d));
  assert.equal(hl.main, 'Dnes máš volno.');
  assert.equal(hl.tail, 'Další běh v' + NB + 'neděli.');
  assert.ok(hl.sub.startsWith('Naposledy út' + NB + '24.' + NB + '11.: běh, 5,0' + NB + 'km za 21:02,'), hl.sub);
  assert.ok(hl.sub.endsWith('tvůj nejlepší čas.'), 'the latest run is the best 5 km');

  d = derive({ today: '2026-11-29' });
  hl = Home.headline(d, Home.focusSession(d));
  assert.equal(hl.main, 'Dnes běžíš: 3' + NB + 'km lehce.');
  assert.equal(hl.tone, 'run');

  d = derive({ today: '2026-11-29', recovery: [{ date: '2026-11-29', sleepHours: 6, fatigue: 8, soreness: 7 }] });
  hl = Home.headline(d, Home.focusSession(d));
  assert.equal(hl.main, 'Dnes raději odpočívej.');
  assert.match(hl.sub, /únava 8\/10\sa\sbolest svalů 7\/10/);

  d = derive({ today: '2026-11-29', runs: runsOf(BASE.concat([['2026-11-29', 'easy', 3.1, 1080, 4]])) });
  hl = Home.headline(d, Home.focusSession(d));
  assert.equal(hl.main, 'Dnešní běh je zapsaný.');
  assert.equal(hl.tail, 'Další běh v' + NB + 'úterý.');

  d = derive({ today: '2026-11-27', runs: [], profile: Object.assign({}, PROFILE, { onboarded: false }) });
  assert.equal(Home.headline(d, null).main, 'Vítej ve VEYVO.');

  d = derive({ today: '2026-11-27', locale: 'en' });
  hl = Home.headline(d, Home.focusSession(d));
  assert.equal(hl.main + ' ' + hl.tail, 'Rest day today. Next run on Sunday.');
  I18n.setLocale('cs');
});

test('derived note tags: the most important one first, first 5 km is not a "record"', () => {
  I18n.setLocale('cs');
  const d = derive({ today: '2026-11-27' });
  assert.equal(Home.noteTag(d.notes['m-9']).text, 'Osobní rekord');
  assert.equal(Home.noteTag(d.notes['m-5']).text, 'První pětka');
  assert.equal(Home.noteTag(d.notes['m-8']).text, 'Nejdelší běh');
  assert.equal(Home.noteTag(d.notes['m-2']).text, 'Nejdelší běh', 'longer than every earlier run');
  assert.equal(Home.noteTag(d.notes['m-4']), null);
  const tags = Home.noteTags([{ code: 'firstRun', params: {} }, { code: 'checkpoint', params: { seconds: 1200, isGoal: true } }, { code: 'personalBest5k', params: { previousBest: 1262 } }]);
  assert.deepEqual(tags.map(x => x.text), ['Cíl splněn', 'Osobní rekord', 'První běh']);
});

test('planned km this week and recovery reasons', () => {
  assert.equal(Home.weekPlannedKm(derive({ today: '2026-11-27' }), null), 3);
  const sunday = derive({ today: '2026-11-29' });
  assert.equal(Home.weekPlannedKm(sunday, Home.focusSession(sunday)), 3, 'today\'s run counts as planned');
  assert.deepEqual(Home.recoveryReasons({ fatigue: 9, soreness: 2 }), ['únava 9/10']);
  assert.deepEqual(Home.recoveryReasons(null), []);
  assert.equal(Home.runTypeForTemplate('threshold'), 'tempo');
});

test('empty states never point to Strava where it does not exist (Android), and the English pace basis reads naturally', () => {
  const app = globalThis.VeyvoUI.app;
  assert.equal(app.strava.supported, false, 'the Node platform is the web fallback: no Strava, like Android');
  const empty = derive({ today: '2026-11-27', runs: [] });
  const hl = Home.headline(empty, null);
  assert.ok(!/Strav/.test(hl.sub), hl.sub);
  assert.match(hl.sub, /zálohu z\u00a0Windows|zálohu z Windows/);
  assert.ok(!/Strav/.test(app.t('home.setup.step2TextLocal')));
  assert.ok(!/Strav/.test(app.t('progress.empty.textLocal')));
  // pace basis: "your 21:02 5 km on Tue 24 Nov", never "... on Tue 24 Nov in 21:02" (reads like a clock time)
  const en = derive({ today: '2026-11-27', locale: 'en' });
  const basis = Home.paceBasis(en);
  assert.match(basis, /^Paces are based on your 21:02 5\u00a0km on /, basis);
  assert.ok(!/ in 21:02/.test(basis));
  // a 5 km test at a GPS 5.08 km is the basis too
  const gps = derive({ today: '2026-11-27', locale: 'cs', runs: runsOf(BASE.slice(0, 8).concat([['2026-11-24', 'test5k', 5.08, 1262, 9]])) });
  assert.match(Home.paceBasis(gps), /pětky/);
});

// ---------------------------------------------------------------- 0.6: plan sessions (contract docs/plan-engine.md §4, §7.4)
const Charts = globalThis.VeyvoUI.charts;
/** A plan Session in the contract shape (VeyvoPlanner.materialize output). */
function session(date, type, runType, key, km, name) {
  return {
    id: 'plan-' + date, date, type, runType, key, phase: 'base', nameKey: 'planner.session.' + type + '.name', params: {},
    workout: { id: 'plan-' + date, name, date, source: 'plan', steps: [{ type: 'step', intensity: 'active', duration: { distanceM: km * 1000 }, target: null }] },
    plannedKm: km, plannedMinutes: Math.round(km * 6), loadAU: 200, reasons: []
  };
}
/** derive() plus a materialized plan for the week of 2026-11-30 (Tue key session, Thu easy, Sun long). */
function derivePlan(opts) {
  const d = derive(opts);
  const tue = session('2026-12-01', 'tenKPace', 'intervals', true, 8, 'Úseky 5× 1 km v tempu na 10 km');
  const thu = session('2026-12-03', 'easy', 'easy', false, 6, 'Lehký běh 6 km');
  const sun = session('2026-12-06', 'long', 'long', false, 12, 'Dlouhý běh 12 km');
  const byDate = { [tue.date]: tue, [thu.date]: thu, [sun.date]: sun };
  const days = [];
  for (let i = 0; i < 7; i++) { const date = Runs.addDays('2026-11-30', i); days.push({ date, session: byDate[date] || null, runIds: [], status: byDate[date] ? 'planned' : 'rest' }); }
  const next = [tue, thu, sun].find(s => s.date > d.today) || null;
  d.plan = {
    status: 'active', currentWeek: 0, events: [],
    weeks: [{ start: '2026-11-30', index: 0, phase: 'base', kind: 'build', targetKm: 26, doneKm: 0, reasons: [], days }],
    today: byDate[d.today] || null, next
  };
  d.weekStrip = d.weekStrip.map(day => Object.assign({}, day, { planSession: byDate[day.date] || null }));
  const first = byDate[d.today] || next;
  d.nextSession = first ? { source: 'plan', date: first.date, workout: first.workout, session: first } : null;
  d.proposals = [];
  return d;
}

test('focus session: an active plan replaces the engine (source plan), with the run dialog prefill', () => {
  I18n.setLocale('cs');
  const d = derivePlan({ today: '2026-12-01' });
  const s = Home.focusSession(d);
  assert.deepEqual([s.source, s.kind, s.date, s.isToday, s.canLog, s.key], ['plan', 'plan', '2026-12-01', true, true, true]);
  assert.equal(s.name, 'Úseky 5× 1 km v tempu na 10 km');
  assert.match(Home.headline(d, s).main, /^Dnes běžíš: Úseky 5×\s1\skm v\stempu na 10\skm\.$/);
  assert.deepEqual(Home.figure(s), { value: '8', unit: 'km', km: 8 });
  assert.deepEqual(Home.logPrefill(s), { type: 'intervals', distance: 8, planSessionId: 'plan-2026-12-01' });
  // only plan sessions count as planned this week, never the engine's run
  assert.equal(Home.weekPlannedKm(d, s), 26);
  // a run logged today: the focus moves to the next plan session
  const logged = derivePlan({ today: '2026-12-01', runs: runsOf(BASE.concat([['2026-12-01', 'intervals', 8.1, 2700, 8]])) });
  const n = Home.focusSession(logged);
  assert.deepEqual([n.source, n.date, n.isFuture, n.key], ['plan', '2026-12-03', true, false]);
  assert.equal(Home.weekPlannedKm(logged, n), 18);
});

test('focus session: a library session booked on the plan day still wins; no plan keeps the 0.5 engine', () => {
  I18n.setLocale('cs');
  const d = derivePlan({ today: '2026-12-01', planned: [{ date: '2026-12-01', templateId: 'easy' }] });
  assert.equal(Home.focusSession(d).source, 'planned');
  const finished = derivePlan({ today: '2026-12-01' });
  finished.plan.status = 'finished';
  assert.equal(Home.focusSession(finished).source, 'plan', 'after the race the plan still has its recovery days (the same as the plan board)');
  finished.plan.today = finished.plan.next = null;
  finished.nextSession = null;
  assert.equal(Home.focusSession(finished).source, 'today', 'then the engine takes over (Tuesday is a running day)');
  assert.equal(Home.activePlan(finished), null);
  assert.equal(Home.focusSession(derive({ today: '2026-11-27' })).source, 'engine');
  // only the 5 km of a time trial is logged, and walk-to-run sessions are shown in minutes
  assert.equal(Home.logPrefill({ kind: 'plan', type: 'test5k', sessionType: 'timeTrial', distanceKm: 9.4, session: { id: 'plan-x' } }).distance, 5);
  assert.deepEqual(Home.figure({ kind: 'plan', sessionType: 'runWalk', distanceKm: 3.1, minutes: 30 }).value, '30');
  // a plan without a single logged run: the headline names its first session (M6)
  const fresh = derivePlan({ today: '2026-12-01', runs: [] });
  fresh.hasRuns = false;
  assert.equal(Home.headline(fresh, Home.focusSession(fresh)).main, I18n.t('home.headline.planReady'));
});

test('plan helpers: session lookup, week of a date, countdown, fitness block line, pending proposals', () => {
  I18n.setLocale('cs');
  const d = derivePlan({ today: '2026-12-01' });
  assert.equal(Home.planSessionOn(d, '2026-12-06').type, 'long');
  assert.equal(Home.planSessionOn(d, '2026-12-02'), null);
  assert.deepEqual([Home.planWeekOf(d, '2026-12-04').index, Home.planWeekOf(d, '2026-12-04').phase], [0, 'base']);
  assert.match(Home.countdown('2027-04-11', '2026-12-01'), /^závod za 18\stýdnů$/);
  assert.match(Home.countdown('2026-12-04', '2026-12-01'), /^závod za 3\sdny$/);
  assert.equal(Home.countdown('2026-12-01', '2026-12-01'), 'závod je dnes');
  assert.equal(Home.countdown(null, '2026-12-01'), null);
  // fitness goal: block from the current week, the next time trial from the plan
  const fit = derivePlan({ today: '2026-12-01' });
  fit.plan.currentWeek = 5;
  assert.equal(Home.fitnessLine(fit), 'Blok 2');
  fit.plan.weeks[0].days[5].session = session('2026-12-05', 'timeTrial', 'test5k', true, 5, 'Kontrolní test 5 km');
  assert.match(Home.fitnessLine(fit), /^Blok 2, další test 5\.\s?12\.$/);
  assert.deepEqual(Home.goalInfo({ profile: { goalType: 'race', raceDate: '2027-04-11' } }, {}), { type: 'race', raceDate: '2027-04-11' });
  assert.deepEqual(Home.goalInfo({ profile: { goalType: 'fitness', raceDate: null } }, {}), { type: 'fitness', raceDate: null });
  // proposals: declined keys are gone; pace kinds give "Nová tempa k potvrzení"
  d.proposals = [{ key: 'anchor:r1', kind: 'anchorUp' }, { key: 'realign:x', kind: 'realign' }];
  assert.equal(Home.proposalKind(Home.pendingProposals(d, { training: { dismissed: [] } })), 'pace');
  assert.equal(Home.proposalKind(Home.pendingProposals(d, { training: { dismissed: [{ key: 'anchor:r1', at: '2026-12-01' }] } })), 'other');
  assert.equal(Home.proposalKind([]), null);
  assert.equal(I18n.t('home.plan.proposal.pace'), 'Nová tempa k potvrzení');
});

test('charts: prediction band model (80 % contains 50 % and the point, goal widens the domain, projection row)', () => {
  // the contract's reference runner: half 1:58:27, 50 % 1:55:29–2:03:11
  const p = { meters: 21097.5, seconds: 7107, p50: [6929, 7391], p80: [6720, 7616], lowConfidence: false, projection: { seconds: 6900, p50: [6730, 7175], p80: [6525, 7395] } };
  const m = Charts.bandModel(p, { goalSeconds: 6600 });
  assert.deepEqual(m.rows.map(r => r.id), ['now', 'projection']);
  assert.deepEqual(m.rows[0].p50, [6929, 7391]);
  assert.ok(m.domain[0] < 6600 && m.domain[1] > 7616, 'the goal and both 80 % ranges fit');
  assert.equal(Charts.bandModel(p, { projection: false }).rows.length, 1);
  // swapped and inconsistent edges are normalised, never drawn inside out
  const odd = Charts.bandModel({ seconds: 1300, p50: [1350, 1250], p80: [1260, 1340] });
  assert.deepEqual(odd.rows[0].p50, [1250, 1350]);
  assert.deepEqual(odd.rows[0].p80, [1250, 1350]);
  for (const bad of [null, {}, { seconds: 1300 }, { seconds: 1300, p50: [1, NaN], p80: [1, 2] }, { seconds: -5, p50: [1, 2], p80: [1, 2] }]) assert.equal(Charts.bandModel(bad), null);
  for (const loc of ['cs', 'en']) {
    for (const key of ['band.title', 'band.row', 'band.goal', 'band.low', 'band.empty', 'phase.title', 'phase.caption', 'phase.names.walkToRun']) assert.ok(I18n.has('charts.' + key, loc), key + ' ' + loc);
  }
});

test('charts: phase lane model groups the weeks by phase, lists recovery and tune-up weeks', () => {
  const rows = [['base', 'build'], ['base', 'build'], ['base', 'recovery'], ['build', 'build'], ['build', 'build', true], ['taper', 'taper'], ['race', 'race']];
  const weeks = rows.map(([phase, kind, tuneUp]) => Object.assign({ start: '2026-11-30', phase, kind }, tuneUp ? { tuneUp: true } : {}));
  const m = Charts.phaseModel(weeks, 3);
  assert.deepEqual(m.segments.map(s => [s.phase, s.from, s.to, s.len, s.current]), [['base', 0, 2, 3, false], ['build', 3, 4, 2, true], ['taper', 5, 5, 1, false], ['race', 6, 6, 1, false]]);
  assert.deepEqual([m.n, m.state, m.recovery, m.tuneUp], [7, 'active', [3], [5]]);
  assert.equal(Charts.phaseModel(weeks, -1).state, 'before');
  assert.equal(Charts.phaseModel(weeks, 7).state, 'done');
  assert.equal(Charts.phaseModel([], 0).state, 'empty');
  I18n.setLocale('cs');
  assert.equal(Charts.phaseName('specific'), 'Specifická příprava');
  I18n.setLocale('en');
  assert.equal(Charts.phaseName('bridge'), 'Getting ready');
  I18n.setLocale('cs');
});

test('goal card helpers: a done test is not "next", the plan test is found with its kind', () => {
  I18n.setLocale('cs');
  const fit = derivePlan({ today: '2026-12-01' });
  fit.plan.weeks[0].days[1].session = session('2026-12-01', 'timeTrial', 'test5k', true, 8, 'Kontrolní test 5 km');
  assert.deepEqual(Home.nextPlanTest(fit), { date: '2026-12-01', type: 'timeTrial' });
  assert.match(Home.fitnessLine(fit), /^Blok 1, další test 1\.\s?12\.$/);
  // logged today: the chip moves on (no later test here)
  fit.plan.weeks[0].days[1].runIds = ['r1'];
  assert.equal(Home.nextPlanTest(fit), null);
  assert.equal(Home.fitnessLine(fit), 'Blok 1');
  // counted from an earlier run (the plan's test is done): its day is not the next test either
  fit.plan.weeks[0].days[1].runIds = [];
  fit.plan.test = { sessionId: 'plan-2026-12-01', state: 'done' };
  assert.equal(Home.nextPlanTest(fit), null);
  // a talk test counts only when asked for
  const talk = derivePlan({ today: '2026-12-01' });
  talk.plan.weeks[0].days[3].session = session('2026-12-03', 'talkTest', 'easy', true, 3, 'Test 20 min konverzačně');
  assert.equal(Home.nextPlanTest(talk), null);
  assert.deepEqual(Home.nextPlanTest(talk, ['timeTrial', 'talkTest']), { date: '2026-12-03', type: 'talkTest' });
  for (const loc of ['cs', 'en']) for (const k of ['emptyPlanTest', 'emptyPlanTestAny', 'emptyPlanTalk', 'emptyPlanConfirm', 'fitnessAt']) assert.ok(I18n.has('home.goal.' + k, loc), k + ' ' + loc);
});

test('goal card helpers: a first test in the pre-week (a plan made Tuesday to Saturday) is the next test', () => {
  I18n.setLocale('cs');
  // plan made on Wed 25. 11., planStart Mon 30. 11., its 5 km test on Thu 26. 11. lives in plan.pre
  const fit = derivePlan({ today: '2026-11-25' });
  const tt = session('2026-11-26', 'timeTrial', 'test5k', true, 8, 'Kontrolní test 5 km');
  fit.plan.pre = { start: '2026-11-23', days: ['2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29'].map(date => ({ date, session: date === tt.date ? tt : null, runIds: [], status: date === tt.date ? 'planned' : 'rest' })) };
  fit.plan.today = null;
  assert.deepEqual(Home.nextPlanTest(fit), { date: '2026-11-26', type: 'timeTrial' });
  assert.match(Home.fitnessLine(fit), /^Blok 1, další test 26\.\s?11\.$/);
  assert.equal(Home.planSessionOn(fit, '2026-11-26'), tt);
  // on the test day itself
  fit.today = '2026-11-26';
  assert.deepEqual(Home.nextPlanTest(fit, ['timeTrial', 'talkTest']), { date: '2026-11-26', type: 'timeTrial' });
  // logged: no next test in this plan
  fit.plan.pre.days[1].runIds = ['r1'];
  assert.equal(Home.nextPlanTest(fit), null);
});

test('goal card: a fitness goal is measured by the plan\'s 5 km test, never by a distance left from a race goal', () => {
  I18n.setLocale('cs');
  // a 10 km race goal switched to Kondice: the profile keeps goalDistanceKm 10 and its target
  const d = derive({ today: '2026-11-27', profile: Object.assign({}, PROFILE, { goalType: 'fitness', goalDistanceKm: 10, targetSeconds: 2700 }) });
  assert.equal(d.goal.distanceKm, 10);
  const g = Home.cardGoal(d, Home.goalInfo(d, {}));
  assert.deepEqual([g.distanceKm, g.target, g.best], [5, null, 1262]);
  assert.equal(I18n.t('home.goal.fitnessAt', { distance: '5' }), 'test na 5 km');
  // a race goal keeps its own distance and target
  const race = derive({ today: '2026-11-27', profile: Object.assign({}, PROFILE, { goalDistanceKm: 10, targetSeconds: 2700 }) });
  assert.equal(Home.cardGoal(race, Home.goalInfo(race, {})), race.goal);
  // the stored plan says fitness although the profile has no goalType yet
  const stored = Home.cardGoal(race, Home.goalInfo(race, { training: { plan: { goal: { type: 'fitness' } } } }));
  assert.equal(stored.distanceKm, 5);
});

test('next card: the plan session shows its target (rep pace, easy pace and heart-rate cap), never on a test', () => {
  if (!globalThis.VeyvoPlanner) {
    globalThis.VeyvoFitness = globalThis.VeyvoFitness || require('../src/core/fitness.js');
    globalThis.VeyvoPlanner = require('../src/core/planner.js');
  }
  const zones = { easy: { fast: 353, slow: 378 } };
  const plan = (type, steps, ctx) => ({ kind: 'plan', sessionType: type, workout: { steps }, session: { type, ctx: ctx || null } });
  const pace = (f, s) => ({ type: 'pace', fastSecPerKm: f, slowSecPerKm: s });
  const step = (intensity, target) => ({ type: 'step', intensity, duration: { type: 'time', seconds: 60 }, target: target || { type: 'open' } });
  I18n.setLocale('cs');
  const reps = plan('intervals', [step('warmup'), { kind: 'repeat', count: 3, steps: [step('active', pace(239, 244)), step('recovery')] }, step('cooldown')]);
  assert.match(Home.planTarget(reps), /^Úseky 3:59–4:04\s\/km$/);
  const easy = plan('easy', [step('active', { type: 'hr', lowBpm: 60, highBpm: 150 })], { zones });
  assert.match(Home.planTarget(easy), /^Tempo 5:53–6:18\s\/km · Tep do 150\step\/min$/);
  assert.equal(Home.planTarget(plan('timeTrial', [step('active')])), '');
  assert.equal(Home.planTarget(plan('runWalk', [step('active')], { zones })), '');
  I18n.setLocale('en');
  assert.match(Home.planTarget(reps), /^Reps 3:59–4:04\s\/km$/);
  I18n.setLocale('cs');
});

test('next card: a long run with a fast part shows the easy pace and the cap, the fast part only labelled', () => {
  if (!globalThis.VeyvoPlanner) {
    globalThis.VeyvoFitness = globalThis.VeyvoFitness || require('../src/core/fitness.js');
    globalThis.VeyvoPlanner = require('../src/core/planner.js');
  }
  const P = globalThis.VeyvoPlanner, Fit = globalThis.VeyvoFitness;
  const z = Fit.zones(Fit.dgScore(1245, 5000), { weeklyKm: 40 });
  const card = (type, params, locale) => {
    const s = P.buildSession(type, params, P.makeCtx(z, { easyMax: 150, recoveryMax: 140 }, 370, locale), { date: '2026-12-29' });
    return { kind: 'plan', sessionType: type, workout: s.workout, session: s };
  };
  const pace = sec => Math.floor(sec / 60) + ':' + String(Math.round(sec % 60)).padStart(2, '0');
  const easy = pace(z.easy.fast) + '–' + pace(z.easy.slow);
  const half = card('longFastFinish', { km: 16, finishKm: 3 }, 'cs').workout.steps[1].target;
  const hm = pace(half.fastSecPerKm) + '–' + pace(half.slowSecPerKm);
  const mpT = card('longMp', { km: 18, reps: 2, segKm: 3 }, 'cs').workout.steps[1].steps[0].target;
  const mp = pace(mpT.fastSecPerKm) + '–' + pace(mpT.slowSecPerKm);
  const sp = x => x.replace(/[\u00a0\u202f]/g, ' ');
  I18n.setLocale('cs');
  const ff = sp(Home.planTarget(card('longFastFinish', { km: 16, finishKm: 3 }, 'cs')));
  assert.equal(ff, 'Tempo ' + easy + ' /km · Tep do 150 tep/min · Závěr 3 km ' + hm + ' /km');
  assert.ok(!ff.startsWith('Tempo ' + hm), 'the half-marathon pace is not the target of the whole run');
  assert.equal(sp(Home.planTarget(card('longMp', { km: 18, reps: 2, segKm: 3 }, 'cs'))), 'Tempo ' + easy + ' /km · Tep do 150 tep/min · Úseky 2× 3 km ' + mp + ' /km');
  assert.equal(sp(Home.planTarget(card('long', { km: 14 }, 'cs'))), 'Tempo ' + easy + ' /km · Tep do 150 tep/min');
  I18n.setLocale('en');
  assert.equal(sp(Home.planTarget(card('longFastFinish', { km: 16, finishKm: 3 }, 'en'))), 'Pace ' + easy + ' /km · Heart rate up to 150 bpm · Last 3 km ' + hm + ' /km');
  assert.equal(sp(Home.planTarget(card('longMp', { km: 18, reps: 2, segKm: 3 }, 'en'))), 'Pace ' + easy + ' /km · Heart rate up to 150 bpm · Segments 2× 3 km ' + mp + ' /km');
  I18n.setLocale('cs');
});

test('week strip: days before the first logged run or the plan are not "Bez záznamu"', () => {
  const d = { runs: [{ date: '2026-11-29' }], today: '2026-12-02' };
  assert.equal(Home.trackingSince(d, { training: { plan: { createdAt: '2026-11-29' } } }), '2026-11-29');
  assert.equal(Home.trackingSince(d, { training: { plan: { createdAt: '2026-11-20' } } }), '2026-11-20');
  assert.equal(Home.trackingSince({ runs: [], today: '2026-12-02' }, {}), '2026-12-02');
  // the cell's class agrees with its label: a running day before tracking is a plain running day, not muted as missed
  const dd = { runs: [{ date: '2026-11-29' }], today: '2026-12-02', hasRuns: true };
  const state = { training: { plan: { createdAt: '2026-11-29' } } };
  assert.equal(Home.dayTone(dd, { date: '2026-11-24', isPast: true }, 'available', state), 'run');
  assert.equal(Home.dayTone(dd, { date: '2026-12-01', isPast: true }, 'available', state), 'missed');
  assert.equal(Home.dayTone(dd, { date: '2026-12-03', isPast: false }, 'available', state), 'run');
  assert.equal(Home.dayTone(Object.assign({}, dd, { hasRuns: false }), { date: '2026-12-01', isPast: true }, 'available', state), 'run');
  assert.deepEqual(['done', 'planned', 'rest', 'today'].map(st => Home.dayTone(dd, { date: '2026-11-24', isPast: true }, st, state)), ['done', 'plan', 'rest', 'run']);
});
