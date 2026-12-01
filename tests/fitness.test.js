// VEYVO 0.6 WP-A: VeyvoFitness core maths (docs/plan-engine.md §2-§3, spec §5 "WP-A acceptance").
// Every expected value is output of the reference model
// research_notes/Přesnost generovaných plánů/backtest/veyvo_predict.js. Tolerances: times ±1 s,
// paces ±1 s, scores ±0.01.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const V = require('../src/core/fitness.js');
// the reference is local research material (not published): without it the frozen sums of its output are compared
let Ref = null;
try { Ref = require('../research_notes/Přesnost generovaných plánů/backtest/veyvo_predict.js'); } catch (e) { if (e.code !== 'MODULE_NOT_FOUND') throw e; }
const F = require('./fixtures/plan-states.js');

// ---------------------------------------------------------------- helpers

/** '4:23:38' / '52:36' / '6:03' -> seconds. */
function sec(text) { return text.split(':').map(Number).reduce((s, n) => s * 60 + n, 0); }
function near(actual, expected, tol, label) {
  assert.ok(Number.isFinite(actual), label + ': not a number (' + actual + ')');
  assert.ok(Math.abs(actual - expected) <= tol, label + ': ' + actual + ' vs ' + expected + ' (±' + tol + ')');
}
const time = (actual, text, label) => near(actual, sec(text), 1, label + ' ' + text);
const score = (actual, expected, label) => near(actual, expected, 0.01, label);
const one = (seconds, meters) => ({ primary: { seconds, meters }, secondary: null });
function checkBand(p, b50, b80, label) {
  if (b50) { time(p.p50[0], b50[0], label + ' 50 % lo'); time(p.p50[1], b50[1], label + ' 50 % hi'); }
  if (b80) { time(p.p80[0], b80[0], label + ' 80 % lo'); time(p.p80[1], b80[1], label + ' 80 % hi'); }
}
let seq = 0;
function run(date, type, km, seconds, extra) {
  return Object.assign({ id: 'r-' + (++seq), source: 'manual', date, startTime: '09:00', type, distance: km, movingSeconds: seconds, effort: 7, note: '' }, extra || {});
}
const TODAY = '2026-11-27';
const day = n => F.addDays(TODAY, -n);
const runnerProfile = (km, extra) => Object.assign({ name: 'T', goalDistanceKm: km, targetSeconds: null, days: [1, 3, 6], onboarded: true,
  goalType: 'race', raceDate: null, birthYear: null }, extra || {});

// ---------------------------------------------------------------- constants and reference parity

test('constants match the contract and the reference model', () => {
  assert.equal(V.MODEL_VERSION, 'universal-2026-11-29');
  assert.deepEqual(V.COEF.UP, { k0: 1.087701, bKm: -0.009124, bLvl: 0.012230, m0: 0.046824, mKm: -0.002778 });
  assert.deepEqual(V.COEF.DOWN, { k0: 1.078278, bKm: 0.002114, bLvl: -0.010529, m0: 0.036983, mKm: -0.003738 });
  assert.deepEqual(V.STD_METERS, [5000, 8045, 10000, 16090, 21097.5, 42195]);
  assert.deepEqual(V.LEVEL_CUTS_S, { '5K': [1320, 1620], '10K': [2700, 3300], 'HM': [6000, 7200], 'M': [12600, 15300] });
  assert.deepEqual(V.BANDS.M, [[-7.0, -4.0, 2.0, 5.0], [-6.5, -3.5, 4.5, 9.0], [-9.0, -3.5, 7.0, 13.5]]);
  assert.deepEqual(V.LOW_KM_BANDS.M, [-10.5, -5.5, 9.0, 20.5]);
  assert.deepEqual(V.EXTRAPOLATION_80, { M: { minAbsLn: 1.6, pct: [-8.2, 11.1] } });
  assert.deepEqual(V.VALID, { scoreMin: 27, scoreMax: 61, kmMin: 16, kmMax: 105, marathonMaxSeconds: 17100 });
  assert.deepEqual(V.ZONE_FRACTION, { easy: [0.65, 0.74], threshold: 0.88, interval: [0.975, 1.0], rep: 1.10 });
  assert.deepEqual(V.ANCHOR, { maxAgeDays: 183, decayDays: 60, near: 0.75, far: 0.25, halfQuality: 0.5 });
  assert.deepEqual(V.BEGINNER, { fiveKSeconds: 2100, minScore: 27 });
  assert.deepEqual(V.SIGNALS, { restingHr: { rise: 0.10, minDays: 2, recentDays: 3, baselineDays: 14, baselineMin: 7 },
    efficiency: { runs: 3, sd: 2, baselineRuns: 10 } });
  assert.ok(Object.isFrozen(V) && Object.isFrozen(V.COEF.UP) && Object.isFrozen(V.BANDS['5K'][0]), 'constants are frozen');
});

