// VEYVO 0.6 plan adaptation (src/core/planner.js; spec §5 WP-B scenarios S1-S10): volume follows the
// runner within the caps, the break ladder, pace changes only as proposals that need approval, readiness
// that can only soften, missed sessions never made up, dose increase, race result and post-race block.
const test = require('node:test');
const assert = require('node:assert/strict');

const F = require('./fixtures/plan-states.js');
const W = require('../src/core/workouts.js');
const Fit = require('../src/core/fitness.js');
const P = require('../src/core/planner.js');

const addDays = F.addDays;
const sum = list => list.reduce((s, x) => s + x, 0);
const round05 = x => Math.round(x * 2) / 2;
const allDays = m => (m.pre ? m.pre.days : []).concat(...m.weeks.map(w => w.days));

function ctxOf(state, today) {
  return { state, today, assessment: Fit.assess({ runs: state.runHistory, profile: state.profile, training: state.training, today }) };
}
function mat(state, today, extra) {
  const a = Fit.assess({ runs: state.runHistory, profile: state.profile, training: state.training, today });
  return P.materialize(Object.assign({ plan: state.training.plan, assessment: a, runs: state.runHistory, training: state.training, profile: state.profile,
    recoveryLogs: state.recoveryLogs, plannedWorkouts: state.plannedWorkouts, today, locale: state.language }, extra || {}));
}
function propsOf(state, today, extra) {
  const a = Fit.assess({ runs: state.runHistory, profile: state.profile, training: state.training, today });
  return P.proposals(Object.assign({ assessment: a, training: state.training, runs: state.runHistory, plan: state.training.plan, today, recoveryLogs: state.recoveryLogs }, extra || {}));
}
/** A run as the session asked for it (planSessionId set). `change` may adjust or return null to skip. */
function runOf(session, change) {
  const base = { id: 'sim-' + session.date, source: 'strava', date: session.date, startTime: '17:30', type: session.runType, distance: session.plannedKm,
    movingSeconds: Math.max(60, session.plannedMinutes * 60), effort: P.SESSION_TYPES[session.type].rpe, note: '', planSessionId: session.id,
    feel: 'asPlanned', completion: 'full', averageHeartrate: session.key ? 160 : 143, maxHeartrate: 170 };
  return change ? change(base, session) : base;
}
/** Logs every planned session dated from..to (inclusive) from one materialization at `from`. */
function follow(state, from, to, change) {
  const m = mat(state, from);
  for (const day of allDays(m)) {
    if (!day.session || day.date < from || day.date > to) continue;
    const run = runOf(day.session, change);
    if (run) state.runHistory.push(run);
  }
  return state;
}

// ---------------------------------------------------------------- S1 volume follows

test('S1: a light week is followed by 0.75 x the recent level (C2), the long run follows the 30-day rule, nothing is made up', () => {
  const s = F.halfRunner;
  follow(s, '2026-12-01', '2026-12-20');                         // weeks 1-3 as planned
  // week 4 (a recovery week planned at 33 km): only 20 km, Saturday missed
  const m4 = mat(s, '2026-12-21');
  const w4 = m4.weeks[3];
  assert.equal(w4.kind, 'recovery');
  const planned = w4.days.filter(d => d.session).map(d => d.session);
  const ran = [6, 6, 8];
  planned.filter(x => x.date !== '2026-12-26').forEach((x, i) => s.runHistory.push(runOf(x, r => Object.assign(r, { distance: ran[i], movingSeconds: ran[i] * 390, completion: i ? 'partial' : 'full' }))));
  const m = mat(s, '2026-12-28');
  const w5 = m.weeks[4];
  assert.equal(m.weeks[3].doneKm, 20);
  // 20 of 33 km is a light week (< 65 %): not 1.10 x 20 (the plan would never recover), not the planned 46 either
  const runWeek = mon => sum(s.runHistory.filter(r => r.date >= mon && r.date <= addDays(mon, 6)).map(r => r.distance));
  const full = ['2026-11-30', '2026-12-07', '2026-12-14'].map(runWeek);
  assert.ok(w5.targetKm > 22 && w5.targetKm <= 0.75 * Math.max(...full), String(w5.targetKm));
  assert.ok(w5.targetKm >= 0.7 * Math.min(...full));
  assert.deepEqual(w5.reasons.map(r => r.code), ['lightWeek'], 'one consistent reason (M15)');
  assert.equal(w5.reasons[0].params.target, w5.targetKm);
  // nothing is made up: Saturday stays missed, week 5 plans no more than its target
  assert.equal(m.weeks[3].days.find(d => d.date === '2026-12-26').status, 'missed');
  const w5Sessions = w5.days.filter(d => d.session).map(d => d.session);
  assert.ok(sum(w5Sessions.map(x => x.plannedKm)) <= w5.targetKm + 0.5, String(sum(w5Sessions.map(x => x.plannedKm))));
  // long run <= 1.10 x the longest run of the 30 days before it (as actually run)
  const long = w5Sessions.find(x => P.SESSION_TYPES[x.type].family === 'long');
  const longest = Math.max(...s.runHistory.filter(r => r.date >= addDays(long.date, -30) && r.date < long.date).map(r => r.distance));
  assert.ok(long.plannedKm <= 1.1 * longest + 0.05, long.plannedKm + ' vs ' + longest);
  assert.equal(P.validatePlan(m, { runs: s.runHistory }).ok, true);
  // the stored skeleton is never rewritten
  assert.deepEqual(s.training.plan.weeks, F.halfRunner.training.plan.weeks);
});