test('predictTime, predictTwo, band and dgScore reproduce veyvo_predict.js exactly', { skip: !Ref && 'the reference model is not published' }, () => {
  const D = [5000, 8045, 10000, 15000, 16090, 21097.5, 30000, 42195];
  for (const d1 of D) for (const d2 of D) for (const km of [0, 16, 31.9, 32, 48, 105, 200]) for (const pace of [190, 300, 420]) {
    const t1 = pace * d1 / 1000;
    const a = V.predictTime(t1, d1, d2, km), b = Ref.predictTime(t1, d1, d2, km);
    assert.ok(Math.abs(a - b) < 1e-9, `predictTime ${t1} ${d1}->${d2} @${km}`);
    // without fromMeters (or below the extrapolation threshold) the band is the reference band
    const rb = Ref.band(a, d2, km), vb = V.band(a, d2, km);
    assert.deepEqual(vb.p50, rb.p50);
    assert.deepEqual(vb.p80, rb.p80);
  }
  for (const km of [20, 40, 80]) {
    assert.equal(V.predictTwo({ t: 3150, d: 10000 }, { t: 7080, d: 21097.5 }, 42195, km),
      Ref.predictTwo({ t: 3150, d: 10000 }, { t: 7080, d: 21097.5 }, 42195, km));
  }
  for (const t of [900, 1262, 1500, 2400]) assert.equal(V.dgScore(t, 5000), Ref.dgScore(t, 5000));
});

/** The sums of everything a model returns on the grid of the test above. */
function modelSums(M) {
  const D = [5000, 8045, 10000, 15000, 16090, 21097.5, 30000, 42195], out = { time: 0, p50: 0, p80: 0, two: 0, score: 0 };
  for (const d1 of D) for (const d2 of D) for (const km of [0, 16, 31.9, 32, 48, 105, 200]) for (const pace of [190, 300, 420]) {
    const t = M.predictTime(pace * d1 / 1000, d1, d2, km), b = M.band(t, d2, km);
    out.time += t; out.p50 += b.p50[0] + 2 * b.p50[1]; out.p80 += b.p80[0] + 2 * b.p80[1];
  }
  for (const km of [20, 40, 80]) out.two += M.predictTwo({ t: 3150, d: 10000 }, { t: 7080, d: 21097.5 }, 42195, km);
  for (const t of [900, 1262, 1500, 2400]) out.score += M.dgScore(t, 5000);
  return out;
}
test('the same model gives the sums frozen from veyvo_predict.js', () => {
  const FROZEN = { time: 7818351.768725331, p50: 24006713.920465697, p80: 24621770.81894929, two: 46752.62895346826, score: 176.53700221408815 };
  const sums = modelSums(V);
  for (const k of Object.keys(FROZEN)) {
    assert.ok(Math.abs(sums[k] - FROZEN[k]) <= 1e-9 * Math.abs(FROZEN[k]), k + ' ' + sums[k]);
    if (Ref) assert.ok(Math.abs(modelSums(Ref)[k] - FROZEN[k]) <= 1e-9 * Math.abs(FROZEN[k]), 'reference ' + k);
  }
});

// ---------------------------------------------------------------- scores and formulas

test('Daniels–Gilbert scores', () => {
  score(V.dgScore(1500, 5000), 38.31, '25:00');
  score(V.dgScore(1200, 5000), 49.81, '20:00');
  score(V.dgScore(1800, 5000), 30.82, '30:00');
  score(V.dgScore(2100, 5000), 25.57, '35:00');
  score(V.dgScore(1440, 5000), 40.20, '24:00');
  score(V.dgScore(1262, 5000), 46.95, '21:02');
});

test('velocityAtVo2 inverts the VO2 cost; dgEquivalentTime inverts dgScore', () => {
  for (const v of [150, 200, 250, 320]) {
    const vo2 = -4.60 + 0.182258 * v + 0.000104 * v * v;
    near(V.velocityAtVo2(vo2), v, 1e-9, 'v ' + v);
  }
  for (const m of [5000, 10000, 21097.5, 42195]) for (const t of [m * 0.2, m * 0.3, m * 0.42]) {
    near(V.dgEquivalentTime(V.dgScore(t, m), m), t, 1e-6, 'equivalent ' + m);
  }
  near(V.paceAtFraction(V.dgScore(1500, 5000), 1), 60000 / V.velocityAtVo2(V.dgScore(1500, 5000)), 1e-9, 'pace at 100 %');
});

test('riegel and pctOfPace (Canova arithmetic)', () => {
  near(V.riegel(1500, 5000, 10000), 1500 * Math.pow(2, 1.06), 1e-9, 'default k 1.06');
  near(V.riegel(1500, 5000, 10000, 1.0), 3000, 1e-9, 'k 1.0');
  assert.equal(V.pctOfPace(300, 1.02), 294);
  assert.equal(V.pctOfPace(300, 0.90), 330);
  assert.equal(V.pctOfPace(300, 1), 300);
});

// ---------------------------------------------------------------- predictions

test('half 1:58:00 -> marathon (report check example)', () => {
  const rows = [
    [32, '4:23:38', ['4:14:25', '4:42:06'], ['3:59:55', '4:59:14']],
    [48, '4:19:50', ['4:10:44', '4:38:01'], ['3:56:27', '4:54:54']],
    [64, '4:16:04', null, null]
  ];
  for (const [km, point, b50, b80] of rows) {
    time(V.predictTime(7080, 21097.5, 42195, km), point, km + ' km');
    const p = V.prediction(one(7080, 21097.5), 42195, km);
    time(p.seconds, point, km + ' km prediction');
    checkBand(p, b50, b80, km + ' km');
    assert.equal(p.key, 'M');
  }
});

test('5 km 25:00 at 48 km/week', () => {
  time(V.predictTime(1500, 5000, 10000, 48), '52:36', '10 km');
  time(V.predictTime(1500, 5000, 21097.5, 48), '1:57:12', 'half');
});

test('reference runner: 5 km 25:00 at 40 km/week', () => {
  const p10 = V.prediction(one(1500, 5000), 10000, 40);
  time(p10.seconds, '52:52', '10 km');
  checkBand(p10, ['51:17', '54:43'], null, '10 km');

  const ph = V.prediction(one(1500, 5000), 21097.5, 40);
  time(ph.seconds, '1:58:27', 'half');
  checkBand(ph, ['1:55:29', '2:03:11'], ['1:51:20', '2:07:55'], 'half');
  assert.deepEqual(ph.flags, []);
  assert.equal(ph.lowConfidence, false);

  const pm = V.prediction(one(1500, 5000), 42195, 40);
  time(pm.seconds, '4:23:13', 'marathon');
  checkBand(pm, ['4:14:00', '4:41:38'], ['3:59:31', '4:58:45'], 'marathon');
  assert.ok(pm.flags.includes('marathonSlow'));
  assert.equal(pm.lowConfidence, true);
  assert.equal(pm.outOfRange, false);
  assert.equal(pm.modelVersion, 'universal-2026-11-29');
  assert.deepEqual(pm.pct, [-9.0, -3.5, 7.0, 13.5], 'slow level band, already wider than the extrapolation band');

  // shadow predictors from the same 5 km: Daniels–Gilbert lies outside the 80 % range
  time(pm.shadow.danielsGilbert, '3:57:55', 'Daniels–Gilbert');
  time(pm.shadow.riegel106, '3:59:47', 'Riegel 1.06');
  assert.ok(pm.shadow.danielsGilbert < pm.p80[0]);
});

test('band(): extrapolation widens only the 80 % edges of a marathon from far away', () => {
  const pred = 14000;                                             // middle marathon level
  const plain = V.band(pred, 42195, 40);
  const far = V.band(pred, 42195, 40, { fromMeters: 5000 });
  assert.deepEqual(far.p50, plain.p50);
  assert.deepEqual(plain.pct, [-6.5, -3.5, 4.5, 9.0]);
  assert.deepEqual(far.pct, [-8.2, -3.5, 4.5, 11.1]);
  assert.deepEqual(V.band(pred, 42195, 40, { fromMeters: 21097.5 }).pct, plain.pct, 'half -> marathon is not extrapolation');
  assert.deepEqual(V.band(3000, 10000, 40, { fromMeters: 42195 / 8 }).key, '10K');
  assert.deepEqual(V.band(sec('52:52'), 10000, 40, { fromMeters: 42195 }).pct, V.band(sec('52:52'), 10000, 40).pct, 'only the marathon key');
});

test('other prediction checks', () => {
  const low = V.prediction(one(1500, 5000), 42195, 25);
  time(low.seconds, '4:32:08', '25:00 @25');
  checkBand(low, null, ['4:03:34', '5:27:56'], '25:00 @25');
  assert.ok(low.flags.includes('lowVolume'));

  const slow = V.prediction(one(1800, 5000), 42195, 25);
  time(slow.seconds, '5:14:03', '30:00 @25');
  assert.ok(slow.flags.includes('outOfRange'));
  assert.equal(slow.outOfRange, true);

  assert.equal(V.predictTime(1500, 5000, 5000, 40), 1500);
  time(V.predictTime(7080, 21097.5, 5000, 48), '24:25', 'down: half -> 5 km');
  time(V.predictTime(14400, 42195, 21097.5, 40), '1:48:10', 'down: marathon -> half');

  const r1 = { t: 3150, d: 10000 }, r2 = { t: 7080, d: 21097.5 };
  time(V.predictTwo(r1, r2, 42195, 32), '4:23:47', 'two races @32');
  time(V.predictTwo(r1, r2, 42195, 48), '4:19:16', 'two races @48');
  time(V.predictTwo(r1, r2, 42195, 64), '4:14:50', 'two races @64');
  assert.equal(V.predictTwo(r2, r1, 42195, 48), V.predictTwo(r1, r2, 42195, 48), 'order does not matter');
});

test('course adjustment', () => {
  time(V.courseAdjusted(3000, 10000, 'hard'), '49:38', 'hard 10 km 50:00');
  time(V.courseAdjusted(6600, 21097.5, 'fast'), '1:53:28', 'fast half 1:50:00');
  assert.equal(V.courseAdjusted(3000, 10000, 'very'), null);
  assert.equal(V.courseAdjusted(3000, 10000, 'normal'), 3000);
  assert.equal(V.courseAdjusted(3000, 10000, null), 3000);
  const veryRun = run(day(10), 'race', 10.0, 3000, { course: 'very' });
  assert.deepEqual(V.anchorCandidates([veryRun], { today: TODAY, goalMeters: 10000 }), [], "'very' is excluded from candidates");
  const hardRun = run(day(10), 'race', 10.0, 3000, { course: 'hard' });
  const [c] = V.anchorCandidates([hardRun], { today: TODAY, goalMeters: 10000 });
  time(c.adjSeconds, '49:38', 'candidate adjSeconds');
  assert.equal(c.seconds, 3000);
  score(c.score, V.dgScore(c.adjSeconds, 10000), 'score from the adjusted time');
});

test('personal bias is applied to the prediction as exp(b)', () => {
  const plain = V.prediction(one(1500, 5000), 21097.5, 40);
  const pb = V.personalBias([{ result: { residual: 0.02 } }, { result: { residual: 0.04 } }]);
  const biased = V.prediction(one(1500, 5000), 21097.5, 40, { personalBias: pb });
  near(biased.seconds, plain.seconds * Math.exp(0.012), 1e-6, 'biased seconds');
  assert.equal(biased.personalBias, 0.012);
  const notApplied = V.prediction(one(1500, 5000), 21097.5, 40, { personalBias: V.personalBias([{ result: { residual: 0.05 } }]) });
  assert.equal(notApplied.seconds, plain.seconds);
});