// ---------------------------------------------------------------- S2 / S3 break ladder

test('S2: a 10-day break repeats the last week at 0.75 (ladder repeatWeek)', () => {
  const s = F.halfRunner;
  follow(s, '2026-12-01', '2026-12-27');
  const today = '2027-01-07';                                      // last run Sun 12-27 -> 10 days without running
  const ad = P.adaptation({ plan: s.training.plan, runs: s.runHistory, training: s.training, today });
  assert.deepEqual([ad.breakDays, ad.ladder], [10, 'repeatWeek']);
  const m = mat(s, today);
  const w = m.weeks[m.currentWeek];
  assert.equal(w.start, '2027-01-04');
  assert.ok(m.events.includes('repeatWeek'));
  // 0.75 x the pre-break level: the mean of the best three of the four weeks before the break
  const runWeek = mon => sum(s.runHistory.filter(r => r.date >= mon && r.date <= addDays(mon, 6)).map(r => r.distance));
  const level = sum(['2026-12-21', '2026-12-14', '2026-12-07', '2026-11-30'].map(runWeek).sort((a, b) => b - a).slice(0, 3)) / 3;
  assert.equal(w.targetKm, Math.floor(0.75 * level * 2) / 2);
  assert.equal(w.reasons.length, 1);
  assert.ok(w.reasons.some(r => r.code === 'repeatWeek' && r.params.days === 10));
  // 0-7 days: continue
  assert.equal(P.adaptation({ plan: s.training.plan, runs: s.runHistory, training: s.training, today: '2027-01-03' }).ladder, 'continue');
});

test('S3: an 18-day break restarts base (no quality for a week), proposes a re-test and schedules the time trial 10+ days after the return, on every later day too', () => {
  const s = F.halfRunner;
  follow(s, '2026-12-01', '2026-12-20');
  const today = '2027-01-08';                                      // last run Sun 12-20 -> 18 days
  const ad = P.adaptation({ plan: s.training.plan, runs: s.runHistory, training: s.training, today });
  assert.deepEqual([ad.breakDays, ad.ladder], [18, 'restartBase']);
  const m = mat(s, today);
  const cur = m.weeks[m.currentWeek];
  assert.ok(m.events.includes('restartBase'));
  assert.equal(cur.days.filter(d => d.session && d.session.key).length, 0, 'no quality in the restart week');
  assert.ok(cur.reasons.some(r => r.code === 'restartBase'));
  const ttOf = x => allDays(x).find(d => d.session && d.session.type === 'timeTrial' && d.date > today);
  const tt = ttOf(m);
  assert.ok(tt && tt.date >= addDays(today, 10), String(tt && tt.date));
  assert.ok(tt.session.reasons.some(r => r.code === 'retest'));
  // the target is scaled by the length of the break, and the state survives every later day (M3)
  const before = m.weeks.slice(0, 3).map(w => w.doneKm);
  assert.ok(cur.targetKm <= 0.6 * Math.max(...before) + 0.5, cur.targetKm + ' of ' + before);
  const props = propsOf(s, today);
  const retest = props.find(p => p.kind === 'retest');
  assert.ok(retest);
  assert.equal(retest.params.days, 18);
  assert.equal(retest.key, 'retest:2026-12-20');
  assert.equal(retest.action.type, 'scheduleTest');
  assert.ok(retest.action.options.some(o => o.date === retest.action.date));
  const s4 = F.halfRunner;
  follow(s4, '2026-12-01', '2026-12-20');
  let last = cur.targetKm, seen = 0;
  for (let d = today; d < tt.date; d = addDays(d, 1)) {
    const x = mat(s4, d);
    assert.equal(ttOf(x) && ttOf(x).date, tt.date, 're-test still planned on ' + d);
    const w = x.weeks[x.currentWeek];
    assert.ok(w.targetKm <= 1.2 * last + 0.5 && w.targetKm >= 0.5 * last, d + ' ' + last + ' -> ' + w.targetKm);
    if (w.start !== x.weeks[x.currentWeek - 1].start && d === w.start) { last = w.targetKm; seen += 1; }
    if (x.today) s4.runHistory.push(runOf(x.today));
  }
  assert.ok(seen >= 1);
  // screening not cleared -> the re-test is the talk test, never all-out
  s.training.safety = { screening: { version: 1, at: '2026-11-27', answers: [true, false, false, false, false, false, false], cleared: false }, firstMarathonAdvice: null };
  const m2 = mat(s, today);
  assert.ok(allDays(m2).some(d => d.date > today && d.session && d.session.type === 'talkTest'));
  assert.equal(allDays(m2).some(d => d.session && d.session.type === 'timeTrial' && d.date > today), false);
});