// ---------------------------------------------------------------- zones

test('zones: 25:00 at 40 km/week', () => {
  const z = V.zones(V.dgScore(1500, 5000), { weeklyKm: 40 });
  time(z.easy.fast, '6:29', 'E fast');      // marathon pace + 15 s/km (second review, M7; Daniels alone: 6:03)
  time(z.easy.slow, '6:54', 'E slow');
  time(V.paceAtFraction(z.score, 0.88), '5:16', 'T before the clamp');
  time(z.tenK, '5:17', '10 km pace');
  time(z.threshold, '5:17', 'T clamped to the 10 km pace');
  time(z.interval.fast, '4:45', 'I fast');
  time(z.interval.slow, '4:51', 'I slow');
  time(z.rep, '4:24', 'R');
  time(z.marathon, '6:14', 'marathon pace');
  time(z.half, '5:37', 'half pace');
  time(z.fifteenK, '5:28', '15 km pace');
  assert.equal(z.sub[1000], z.fifteenK);
  assert.equal(z.sub[2000], z.half);
  assert.deepEqual(z.sub[3000], { fast: z.half, slow: z.marathon });
  assert.equal(z.hr, null, 'no HR data, no HR caps');
});

test('zones: 20:00 at 40 km/week, T 4:16 clamped to 4:19', () => {
  const z = V.zones(V.dgScore(1200, 5000), { weeklyKm: 40 });
  time(V.paceAtFraction(z.score, 0.88), '4:16', 'T before the clamp');
  time(z.threshold, '4:19', 'T clamped');
});

test('zones: HR caps from HRmax and LTHR', () => {
  const z = V.zones(40, { weeklyKm: 40, hr: { maxHr: 190, lthr: 170 } });
  assert.deepEqual(z.hr, { maxHr: 190, lthr: 170, recoveryMax: Math.round(Math.min(190 * 0.75, 170 * 0.85)),
    easyMax: Math.round(Math.min(190 * 0.80, 170 * 0.89)), marathonMax: Math.round(190 * 0.88) });
  assert.deepEqual(V.zones(40, { hr: { maxHr: 190, lthr: null } }).hr, { maxHr: 190, lthr: null, recoveryMax: 143, easyMax: 152, marathonMax: 167 });
  assert.equal(V.zones(40, { hr: { maxHr: null, lthr: null } }).hr, null);
});

test('legacyPaces has the derivePaces() shape with current-fitness paces', () => {
  const Workouts = require('../src/core/workouts.js');
  const z = V.zones(V.dgScore(1500, 5000), { weeklyKm: 40 });
  const p = V.legacyPaces(z, { targetSeconds: 1440 });
  const legacy = Workouts.derivePaces({ best5kSeconds: 1500, targetSeconds: 1440 });
  for (const key of Object.keys(legacy)) assert.ok(key in p, 'key ' + key);
  for (const key of ['easy', 'rep400', 'rep1k', 'threshold']) {
    assert.ok(Number.isInteger(p[key].fastSecPerKm) && Number.isInteger(p[key].slowSecPerKm), key + ' whole seconds');
    assert.ok(p[key].fastSecPerKm < p[key].slowSecPerKm, key + ' fast < slow');
    assert.ok(p[key].fastSecPerKm >= 150 && p[key].slowSecPerKm <= 720, key + ' within the watch range');
  }
  assert.deepEqual(p.easy, { fastSecPerKm: 389, slowSecPerKm: 414 });
  assert.deepEqual(p.rep1k, { fastSecPerKm: 285, slowSecPerKm: 291 });
  assert.deepEqual(p.threshold, { fastSecPerKm: Math.round(V.pctOfPace(z.threshold, 1.02)), slowSecPerKm: 317 });
  assert.equal(p.rep400.slowSecPerKm, 264);
  assert.equal(p.currentSecPerKm, 300);
  assert.equal(p.goalSecPerKm, 288);
  assert.equal(p.basis.best5kSeconds, 1500);
  assert.equal(p.goalReached, false);
  // rep paces come from fitness, never from the goal: a faster goal does not change them
  assert.deepEqual(V.legacyPaces(z, { targetSeconds: 1000 }).rep400, p.rep400);
  const zwo = require('../src/core/export/zwo.js');
  assert.ok(zwo.optionsFromPaces(p), 'zwo accepts the legacy shape');
  assert.equal(V.legacyPaces(null), null);
});

// ---------------------------------------------------------------- runner data

test('typicalWeeklyKm: complete Monday weeks before the week of today', () => {
  // Monday 2026-11-23 is the current week of 2026-11-27; earlier Mondays: 11-16, 11-09, 11-02, 10-26, 10-19
  const runs = [run('2026-10-19', 'easy', 10, 3600), run('2026-10-26', 'easy', 20, 7200), run('2026-11-02', 'easy', 30, 9000),
    run('2026-11-09', 'easy', 40, 12000), run('2026-11-16', 'easy', 50, 15000), run('2026-11-24', 'easy', 99, 30000)];
  assert.deepEqual(V.typicalWeeklyKm(runs, TODAY), { km: 30, weeksUsed: 5, source: 'log' });
  assert.deepEqual(V.typicalWeeklyKm(runs, TODAY, { excludeWeeks: ['2026-11-16'] }), { km: 25, weeksUsed: 4, source: 'log' });
  assert.deepEqual(V.typicalWeeklyKm(runs, TODAY, { excludeWeeks: ['2026-11-16', '2026-11-09'], declaredKm: 22 }),
    { km: 22, weeksUsed: 3, source: 'declared' });
  assert.deepEqual(V.typicalWeeklyKm(runs.slice(3), TODAY), { km: null, weeksUsed: 2, source: null });
  assert.deepEqual(V.typicalWeeklyKm([], TODAY, { declaredKm: 6 }), { km: 6, weeksUsed: 0, source: 'declared' });
  assert.deepEqual(V.typicalWeeklyKm(runs, TODAY, { weeks: 2 }), { km: null, weeksUsed: 2, source: null }, 'only 2 weeks scanned');
  assert.throws(() => V.typicalWeeklyKm(runs, '2026-13-01'), TypeError);
});

test('longestRecent: today − 30 <= date < today, whatever the completion', () => {
  const runs = [run(day(31), 'long', 25, 9000), run(day(30), 'long', 14, 5000, { completion: 'stopped' }), run(day(3), 'easy', 8, 2900),
    run(TODAY, 'long', 30, 11000)];
  assert.deepEqual(V.longestRecent(runs, TODAY), { km: 14, seconds: 5000, runId: runs[1].id });
  assert.equal(V.longestRecent([], TODAY), null);
  assert.equal(V.longestRecent(runs, TODAY, 10).km, 8);
});

test('anchor weights, ordering and the 0.75 weight for the nearer distance', () => {
  const r5 = run(day(30), 'race', 5.0, 1500, { course: 'normal' });
  const r10 = run(day(120), 'race', 10.0, 3150, { course: 'normal' });
  const list = V.anchorCandidates([r10, r5], { today: TODAY, goalMeters: 21097.5 });
  assert.deepEqual(list.map(c => c.runId), [r5.id, r10.id], 'the fresh 5 km outweighs the old 10 km');
  const w = (age, m) => Math.exp(-age / 60) * Math.exp(-Math.abs(Math.log(m / 21097.5)) / Math.LN2);
  near(list[0].weight, w(30, 5000), 1e-12, '5 km weight');
  near(list[1].weight, w(120, 10000), 1e-12, '10 km weight');
  assert.deepEqual([list[0].meters, list[0].ageDays, list[0].quality, list[0].floorOnly], [5000, 30, 1, false]);

  const pred = V.prediction({ primary: list[0], secondary: list[1] }, 21097.5, 40);
  const p10 = V.predictTime(3150, 10000, 21097.5, 40), p5 = V.predictTime(1500, 5000, 21097.5, 40);
  near(pred.seconds, Math.exp(0.75 * Math.log(p10) + 0.25 * Math.log(p5)), 1e-6, '10 km (nearer in log distance) gets 0.75');

  // goal fitness: the distance factor is 1 (R6)
  const fit = V.anchorCandidates([r10, r5], { today: TODAY, goalMeters: null });
  near(fit[0].weight, Math.exp(-30 / 60), 1e-12, 'fitness weight');

  const a = V.assess({ runs: [r5, r10], profile: runnerProfile(21.0975), training: F.emptyTraining(), today: TODAY });
  assert.equal(a.anchor.primary.runId, r5.id);
  assert.equal(a.anchor.secondary.runId, r10.id);
  score(a.candidateScore, 38.31, 'candidateScore');
});

test('candidate rules: suggested runs, allOut false, HR floor, age, distance, date', () => {
  const effort9 = run(day(5), 'run', 5.0, 1300, { effort: 9 });
  assert.deepEqual(V.anchorCandidates([effort9], { today: TODAY, goalMeters: 5000 }), [], 'effort 9, allOut undefined: not a candidate');
  assert.deepEqual(V.suggestedCandidates([effort9], { today: TODAY }), [effort9.id], 'but suggested');
  const confirmed = Object.assign({}, effort9, { allOut: true });
  assert.equal(V.anchorCandidates([confirmed], { today: TODAY, goalMeters: 5000 }).length, 1);
  assert.deepEqual(V.suggestedCandidates([confirmed], { today: TODAY }), []);

  const halfHearted = run(day(5), 'race', 10.0, 3000, { allOut: false });
  const [c] = V.anchorCandidates([halfHearted], { today: TODAY, goalMeters: 10000 });
  assert.equal(c.floorOnly, true);
  assert.equal(c.quality, 0.5);
  const lowHr = run(day(5), 'race', 10.0, 3000, { averageHeartrate: 150, maxHeartrate: 180 });
  assert.equal(V.anchorCandidates([lowHr], { today: TODAY, goalMeters: 10000 })[0].floorOnly, true, 'avg < 0.90 × max: floor only');
  const goodHr = run(day(5), 'race', 10.0, 3000, { averageHeartrate: 165, maxHeartrate: 180 });
  assert.equal(V.anchorCandidates([goodHr], { today: TODAY, goalMeters: 10000 })[0].floorOnly, false);

  const tooOld = run(day(184), 'race', 10.0, 3000);
  assert.equal(V.anchorCandidates([tooOld], { today: TODAY }).length, 0, 'older than 183 days');
  assert.equal(V.anchorCandidates([run(day(183), 'race', 10.0, 3000)], { today: TODAY }).length, 1, '183 days is in');
  assert.equal(V.anchorCandidates([run(TODAY, 'race', 10.0, 3000)], { today: TODAY }).length, 0, 'dated today: not yet');
  assert.equal(V.anchorCandidates([run(day(5), 'race', 11.0, 3300)], { today: TODAY }).length, 0, '11 km is no standard distance');
  assert.equal(V.anchorCandidates([run(day(5), 'test5k', 5.2, 1500)], { today: TODAY })[0].meters, 5000, '5.2 km snaps to 5 km');
  assert.equal(V.anchorCandidates([run(day(5), 'race', 21.1, 7500)], { today: TODAY })[0].meters, 21097.5);
  assert.equal(V.anchorCandidates([run(day(5), 'tempo', 10.0, 3000)], { today: TODAY }).length, 0, 'a tempo run is no candidate');
  assert.equal(V.anchorCandidates([run(day(5), 'tempo', 10.0, 3000, { allOut: true })], { today: TODAY }).length, 1, 'unless all-out');

  // an older race is only a fallback, flagged anchorOld
  const a = V.assess({ runs: [tooOld], profile: runnerProfile(10), training: F.emptyTraining(), today: TODAY });
  assert.equal(a.status, 'anchored');
  assert.ok(a.flags.includes('anchorOld') && a.goal.flags.includes('anchorOld'));
  const floor = V.assess({ runs: [halfHearted], profile: runnerProfile(10), training: F.emptyTraining(), today: TODAY });
  assert.ok(floor.flags.includes('anchorFloor'));
});