// ---------------------------------------------------------------- S4 / S5 / S6 proposals

test('S4: a faster time trial is a proposal (38.31 -> 40.20); paces change only after acceptFitness; undo restores', () => {
  const s = F.halfRunner;
  follow(s, '2026-12-01', '2026-12-05');
  s.runHistory.push({ id: 'tt-24', source: 'manual', date: '2026-12-06', startTime: '09:00', type: 'test5k', distance: 5, movingSeconds: 1440, effort: 10, note: '',
    allOut: true, course: 'normal', averageHeartrate: 180, maxHeartrate: 190 });
  const today = '2026-12-07';
  const props = propsOf(s, today);
  const up = props.find(p => p.kind === 'anchorUp');
  assert.ok(up, JSON.stringify(props.map(p => p.kind)));
  assert.deepEqual([up.key, up.fromScore, up.toScore], ['anchor:tt-24', 38.31, 40.2]);
  assert.deepEqual(up.evidenceRunIds, ['tt-24']);
  assert.equal(Math.round(up.zonesBefore.threshold), 317);
  assert.equal(up.zonesAfter.threshold, Math.max(Fit.paceAtFraction(40.2, 0.88), up.zonesAfter.tenK));
  // not accepted yet: the plan's paces still come from 38.31
  const before = mat(s, today);
  const tempoBefore = allDays(before).find(d => d.date > today && d.session && d.session.type === 'tempo').session;
  assert.equal(tempoBefore.ctx.zones.score, 38.31);
  // acceptFitness (WP-C store helper) appends the entry: T becomes max(T(40.2), 10K)
  s.training.fitness.push({ at: today, score: 40.2, source: 'test', runIds: ['tt-24'], fromScore: 38.31 });
  const after = mat(s, today);
  const tempo = allDays(after).find(d => d.date === tempoBefore.date).session;
  const main = tempo.workout.steps.find(x => x.kind === 'step' && x.target.type === 'pace');
  assert.equal(main.target.slowSecPerKm, Math.round(Math.max(Fit.paceAtFraction(40.2, 0.88), tempo.ctx.zones.tenK)));
  assert.ok(main.target.slowSecPerKm < 317);
  assert.equal(propsOf(s, today).some(p => p.key === 'anchor:tt-24'), false, 'accepted proposals disappear');
  // undo: the entry is removed, the paces return
  s.training.fitness.pop();
  const undone = allDays(mat(s, today)).find(d => d.date === tempoBefore.date).session;
  assert.deepEqual(undone.workout.steps, tempoBefore.workout.steps);
});

test('S5: a slower race that was not all-out never lowers the score (no anchorDown); an all-out one may', () => {
  const s = F.halfRunner;
  const race = { id: 'race-slow', source: 'manual', date: '2026-12-06', startTime: '10:00', type: 'race', distance: 10, movingSeconds: 3600, effort: 7, note: '', allOut: false, course: 'normal' };
  s.runHistory.push(race);
  const props = propsOf(s, '2026-12-07');
  assert.equal(props.some(p => p.kind === 'anchorDown'), false, JSON.stringify(props.map(p => p.kind)));
  // the same race confirmed all-out does produce a proposal (still needs approval)
  const s2 = F.halfRunner;
  s2.runHistory.push(Object.assign({}, race, { allOut: true, effort: 10, movingSeconds: 3480 }));
  const down = propsOf(s2, '2026-12-07').find(p => p.kind === 'anchorDown');
  assert.ok(down);
  assert.ok(down.toScore < down.fromScore);
  assert.equal(mat(s2, '2026-12-07').weeks[1].days.find(d => d.session).session.ctx.zones.score, 38.31, 'zones unchanged until accepted');
});

test('S6: five quality sessions in a row easier than planned -> trendUp +1, not again for 4 weeks, a declined key never returns', () => {
  const s = F.halfRunner;
  follow(s, '2026-12-01', '2026-12-27', (run, session) => (session.key ? Object.assign(run, { feel: 'easier', effort: 6 }) : run));
  const today = '2026-12-28';                                      // 29 days after the accepted 2026-11-29
  const props = propsOf(s, today);
  const trend = props.find(p => p.kind === 'trendUp');
  assert.ok(trend, JSON.stringify(props.map(p => p.kind)));
  assert.deepEqual([trend.key, trend.fromScore, trend.toScore], ['trend:2026-12-28', 38.31, 39.31]);
  assert.equal(trend.evidenceRunIds.length, 5);
  // too early: fewer than 4 weeks after the last change
  assert.equal(propsOf(s, '2026-12-20').some(p => p.kind === 'trendUp'), false);
  // one effort above 7 in the last five breaks the trend
  const s2 = F.halfRunner;
  follow(s2, '2026-12-01', '2026-12-27', (run, session) => (session.key ? Object.assign(run, { feel: 'easier', effort: session.date === '2026-12-24' ? 8 : 6 }) : run));
  assert.equal(propsOf(s2, today).some(p => p.kind === 'trendUp'), false);
  // declined: the key never returns, and no new trend key for 4 weeks
  s.training.dismissed.push({ key: trend.key, at: today });
  assert.equal(propsOf(s, today).some(p => p.kind === 'trendUp'), false);
  follow(s, '2026-12-28', '2027-01-10', (run, session) => (session.key ? Object.assign(run, { feel: 'easier', effort: 6 }) : run));
  assert.equal(propsOf(s, '2027-01-11').some(p => p.kind === 'trendUp'), false, 'cool-down after a declined trend');
  // accepted: not offered again for 4 weeks either
  const s3 = F.halfRunner;
  follow(s3, '2026-12-01', '2027-01-10', (run, session) => (session.key ? Object.assign(run, { feel: 'easier', effort: 6 }) : run));
  s3.training.fitness.push({ at: '2026-12-28', score: 39.31, source: 'trend', runIds: [], fromScore: 38.31 });
  assert.equal(propsOf(s3, '2027-01-11').some(p => p.kind === 'trendUp'), false);
});

// ---------------------------------------------------------------- S7 readiness