test('status: a 5 km in 36:00 is a beginner, with no predictions and no zones', () => {
  const runs = [run(day(5), 'test5k', 5.0, 2160)];
  const a = V.assess({ runs, profile: runnerProfile(5), training: F.emptyTraining(), today: TODAY });
  assert.equal(a.status, 'beginner');
  assert.equal(a.zones, null);
  assert.deepEqual(a.predictions, {});
  assert.equal(a.goal, null);
  const none = V.assess({ runs: [run(day(5), 'easy', 6, 2400)], profile: runnerProfile(5), training: F.emptyTraining(), today: TODAY });
  assert.equal(none.status, 'none');
  assert.equal(none.anchor, null);
  const training = F.emptyTraining();
  training.intake.level = 'beginner';
  assert.equal(V.assess({ runs: [run(day(5), 'test5k', 5.0, 1500)], profile: runnerProfile(5), training, today: TODAY }).status, 'beginner');
});

test('assess: accepted score drives zones; candidates drive predictions', () => {
  const runs = [run(day(10), 'test5k', 5.0, 1500)];
  const pending = V.assess({ runs, profile: runnerProfile(21.0975, { targetSeconds: 7200 }), training: F.emptyTraining(), today: TODAY });
  assert.equal(pending.accepted, null);
  assert.equal(pending.zones, null, 'no accepted score yet: no paces');
  assert.ok(pending.goal, 'but a prediction');
  const training = F.emptyTraining();
  training.fitness = [{ at: day(9), score: 38.31, source: 'initial', runIds: [runs[0].id], fromScore: null }];
  const a = V.assess({ runs, profile: runnerProfile(21.0975, { targetSeconds: 7200 }), training, today: TODAY });
  assert.deepEqual(a.accepted, { score: 38.31, at: day(9), source: 'initial' });
  assert.equal(a.zones.score, 38.31);
  // accepted score only, no candidate any more (run too old): predictions from the accepted score
  const later = F.addDays(TODAY, 400);
  const old = V.assess({ runs: [], profile: runnerProfile(10), training, today: later });
  assert.equal(old.status, 'anchored');
  assert.equal(old.anchor, null);
  near(old.predictions[5000].seconds, V.dgEquivalentTime(38.31, 5000), 1e-6, '5 km = the score equivalent');
  assert.ok(old.flags.includes('anchorOld'));
});

test('HR: observed peak beats Tanaka; Tanaka from birthYear; nothing gives null', () => {
  const races = [run(day(40), 'race', 10.0, 3000, { averageHeartrate: 176, maxHeartrate: 191 }),
    run(day(400), 'race', 10.0, 3000, { averageHeartrate: 180, maxHeartrate: 199 }),
    run(day(3), 'easy', 8, 3000, { averageHeartrate: 150, maxHeartrate: 205 })];
  assert.deepEqual(V.hrMax(races, TODAY, { birthYear: 1996 }), { bpm: 191, source: 'observed', runId: races[0].id });
  assert.deepEqual(V.hrMax([], TODAY, { birthYear: 1996 }), { bpm: 187, source: 'tanaka', plusMinus: 11 });
  assert.equal(V.hrMax([], TODAY, {}), null);
  assert.equal(V.hrMax(races.slice(2), TODAY), null, 'easy-run peaks do not count');
});

test('LTHR: latest all-out 5 km / 10 km / half × factor midpoint, never a marathon', () => {
  const runs = [run(day(60), 'race', 21.1, 6600, { averageHeartrate: 170, maxHeartrate: 182 }),
    run(day(20), 'race', 10.0, 2900, { averageHeartrate: 176, maxHeartrate: 188 }),
    run(day(5), 'race', 42.2, 14400, { averageHeartrate: 165, maxHeartrate: 180 })];
  assert.deepEqual(V.lthr(runs, TODAY), { bpm: Math.round(176 * 0.975), low: Math.round(176 * 0.95), high: 176,
    source: runs[1].id, distanceM: 10000 });
  assert.deepEqual(V.lthr([runs[0]], TODAY), { bpm: Math.round(170 * 1.02), low: 170, high: Math.round(170 * 1.04), source: runs[0].id, distanceM: 21097.5 });
  assert.equal(V.lthr([runs[2]], TODAY), null);
});