test('S7: readiness can only soften: ill -> easy, recovery 2 -> ceil(2/3) reps, resting HR +10 % on 2 days -> red, fatigue 9 -> red', () => {
  const log = (date, extra) => Object.assign({ date, sleepHours: 7, fatigue: 3, soreness: 2, note: '', readiness: 4, ill: false, pain: false, restingHr: null }, extra);
  // S7a ill: rest, no session at all (second review, M1); worn out (fatigue 9): today's key session becomes an easy run
  const s0 = F.halfRunner;
  s0.recoveryLogs.push(log('2026-12-01', { ill: true }));
  const ill = mat(s0, '2026-12-01');
  assert.equal(ill.today, null);
  assert.deepEqual([ill.readiness, ill.health.state], [{ level: 'red', reasons: ['ill'] }, 'ill']);
  assert.equal(ill.weeks[0].days[1].note.code, 'illRest');
  const s = F.halfRunner;
  s.recoveryLogs.push(log('2026-12-01', { fatigue: 9 }));
  const m = mat(s, '2026-12-01');
  assert.equal(m.today.type, 'easy');
  assert.equal(m.today.key, false);
  assert.deepEqual(m.today.softened, { from: 'fartlek', level: 'red' });
  assert.deepEqual(m.today.readiness, { level: 'red', reasons: ['fatigue'] });
  assert.ok(m.today.plannedMinutes <= 30);
  // S7b recovery 2: yellow, the main set shortened to ceil(2/3 x reps)
  const s2 = F.halfRunner;
  follow(s2, '2026-12-01', '2026-12-30');
  const day = mat(s2, '2026-12-31').today;
  assert.equal(day.type, 'intervals');
  const reps = day.params.reps;
  s2.recoveryLogs.push(log('2026-12-31', { readiness: 2 }));
  const yellow = mat(s2, '2026-12-31').today;
  assert.equal(yellow.readiness.level, 'yellow');
  assert.equal(yellow.type, 'intervals');
  assert.equal(yellow.params.reps, Math.ceil(2 / 3 * reps));
  assert.equal(yellow.workout.steps.find(x => x.kind === 'repeat' && x.steps[0].target.type === 'pace').count, Math.ceil(2 / 3 * reps));
  assert.deepEqual(yellow.softened, { from: 'intervals', level: 'yellow', choice: 'shorten' });
  // S7c resting HR: >= +10 % over the 14-day baseline on 2 of the last 3 days -> red
  const rest = [];
  for (let i = 0; i < 10; i++) rest.push(log(addDays('2026-11-19', i), { restingHr: 50 }));
  rest.push(log('2026-11-29', { restingHr: 51 }), log('2026-11-30', { restingHr: 56 }), log('2026-12-01', { restingHr: 57 }));
  assert.deepEqual(P.readiness({ recoveryLogs: rest, runs: [], today: '2026-12-01' }), { level: 'red', reasons: ['restingHr'] });
  const once = rest.slice(0, -1).concat([log('2026-12-01', { restingHr: 51 })]);
  assert.equal(P.readiness({ recoveryLogs: once, runs: [], today: '2026-12-01' }).level, 'green');
  // S7d fatigue 9 (and soreness 7) -> red, as the existing check-in rule
  assert.deepEqual(P.readiness({ recoveryLogs: [log('2026-12-01', { fatigue: 9 })], runs: [], today: '2026-12-01' }), { level: 'red', reasons: ['fatigue'] });
  assert.equal(P.readiness({ recoveryLogs: [log('2026-12-01', { soreness: 7 })], runs: [], today: '2026-12-01' }).level, 'red');
  assert.equal(P.readiness({ recoveryLogs: [log('2026-12-01', {})], runs: [], today: '2026-12-01' }).level, 'green');
  // C4: yesterday's illness or pain is at least yellow, pain on a run of the last 3 days red
  assert.deepEqual(P.readiness({ recoveryLogs: [log('2026-11-30', { ill: true })], runs: [], today: '2026-12-01' }), { level: 'yellow', reasons: ['recentIll'] });
  assert.deepEqual(P.readiness({ recoveryLogs: [log('2026-11-29', { pain: true })], runs: [], today: '2026-12-01' }), { level: 'yellow', reasons: ['recentPain'] });
  assert.equal(P.readiness({ recoveryLogs: [log('2026-11-27', { ill: true, pain: true })], runs: [], today: '2026-12-01' }).level, 'green');
  const painful = (pain, extra) => [Object.assign({ id: 'p', date: '2026-11-29', type: 'easy', distance: 5, movingSeconds: 2000, effort: 4, note: '', pain }, extra)];
  assert.deepEqual(P.readiness({ runs: painful({ area: 'knee', level: 4 }), today: '2026-12-01' }), { level: 'red', reasons: ['runPain'] });
  assert.deepEqual(P.readiness({ runs: painful({ area: 'knee', level: 2 }), today: '2026-12-01' }), { level: 'yellow', reasons: ['runPainMild'] });
  assert.equal(P.readiness({ runs: painful({ area: 'knee', level: 2 }, { completion: 'stopped' }), today: '2026-12-01' }).level, 'red');
  assert.equal(P.readiness({ runs: painful({ area: 'knee', level: null }), today: '2026-12-01' }).level, 'red', 'unknown level counts as pain');
  // M1 (second review): red until a pain-free run or the runner's confirmation
  assert.equal(P.readiness({ runs: painful({ area: 'knee', level: 8 }), today: '2026-12-03' }).level, 'red');
  assert.equal(P.readiness({ runs: painful({ area: 'knee', level: 8 }), today: '2026-12-03', safety: { painClearedAt: '2026-12-02' } }).level, 'green');
  assert.equal(P.readiness({ runs: painful({ area: 'knee', level: 8 }).concat([{ id: 'ok', source: 'manual', date: '2026-12-01', type: 'easy', distance: 4, movingSeconds: 1600, effort: 3, note: '' }]), today: '2026-12-03' }).level, 'green');
  assert.equal(P.readiness({ runs: painful(null, { note: 'Fajn.\nBolest: koleno 6/10' }), today: '2026-12-01' }).level, 'red', 'pain in a 0.5 note');
});

test('S7 (all): soften never adds load, reps, pace or volume, for every session type', () => {
  const zones = Fit.zones(38.31, { weeklyKm: 40, hr: { maxHr: 189, lthr: 174 } });
  const ctx = P.makeCtx(zones, zones.hr, 382, 'cs', { racePace: { 21097.5: 337 } });
  const CASES = {
    easy: { km: 8, strides: 6 }, recovery: { min: 30 }, runWalk: { week: 3, run: 0 }, long: { km: 16 }, longFastFinish: { km: 16, finishKm: 4 },
    longMp: { km: 24, reps: 3, segKm: 4 }, mediumLong: { min: 105 }, hillSprints: { km: 8, reps: 8 }, hills: { reps: 8, m: 250 }, fartlek: { min: 24 },
    tempo: { min: 30 }, subThreshold: { reps: 5, km: 2 }, cruise: { reps: 5, km: 1.5 }, intervals: { reps: 6, m: 1000 }, reps: { reps: 12, m: 200 },
    tenKPace: { reps: 4, km: 2 }, halfPace: { reps: 3, km: 3 }, marathonPace: { reps: 3, km: 5 }, pyramid: {}, timeTrial: {}, talkTest: {},
    tuneUp: { meters: 10000 }, race: { meters: 21097.5 }
  };
  const repeatCounts = w => w.steps.filter(x => x.kind === 'repeat').map(x => x.count);
  const fastest = w => Math.min(Infinity, ...w.steps.flatMap(x => (x.kind === 'repeat' ? x.steps : [x])).filter(x => x.target.type === 'pace').map(x => x.target.fastSecPerKm));
  for (const [type, params] of Object.entries(CASES)) {
    const original = P.buildSession(type, params, ctx, { date: '2026-12-10', phase: 'build' });
    for (const level of ['green', 'yellow', 'red']) {
      for (const choice of ['shorten', 'move']) {
        const s = P.soften(original, { level, reasons: [] }, { choice });
        const where = type + ' ' + level + ' ' + choice;
        assert.equal(W.validate(s.workout).ok, true, where);
        assert.ok(s.loadAU <= original.loadAU, where + ' load ' + s.loadAU + ' > ' + original.loadAU);
        assert.ok(s.plannedKm <= original.plannedKm + 0.05, where + ' km');
        assert.ok(s.plannedMinutes <= original.plannedMinutes, where + ' minutes');
        // (a red walk-to-run day gets an earlier NHS step: other sets, less continuous running)
        if (s.type === original.type && type !== 'runWalk') {
          const a = repeatCounts(s.workout), b = repeatCounts(original.workout);
          a.forEach((n, i) => assert.ok(n <= b[i], where + ' reps'));
        }
        assert.ok(fastest(s.workout) >= fastest(original.workout), where + ' never faster');
        if (P.SESSION_TYPES[type].family === 'race' || P.SESSION_TYPES[type].family === 'test') assert.deepEqual(s.workout, original.workout, where + ' races and tests untouched');
      }
    }
  }
  // move keeps the session and names the next day; the UI stores the 'move' override
  const tempo = P.buildSession('tempo', { min: 30 }, ctx, { date: '2026-12-10' });
  assert.deepEqual(P.soften(tempo, { level: 'yellow' }, { choice: 'move' }).softened, { from: 'tempo', level: 'yellow', choice: 'move', to: '2026-12-11' });
  assert.equal(P.soften(P.buildSession('intervals', { reps: 6, m: 800 }, ctx, { date: '2026-12-10' }), { level: 'yellow' }, { choice: 'shorten' }).params.reps, 4);
});

// ---------------------------------------------------------------- S8 / S9

test('S8: four missed sessions in a row offer realignment; missed sessions are never made up', () => {
  const s = F.halfRunner;
  follow(s, '2026-12-01', '2026-12-06');
  const today = '2026-12-14';                                      // Tue/Thu/Sat/Sun of week 2 missed
  const ad = P.adaptation({ plan: s.training.plan, runs: s.runHistory, training: s.training, today });
  assert.deepEqual([ad.missedStreak, ad.realign, ad.ladder], [4, true, 'continue']);
  const realign = propsOf(s, today).find(p => p.kind === 'realign');
  assert.ok(realign);
  assert.equal(realign.params.n, 4);
  assert.ok(mat(s, today).events.includes('realign'));
  // three missed: no realignment yet
  const s2 = F.halfRunner;
  follow(s2, '2026-12-01', '2026-12-08');
  assert.equal(P.adaptation({ plan: s2.training.plan, runs: s2.runHistory, training: s2.training, today }).realign, false);
});