test('realism against half 1:58:27 at 40 km/week', () => {
  const p = V.prediction(one(1500, 5000), 21097.5, 40);
  assert.equal(V.realism(sec('2:00:00'), p), 'realistic');
  assert.equal(V.realism(sec('1:55:00'), p), 'ambitious');
  assert.equal(V.realism(sec('1:50:00'), p), 'unrealistic');
  assert.equal(V.realism(sec('2:30:00'), p), 'realistic');
  assert.equal(V.realism(null, p), null);
  assert.equal(V.realism(7200, null), null);
});

test('personal bias b = Σr / (n + 3), applied from n >= 2', () => {
  const pb = V.personalBias([{ result: { residual: 0.02 } }, { result: { residual: 0.04 } }]);
  near(pb.b, 0.012, 1e-12, 'b');
  assert.equal(pb.n, 2);
  assert.equal(pb.applied, true);
  const single = V.personalBias([{ result: { residual: 0.02 } }]);
  assert.equal(single.applied, false);
  assert.equal(single.n, 1);
  assert.deepEqual(V.personalBias([]), { b: 0, n: 0, applied: false });
  const withLate = V.personalBias([{ result: { residual: 0.02 } }, { late: true, result: { residual: 0.5 } }, { result: null }]);
  assert.equal(withLate.n, 1, 'late entries and entries without a result are excluded');
});

test('resting HR: +10 % on 2 of the last 3 days is red, once is not', () => {
  const logs = [];
  const start = '2026-11-01';
  for (let i = 0; i < 10; i++) logs.push({ date: F.addDays(start, i), restingHr: 50 });
  const red = logs.concat([{ date: F.addDays(start, 10), restingHr: 56 }, { date: F.addDays(start, 11), restingHr: 57 }]);
  const sig = V.restingHrSignal(red, F.addDays(start, 11));
  assert.equal(sig.level, 'red');
  assert.equal(sig.baseline, 50);
  assert.deepEqual(sig.values, [50, 56, 57]);
  assert.equal(sig.n, 9);
  const once = logs.concat([{ date: F.addDays(start, 10), restingHr: 56 }]);
  assert.equal(V.restingHrSignal(once, F.addDays(start, 10)).level, null);
  assert.equal(V.restingHrSignal(red.slice(5), F.addDays(start, 11)).level, null, 'fewer than 7 baseline values');
  assert.equal(V.restingHrSignal([], TODAY).level, null);
});

test('easy efficiency: last 3 easy runs against the previous 10', () => {
  const runs = [];
  for (let i = 0; i < 10; i++) runs.push(run(F.addDays('2026-09-01', 3 * i), 'easy', 8, 8 * 360, { averageHeartrate: 145 + (i % 2 ? 1 : -1) }));
  const steady = runs.concat([0, 1, 2].map(i => run(F.addDays('2026-10-15', i * 2), 'easy', 8, 8 * 360, { averageHeartrate: 145 })));
  const s = V.easyEfficiency(steady, TODAY);
  assert.equal(s.n, 10);
  near(s.recent, 145 * 6, 1e-9, 'beats per km');
  assert.equal(s.elevated, false);
  assert.equal(s.improved, false);
  const drift = runs.concat([0, 1, 2].map(i => run(F.addDays('2026-10-15', i * 2), 'easy', 8, 8 * 360, { averageHeartrate: 158 })));
  assert.equal(V.easyEfficiency(drift, TODAY).elevated, true);
  const better = runs.concat([0, 1, 2].map(i => run(F.addDays('2026-10-15', i * 2), 'easy', 8, 8 * 330, { averageHeartrate: 145 })));
  assert.equal(V.easyEfficiency(better, TODAY).improved, true);
  const capped = V.easyEfficiency(drift, TODAY, { hrCap: 150 });
  assert.equal(capped.elevated, false, 'runs above the HR cap are not easy runs');
  assert.equal(capped.n, 7);
  assert.equal(V.easyEfficiency(drift.slice(5), TODAY).elevated, false, 'needs the full baseline window');
});

// ---------------------------------------------------------------- contract fixtures

test('fixtures: assess() reproduces the contract EXPECT values', () => {
  for (const name of F.NAMES) {
    const s = F[name], want = F.EXPECT[name];
    const a = V.assess({ runs: s.runHistory, profile: s.profile, training: s.training, today: F.TODAY[name] });
    assert.equal(a.status, want.status, name + ' status');
    assert.equal(a.weeklyKm.source, want.weeklyKm.source, name + ' weekly source');
    assert.equal(a.weeklyKm.weeksUsed, want.weeklyKm.weeksUsed, name + ' weeksUsed');
    near(a.weeklyKm.km, want.weeklyKm.km, 1e-9, name + ' weekly km');
    assert.equal(a.longest30.km, want.longest30Km, name + ' longest30');
    assert.equal(a.anchor ? a.anchor.primary.runId : null, want.anchorRunId, name + ' anchor');
    assert.equal(a.candidateScore, want.candidateScore, name + ' candidateScore');
    assert.equal(a.accepted ? a.accepted.score : null, want.acceptedScore, name + ' accepted');
    const observed = a.hr && a.hr.max && a.hr.max.source === 'observed' ? a.hr.max.bpm : null;
    assert.equal(observed, want.hrMaxObserved, name + ' HRmax observed');
    if (want.flags) assert.deepEqual(a.flags, want.flags, name + ' flags');
    if (a.status === 'anchored' && a.accepted) assert.ok(a.zones, name + ' zones');
  }
});