test('S9: dose increase after 6 weeks at >= 80 % attendance with no response; not with yellow/red readiness or pain', () => {
  const build = () => {
    const s = F.halfRunner;
    let n = 0;
    follow(s, '2026-12-01', '2027-01-10', run => {
      n += 1;
      if (n % 7 === 0) return null;                                  // ~85 % attendance
      return Object.assign(run, run.type === 'easy' ? { averageHeartrate: 143 + (n % 3) - 1 } : {});
    });
    return s;
  };
  const today = '2027-01-11';
  const s = build();
  const ad = P.adaptation({ plan: s.training.plan, runs: s.runHistory, training: s.training, today, recoveryLogs: s.recoveryLogs });
  assert.ok(ad.attendance >= 0.8 && ad.attendance < 0.9, String(ad.attendance));
  assert.equal(ad.doseIncrease, true);
  const dose = propsOf(s, today).find(p => p.kind === 'doseIncrease');
  assert.ok(dose);
  assert.equal(dose.params.volume, 0.10);
  // the last readiness check was yellow -> not offered
  const s2 = build();
  s2.recoveryLogs.push({ date: '2027-01-10', sleepHours: 6, fatigue: 4, soreness: 3, note: '', readiness: 2, ill: false, pain: false, restingHr: null });
  assert.equal(propsOf(s2, today).some(p => p.kind === 'doseIncrease'), false);
  // pain logged in the window -> not offered
  const s3 = build();
  s3.runHistory[s3.runHistory.length - 1].pain = { area: 'knee', level: 3 };
  assert.equal(propsOf(s3, today).some(p => p.kind === 'doseIncrease'), false);
  // too early (week 3)
  assert.equal(P.adaptation({ plan: s.training.plan, runs: s.runHistory.filter(r => r.date < '2026-12-21'), training: s.training, today: '2026-12-21' }).doseIncrease, false);
});

// ---------------------------------------------------------------- S10 race result, post-race

test('S10: the goal half at 1:57:00 against a frozen 1:58:27 records ln(7020/7107); post-race block easy for 10 days', () => {
  const s = F.halfRunner;
  const { assessment } = ctxOf(s, '2026-12-01');
  const entry = Fit.freezeRecord({ assessment, goal: { meters: 21097.5 }, raceDate: '2027-04-11', today: '2027-04-04', rulesVersion: P.RULES_VERSION });
  assert.equal(entry.seconds, 7107);
  s.runHistory.push({ id: 'goal-race', source: 'manual', date: '2027-04-11', startTime: '09:00', type: 'race', distance: 21.1, movingSeconds: 7020, effort: 10, note: '',
    allOut: true, course: 'normal', planSessionId: 'plan-2027-04-11' });
  const result = P.matchRaceResult(entry, s.runHistory);
  assert.equal(result.runId, 'goal-race');
  assert.equal(result.seconds, 7020);
  assert.ok(Math.abs(result.residual - Math.log(7020 / 7107)) < 1e-12);
  // unlinked race within ±3 days at the distance also matches; a 10 km does not
  assert.equal(P.matchRaceResult(entry, [Object.assign({}, s.runHistory[s.runHistory.length - 1], { planSessionId: null, date: '2027-04-12' })]).runId, 'goal-race');
  assert.equal(P.matchRaceResult(entry, [{ id: 'x', date: '2027-04-11', type: 'race', distance: 10, movingSeconds: 2900 }]), null);
  // after the race: finished, 10 days easy only, first quality >= 10 days later
  const m = mat(s, '2027-04-13');
  assert.equal(m.status, 'finished');
  assert.ok(m.events.includes('postRace'));
  assert.deepEqual([m.postRace.start, m.postRace.end, m.postRace.firstQualityDate], ['2027-04-12', '2027-04-21', '2027-04-21']);
  assert.ok(m.postRace.days.length >= 3);
  for (const d of m.postRace.days) {
    assert.equal(d.session.key, false);
    assert.equal(d.session.type, 'recovery');
    assert.ok(d.date > '2027-04-12' && d.date <= '2027-04-21');
  }
  assert.equal(m.today.date === '2027-04-13' || m.next.date > '2027-04-13', true);
  assert.equal(P.validatePlan(m, { runs: s.runHistory }).violations.filter(v => v.code === 'postRace').length, 0);
});

// ---------------------------------------------------------------- run classification, race day

test('classifyRun: completed / harder / easier / partial / stopped / unplanned, with sRPE load', () => {
  const zones = Fit.zones(38.31, { weeklyKm: 40, hr: { maxHr: 189, lthr: 174 } });
  const ctx = P.makeCtx(zones, zones.hr, 382, 'cs');
  const easy = P.buildSession('easy', { km: 8 }, ctx, { date: '2026-12-10' });
  const tempo = P.buildSession('tempo', { min: 25 }, ctx, { date: '2026-12-10' });
  const a = { zones, hr: { caps: zones.hr } };
  const run = extra => Object.assign({ id: 'r', date: '2026-12-10', type: 'easy', distance: 8, movingSeconds: 3060, effort: 3 }, extra);
  assert.deepEqual(P.classifyRun(run({}), easy, a), { outcome: 'completed', signals: [], loadAU: 153 });
  assert.equal(P.classifyRun(run({ feel: 'harder' }), easy, a).outcome, 'harder');
  assert.equal(P.classifyRun(run({ effort: 6 }), easy, a).outcome, 'harder');
  assert.equal(P.classifyRun(run({ averageHeartrate: 165 }), easy, a).outcome, 'harder');
  assert.ok(P.classifyRun(run({ averageHeartrate: 165 }), easy, a).signals.includes('hrAboveCap'));
  assert.equal(P.classifyRun(run({ feel: 'easier' }), tempo, a).outcome, 'easier');
  assert.equal(P.classifyRun(run({ completion: 'partial' }), easy, a).outcome, 'partial');
  assert.equal(P.classifyRun(run({ distance: 5 }), easy, a).outcome, 'partial');
  assert.equal(P.classifyRun(run({ completion: 'stopped' }), easy, a).outcome, 'stopped');
  // a 5 km test logged without its warm-up is the whole session; a shorter one is not
  const trial = { type: 'timeTrial', plannedKm: 9.1, plannedMinutes: 60 };
  assert.equal(P.classifyRun(run({ type: 'test5k', distance: 5 }), trial, a).outcome, 'completed');
  assert.equal(P.classifyRun(run({ type: 'test5k', distance: 3 }), trial, a).outcome, 'partial');
  assert.equal(P.classifyRun(run({}), null, a).outcome, 'unplanned');
  // day statuses in the materialized week follow the classification
  const s = F.halfRunner;
  follow(s, '2026-12-01', '2026-12-06', (r, session) => (session.date === '2026-12-03' ? Object.assign(r, { feel: 'harder' }) : session.date === '2026-12-05' ? Object.assign(r, { completion: 'partial', distance: 3 }) : r));
  const week = mat(s, '2026-12-07').weeks[0].days.map(d => d.status);
  assert.deepEqual(week, ['rest', 'done', 'rest', 'harder', 'rest', 'partial', 'done']);
});

test('raceDay: target from the prediction (slower half of the 50 % range when unsure), pacing, HR cap, fuel and recovery', () => {
  const half = F.halfRunner;
  const { assessment } = ctxOf(half, '2026-12-01');
  const r = P.raceDay({ goal: { type: 'race', meters: 21097.5 }, prediction: assessment.goal, zones: assessment.zones, locale: 'cs' });
  assert.equal(r.key, 'half');
  assert.equal(r.slowHalf, false);
  assert.equal(r.seconds, 7107);
  assert.equal(r.pace, Math.round(7107 / 21.0975));
  assert.equal(r.pacing.startKm, 5);
  assert.deepEqual(r.pacing.startPace, [r.pace, Math.round(7107 / 21.0975 * 1.03)]);
  assert.equal(r.hrCap.bpm, assessment.zones.hr.lthr);
  assert.match(r.fuel.text, /30–60 g/);
  assert.equal(r.recovery.easyDays, 10);
  // first marathon from a low base: slower half of the 50 % range, hyponatraemia note over 4 h
  const mar = F.marathonLowVolume;
  const am = ctxOf(mar, '2026-12-01').assessment;
  const rm = P.raceDay({ goal: { type: 'race', meters: 42195 }, prediction: am.goal, zones: am.zones, firstMarathon: true, locale: 'en' });
  assert.equal(rm.slowHalf, true);
  assert.equal(rm.seconds, Math.round((am.goal.seconds + am.goal.p50[1]) / 2));
  assert.ok(rm.notes.some(n => n.code === 'hyponatremia'));
  assert.equal(rm.hrCap.bpm, am.zones.hr.marathonMax);
  assert.doesNotMatch(JSON.stringify(rm), /[ěščřžýáíéůú]/, 'English texts');
  // 5 km: even pacing, no fuel
  const r5 = P.raceDay({ goal: { meters: 5000 }, prediction: assessment.predictions[5000], zones: assessment.zones });
  assert.equal(r5.pacing.even, true);
  assert.equal(r5.fuel.code, '5k');
});