test('owner fixture: 21:02 all-out at 15.8 km/week', () => {
  const s = F.ownerV2;
  const a = V.assess({ runs: s.runHistory, profile: s.profile, training: s.training, today: F.TODAY.ownerV2 });
  assert.deepEqual(a.flags, ['lowVolume', 'outOfRange']);
  const p = a.predictions[10000];
  time(p.seconds, '45:50', '10 km');
  checkBand(p, ['43:32', '47:54'], null, '10 km');
  assert.ok(p.flags.includes('lowVolume') && p.outOfRange, 'km < 16: out of range');
  assert.equal(a.zones, null, 'no accepted score yet');
  assert.deepEqual(a.suggested, ['m-fx-owner-5'], 'the effort-9 run is a suggested candidate');
});

test('halfRunner fixture: the reference runner as a state', () => {
  const s = F.halfRunner;
  const a = V.assess({ runs: s.runHistory, profile: s.profile, training: s.training, today: F.TODAY.halfRunner });
  const z = a.zones;
  time(z.easy.fast, '6:29', 'E fast');      // marathon pace + 15 s/km (second review, M7; Daniels alone: 6:03)
  time(z.easy.slow, '6:54', 'E slow');
  time(z.threshold, '5:17', 'T');
  time(a.goal.seconds, '1:58:27', 'half');
  checkBand(a.goal, ['1:55:29', '2:03:11'], ['1:51:20', '2:07:55'], 'half');
  assert.equal(a.realism, 'realistic', '2:00:00 target');
  assert.deepEqual(a.flags, []);
  assert.ok(a.goal.projection && a.goal.projection.weeklyKm > 40, 'projection at the planned volume');
  assert.deepEqual(a.hr.max, { bpm: 189, source: 'observed', runId: a.anchor.primary.runId });
  assert.equal(a.hr.lthr.distanceM, 5000);
  assert.deepEqual(z.hr, a.hr.caps);
  for (const m of [5000, 10000, 21097.5, 42195]) assert.equal(a.predictions[m].meters, m);
  time(a.predictions[42195].seconds, '4:23:13', 'marathon');
});

test('freezeRecord builds a PredictionLogEntry', () => {
  const s = F.halfRunner;
  const a = V.assess({ runs: s.runHistory, profile: s.profile, training: s.training, today: '2027-04-04' });
  const e = V.freezeRecord({ assessment: a, goal: { meters: 21097.5 }, raceDate: '2027-04-11', today: '2027-04-04', rulesVersion: 1 });
  assert.equal(e.id, '2027-04-11|21097.5');
  assert.deepEqual([e.raceDate, e.meters, e.frozenAt, e.late, e.modelVersion, e.rulesVersion],
    ['2027-04-11', 21097.5, '2027-04-04', false, 'universal-2026-11-29', 1]);
  assert.equal(e.seconds, Math.round(a.goal.seconds));
  assert.deepEqual(e.p50, a.goal.p50.map(Math.round));
  assert.deepEqual(e.anchor.runIds, [a.anchor.primary.runId]);
  assert.equal(e.anchor.score, 38.31);
  assert.equal(e.result, null);
  assert.deepEqual(Object.keys(e).sort(), ['anchor', 'flags', 'frozenAt', 'id', 'late', 'lowConfidence', 'meters', 'modelVersion', 'outOfRange',
    'p50', 'p80', 'personalBias', 'raceDate', 'result', 'rulesVersion', 'seconds', 'shadow', 'weeklyKm']);
  assert.equal(V.freezeRecord({ assessment: a, goal: 21097.5, raceDate: '2027-04-11', today: '2027-04-12' }).late, true);
  const tuneUp = V.freezeRecord({ assessment: a, goal: 10000, raceDate: '2027-03-07', today: '2027-03-01', rulesVersion: 1 });
  assert.equal(tuneUp.meters, 10000);
});

// ---------------------------------------------------------------- purity and loading

test('purity: no clock reads, no DOM, codes only', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'fitness.js'), 'utf8');
  assert.ok(!/Date\.now|new Date\(\s*\)|performance\.now|document\.|window\./.test(src), 'no clock or DOM access');
  const RealDate = global.Date;
  class StrictDate extends RealDate {
    constructor(...args) { if (!args.length) throw new Error('clock read'); super(...args); }
    static now() { throw new Error('clock read'); }
  }
  global.Date = StrictDate;
  try {
    for (const name of F.NAMES) {
      const s = F[name], today = F.TODAY[name];
      const a = V.assess({ runs: s.runHistory, profile: s.profile, training: s.training, today });
      V.restingHrSignal(s.recoveryLogs, today);
      V.easyEfficiency(s.runHistory, today);
      if (a.zones) V.legacyPaces(a.zones, { targetSeconds: s.profile.targetSeconds });
      if (a.goal && s.profile.raceDate) V.freezeRecord({ assessment: a, goal: a.goal.meters, raceDate: s.profile.raceDate, today, rulesVersion: 1 });
      // every flag and verdict is a code
      for (const f of a.flags) assert.match(f, /^[a-z][A-Za-z]+$/);
    }
  } finally {
    global.Date = RealDate;
  }
});

test('classic script: loads as the VeyvoFitness global next to VeyvoRuns', () => {
  const ctx = vm.createContext({});
  for (const file of ['runs-model.js', 'fitness.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'core', file), 'utf8'), ctx, { filename: file });
  }
  const G = vm.runInContext('globalThis.VeyvoFitness', ctx);
  assert.equal(G.MODEL_VERSION, 'universal-2026-11-29');
  assert.ok(Math.abs(G.predictTime(1500, 5000, 21097.5, 40) - V.predictTime(1500, 5000, 21097.5, 40)) < 1e-9);
  assert.equal(vm.runInContext('typeof module', ctx), 'undefined');
});
