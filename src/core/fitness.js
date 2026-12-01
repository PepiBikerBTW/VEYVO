/*
 * VeyvoFitness - current-fitness maths for the VEYVO 0.6 plan engine (docs/plan-engine.md §2-§3).
 *
 * Classic UMD script: no DOM, no network, no clock (`today` is always passed in as 'YYYY-MM-DD'),
 * no texts (every verdict is a code). Depends only on VeyvoRuns (calendar helpers, run validity),
 * read-only. Units: seconds, metres (`meters`), s/km, km in stored runs (`Run.distance`).
 *
 * Unlike VeyvoWorkouts.derivePaces, everything here is anchored on the runner's CURRENT performance
 * (races, tests, confirmed all-out runs), never on the goal time.
 *
 * ---------------------------------------------------------------- formulas
 *
 * Daniels–Gilbert "skóre kondice" (never branded "VDOT", a trademark of The Run SMART Project):
 *   v = d / tm [m/min], tm = t / 60
 *   VO2(v)  = −4.60 + 0.182258·v + 0.000104·v²
 *   %max(t) = 0.8 + 0.1894393·e^(−0.012778·tm) + 0.2989558·e^(−0.1932605·tm)
 *   score   = VO2(v) / %max(t)
 *   velocityAtVo2 is the positive root of the quadratic; paceAtFraction(score, f) = 60000 / v(score·f).
 *   dgEquivalentTime(score, d) solves dgScore(t, d) = score by bisection (the Daniels shadow predictor).
 *
 * Universal race-time model (exact port of research_notes/Přesnost generovaných plánů/backtest/
 * veyvo_predict.js, fitted on Vickers & Vertosick 2016, n = 2 164, out-of-fold):
 *   km  = (clamp(weeklyKm, 0, 160) − 50) / 10,   lvl = (dgScore(t1, d1) − 45) / 5,   L = ln(d2 / d1)
 *   fade(d) = clamp(ln(d / 21097.5) / ln 2, 0, 1)         marathon-fade ramp, Δf = fade(d2) − fade(d1)
 *   ln(T2 / t1) = L·(k0 + bKm·km + bLvl·lvl) + Δf·(m0 + mKm·km)     COEF.UP when d2 ≥ d1, else COEF.DOWN
 *   Two races: T = exp(0.75·ln T_near + 0.25·ln T_far), near = smaller |ln(d2 / d)|.
 *   Course (Vickers, Additional file 1; marathon back-solved): adj = d / (d / t + COURSE_ADJ[course][d]),
 *   the adjustment in m/s; distances without a coefficient use the nearest one in log distance.
 *
 * Bands (report §4, Decision D1): actual time relative to the prediction, % [lo80, lo50, hi50, hi80],
 *   by the standard distance nearest the target (log) and the PREDICTED level; under 32 km/week widened
 *   with LOW_KM_BANDS; for the marathon from |ln(d2/d1)| ≥ 1.6 the 80 % edges widen to −8.2 / +11.1 %.
 *
 * Zones (report §5; Daniels fractions via the report; Friel LTHR zones; Tanaka 2001):
 *   E = 65–74 % of score, T = max(88 %, 10 km pace), I = 97.5–100 %, R = 110 %;
 *   marathon / half / 10 km / 15 km paces from the universal model; sub-threshold reps by length
 *   (1 km ≈ 15 km pace, 2 km ≈ half pace, 3 km between half and marathon pace, sirpoc84).
 *   HR caps: recovery ≤ min(75 % HRmax, 85 % LTHR), easy ≤ min(80 % HRmax, 89 % LTHR), MP ≤ 88 % HRmax.
 *   HRmax = highest observed peak on candidate runs (365 days), else Tanaka 208 − 0.7·age (±11 bpm).
 *   LTHR = whole-run average HR of the latest all-out 5 km / 10 km / half × the midpoint of its factor.
 *   pctOfPace(p, pct) = p × (2 − pct) (Canova arithmetic via Davis: 102 % of 5:00 = 4:54).
 *
 * Signals (report §10, Vigil 1995, Nuuttila 2022; thresholds are inference, SIGNALS):
 *   resting HR: ≥ +10 % over the mean of the 14 days before the last 3 days, on ≥ 2 of those 3 days.
 *   easy efficiency: beats per km (avg HR × pace) of the last 3 easy runs vs the previous 10.
 *   personal bias (report §12): b = Σr / (n + 3), r = ln(actual / predicted), applied from n ≥ 2.
 *
 * Evidence and "verify" status of every constant: docs/plan-engine.md §5.1.
 */
(function (root) {
  'use strict';

  const Runs = root.VeyvoRuns || (typeof require === 'function' ? require('./runs-model.js') : null);
  if (!Runs) throw new Error('VeyvoFitness needs VeyvoRuns: load src/core/runs-model.js first.');

  const deepFreeze = o => { Object.values(o).forEach(v => { if (v && typeof v === 'object') deepFreeze(v); }); return Object.freeze(o); };

  // ---------------------------------------------------------------- constants (docs/plan-engine.md §2, §5.1)

  const MODEL_VERSION = 'universal-2026-11-29';
  // Backtest fit, = veyvo_predict.js to 6 dp (measured).
  const COEF = deepFreeze({
    UP: { k0: 1.087701, bKm: -0.009124, bLvl: 0.012230, m0: 0.046824, mKm: -0.002778 },   // shorter -> longer
    DOWN: { k0: 1.078278, bKm: 0.002114, bLvl: -0.010529, m0: 0.036983, mKm: -0.003738 }  // longer -> shorter
  });
  const STD_METERS = Object.freeze([5000, 8045, 10000, 16090, 21097.5, 42195]); // Vickers dataset distances
  const BAND_STD = Object.freeze({ 5000: '5K', 10000: '10K', 21097.5: 'HM', 42195: 'M' });
  // Out-of-fold residual bands, verbatim from veyvo_predict.js (measured).
  const LEVEL_CUTS_S = deepFreeze({ '5K': [1320, 1620], '10K': [2700, 3300], 'HM': [6000, 7200], 'M': [12600, 15300] });
  const BANDS = deepFreeze({
    '5K': [[-6.0, -3.5, 1.5, 4.0], [-7.5, -3.5, 4.0, 9.5], [-10.5, -5.0, 5.5, 12.5]],
    '10K': [[-4.0, -2.0, 2.5, 5.5], [-7.0, -3.0, 3.5, 8.0], [-11.0, -5.5, 4.0, 9.0]],
    'HM': [[-5.5, -3.5, 2.0, 5.0], [-6.0, -2.5, 4.0, 8.0], [-10.5, -4.5, 4.5, 9.0]],
    'M': [[-7.0, -4.0, 2.0, 5.0], [-6.5, -3.5, 4.5, 9.0], [-9.0, -3.5, 7.0, 13.5]]
  });
  const LOW_KM_BANDS = deepFreeze({
    '5K': [-9.5, -5.0, 5.5, 12.0], '10K': [-9.5, -5.0, 4.5, 9.0],
    'HM': [-9.5, -4.0, 6.0, 11.0], 'M': [-10.5, -5.5, 9.0, 20.5]
  });
  const LOW_KM = 32;                                                     // LOW_KM_BANDS below this (measured)
  const EXTRAPOLATION_80 = deepFreeze({ M: { minAbsLn: 1.6, pct: [-8.2, 11.1] } }); // report §4, 80 % only (D1)
  // Course adjustment in m/s (Vickers Additional file 1; marathon back-solved, verify).
  const COURSE_ADJ = deepFreeze({
    hard: { 5000: 0.1129, 10000: 0.0246, 21097.5: 0.0336, 42195: 0.0151 },
    fast: { 5000: -0.0238, 10000: -0.0781, 21097.5: -0.0978, 42195: -0.0410 }
  });
  const VALID = deepFreeze({ scoreMin: 27, scoreMax: 61, kmMin: 16, kmMax: 105, marathonMaxSeconds: 17100 }); // backtest range
  const MARATHON_SLOW_SECONDS = 15300;                                   // 4:15, report §4 low-confidence flag
  const ZONE_FRACTION = deepFreeze({ easy: [0.65, 0.74], threshold: 0.88, interval: [0.975, 1.0], rep: 1.10 }); // Daniels, verify
  const HR_RULES = deepFreeze({
    z1MaxOfHrmax: 0.75, z1MaxOfLthr: 0.85, z2CapOfHrmax: 0.80, z2CapOfLthr: 0.89, mpCapOfHrmax: 0.88, // Friel / report §5, verify
    lthrFactor: { 5000: [0.96, 0.99], 10000: [0.95, 1.00], 21097.5: [1.00, 1.04] },
    tanaka: [208, 0.7], tanakaSd: 11,                                                                   // Tanaka 2001, verify
    // plausibility (0.6 review M9): peaks outside 120-220, or > 20 bpm from the age estimate, are sensor errors
    peakRange: [120, 220], lthrRange: [90, 210], maxTanakaGap: 20
  });
  const HR_WINDOW_DAYS = 365;                                            // HRmax peaks: last 365 days (contract §3.5)
  const ANCHOR = deepFreeze({ maxAgeDays: 183, decayDays: 60, near: 0.75, far: 0.25, halfQuality: 0.5 });
  const BEGINNER = deepFreeze({ fiveKSeconds: 2100, minScore: 27 });
  const SIGNALS = deepFreeze({
    restingHr: { rise: 0.10, minDays: 2, recentDays: 3, baselineDays: 14, baselineMin: 7 },  // Vigil, report §10, verify
    efficiency: { runs: 3, sd: 2, baselineRuns: 10 }                                         // Nuuttila, report §10, verify
  });
  const SUGGEST_EFFORT = 9;                // a type 'run' with effort >= 9 is a *suggested* candidate (contract §3.1)
  const FLOOR_HR_RATIO = 0.90;             // avg < 90 % of the run's peak HR -> floor only (contract §3.1)
  const FIVE_K_KM = [4.95, 5.2];           // VeyvoRuns.isFiveKAttempt window
  const ATTEMPT_TOLERANCE = 0.03;          // VeyvoRuns.isAttempt tolerance
  const MIN_PLAUSIBLE_PACE = 120;          // s/km, same typo guard as VeyvoRuns
  const GOAL_METERS = Object.freeze([5000, 10000, 21097.5, 42195]);
  const PREDICT_METERS = GOAL_METERS;
  const FLAG_ORDER = Object.freeze(['lowVolume', 'marathonSlow', 'anchorOld', 'scoreOld', 'anchorFloor', 'outOfRange']);
  const SCORE_MAX_AGE_DAYS = 365;          // an accepted score older than this never sets paces (0.6 review M7)
  // 0.6 second review (M5): what may feed the volume and the longest run. A GPS glitch, a car or a bike ride is not
  // training: faster than 2:10 /km or (from 1.5 km) than a score of 86, slower than 20:00 /km, over 100 km, or an
  // ordinary run faster than 0.62 x the runner's own median pace. Races of 15+ km are no measure of the long run (M2).
  const PLAUSIBLE = deepFreeze({ fastest: 130, slowest: 1200, scoreMax: 86, scoreFromKm: 1.5, kmMax: 100, medianShare: 0.62, medianFromKm: 3, medianRuns: 4, raceLongKm: 15 });
  const EASY_BELOW_MP = 15;                // s/km: the fast end of easy is at least this much slower than marathon pace (M7)
  const EASY_MIN_WIDTH = 25;               // s/km: the easy range never collapses below this width
  const PROJECTION_WEEKS = 8;              // report §3: planned mean of the last 8 weeks before the taper

  // ---------------------------------------------------------------- small helpers

  function isNum(v) { return typeof v === 'number' && Number.isFinite(v); }
  function isObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
  function requireToday(today) {
    if (!Runs.isDateKey(today)) throw new TypeError("today must be a valid 'YYYY-MM-DD' date");
    return today;
  }
  function round2(x) { return Math.round(x * 100) / 100; }
  function mean(list) { return list.reduce((s, x) => s + x, 0) / list.length; }
  function sampleSd(list) {
    if (list.length < 2) return 0;
    const m = mean(list);
    return Math.sqrt(list.reduce((s, x) => s + (x - m) * (x - m), 0) / (list.length - 1));
  }
  function nearestInLog(value, options) {
    return options.reduce((a, b) => Math.abs(Math.log(value / b)) < Math.abs(Math.log(value / a)) ? b : a);
  }
  function runDate(run) { return String(run.date).slice(0, 10); }
  function runKm(run) { return Number(run.distance); }
  function runSeconds(run) { return Number(run.movingSeconds); }
  /** Valid runs (VeyvoRuns rules) with a numeric moving time, chronological. */
  function validRuns(runs) { return Runs.sortRuns(runs).filter(r => isNum(runSeconds(r)) && runSeconds(r) > 0); }
  function orderFlags(set) { return FLAG_ORDER.filter(f => set.has(f)); }

  // ---------------------------------------------------------------- formulas

  /** Daniels–Gilbert score of a performance (seconds over meters). */
  function dgScore(seconds, meters) {
    const tm = seconds / 60, v = meters / tm;
    const vo2 = -4.60 + 0.182258 * v + 0.000104 * v * v;
    const pct = 0.8 + 0.1894393 * Math.exp(-0.012778 * tm) + 0.2989558 * Math.exp(-0.1932605 * tm);
    return vo2 / pct;
  }
  /** Velocity (m/min) at which the Daniels VO2 cost equals vo2: positive root of the quadratic. */
  function velocityAtVo2(vo2) {
    const a = 0.000104, b = 0.182258, c = -4.60 - vo2;
    return (-b + Math.sqrt(b * b - 4 * a * c)) / (2 * a);
  }
  /** Pace (s/km) at `fraction` of the score (Daniels zones: E 0.65-0.74, T 0.88, I 0.975-1.0, R 1.10). */
  function paceAtFraction(score, fraction) { return 60000 / velocityAtVo2(score * fraction); }
  /** Time (s) over meters that gives exactly `score` (bisection; the Daniels–Gilbert shadow predictor). */
  function dgEquivalentTime(score, meters) {
    let lo = meters * 0.03, hi = meters * 3.6;   // 0:30 /km .. 60:00 /km
    for (let i = 0; i < 200 && hi - lo > 1e-9; i++) {
      const mid = (lo + hi) / 2;
      if (dgScore(mid, meters) > score) lo = mid; else hi = mid;
    }
    return (lo + hi) / 2;
  }
  /** Riegel power law (shadow predictor). */
  function riegel(seconds, fromM, toM, k) { return seconds * Math.pow(toM / fromM, k === undefined ? 1.06 : k); }
  /** Course-corrected time: 'normal'/unknown -> unchanged, 'fast'/'hard' -> d / (d/t + adj), 'very' -> null. */
  function courseAdjusted(seconds, meters, course) {
    if (course === 'very') return null;
    const table = COURSE_ADJ[course];
    if (!table) return seconds;
    const adj = table[nearestInLog(meters, GOAL_METERS)];
    return meters / (meters / seconds + adj);
  }
  // Marathon-fade ramp: 0 up to the half marathon, 1 at the marathon, linear in log distance between.
  function fade(d) { return Math.min(1, Math.max(0, Math.log(d / 21097.5) / Math.LN2)); }
  /** Universal model, exact port of veyvo_predict.js predictTime. */
  function predictTime(t1, d1, d2, weeklyKm) {
    const c = d2 >= d1 ? COEF.UP : COEF.DOWN;
    const L = Math.log(d2 / d1);
    const km = (Math.min(160, Math.max(0, weeklyKm)) - 50) / 10;
    const lvl = (dgScore(t1, d1) - 45) / 5;
    const k = c.k0 + c.bKm * km + c.bLvl * lvl;
    const dp = fade(d2) - fade(d1);
    return t1 * Math.exp(L * k + dp * (c.m0 + c.mKm * km));
  }
  /** Two races {t, d}: 0.75 / 0.25 in log toward the one nearer the target (exact port). */
  function predictTwo(r1, r2, d2, weeklyKm) {
    const [near, far] = Math.abs(Math.log(d2 / r1.d)) <= Math.abs(Math.log(d2 / r2.d)) ? [r1, r2] : [r2, r1];
    const pn = predictTime(near.t, near.d, d2, weeklyKm);
    const pf = predictTime(far.t, far.d, d2, weeklyKm);
    return Math.exp(ANCHOR.near * Math.log(pn) + ANCHOR.far * Math.log(pf));
  }
  /** Confidence bands around a prediction (contract §2.2 steps 1-5). */
  function band(predSec, d2, weeklyKm, options) {
    const opts = isObject(options) ? options : {};
    const std = nearestInLog(d2, GOAL_METERS);
    const key = BAND_STD[std];
    const [c1, c2] = LEVEL_CUTS_S[key].map(c => c * d2 / std);      // rough rescale for non-standard distances
    let b = BANDS[key][predSec < c1 ? 0 : predSec < c2 ? 1 : 2].slice();
    if (weeklyKm < LOW_KM) {
      const w = LOW_KM_BANDS[key];
      b = [Math.min(b[0], w[0]), Math.min(b[1], w[1]), Math.max(b[2], w[2]), Math.max(b[3], w[3])];
    }
    const ex = EXTRAPOLATION_80[key];
    if (ex && isNum(opts.fromMeters) && opts.fromMeters > 0 && Math.abs(Math.log(d2 / opts.fromMeters)) >= ex.minAbsLn) {
      b[0] = Math.min(b[0], ex.pct[0]);
      b[3] = Math.max(b[3], ex.pct[1]);
    }
    const at = p => predSec * (1 + p / 100);
    return { p50: [at(b[1]), at(b[2])], p80: [at(b[0]), at(b[3])], pct: b, key };
  }
  /** Canova percentage of a pace: 102 % of 300 s/km = 294, 90 % = 330. */
  function pctOfPace(pace, pct) { return Math.round(pace * (2 - pct) * 1e6) / 1e6; }

  // ---------------------------------------------------------------- from the runner's data

  /**
   * Mean km of the last `weeks` complete Monday weeks before the week of today (contract §3.4, R1, R15).
   * A week counts when its Monday is on/after the Monday of the first logged run and it is not excluded.
   */
  function typicalWeeklyKm(runs, today, options) {
    requireToday(today);
    const opts = isObject(options) ? options : {};
    const declared = isNum(opts.declaredKm) && opts.declaredKm >= 0 ? opts.declaredKm : null;
    const exclude = new Set(Array.isArray(opts.excludeWeeks) ? opts.excludeWeeks : []);
    const weeks = Number.isInteger(opts.weeks) && opts.weeks > 0 ? opts.weeks : 8;
    const list = plausibleRuns(runs).filter(r => runDate(r) < today);
    const fallback = used => ({ km: declared, weeksUsed: used, source: declared === null ? null : 'declared' });
    if (!list.length) return fallback(0);
    const firstMonday = Runs.weekStartOf(runDate(list[0]));
    const thisMonday = Runs.weekStartOf(today);
    const totals = [];
    for (let i = 1; i <= weeks; i++) {
      const monday = Runs.addDays(thisMonday, -7 * i);
      if (monday < firstMonday) break;
      if (exclude.has(monday)) continue;
      const sunday = Runs.addDays(monday, 6);
      totals.push(list.filter(r => runDate(r) >= monday && runDate(r) <= sunday).reduce((s, r) => s + runKm(r), 0));
    }
    if (totals.length >= 4) return { km: mean(totals), weeksUsed: totals.length, source: 'log' };
    return fallback(totals.length);
  }

  /** Longest run dated today − days <= date < today, whatever its completion (R2); no races of 15+ km (M2), no glitches (M5). */
  function longestRecent(runs, today, days) {
    requireToday(today);
    const from = Runs.addDays(today, -(Number.isInteger(days) && days > 0 ? days : 30));
    let best = null;
    for (const r of plausibleRuns(runs)) {
      const d = runDate(r);
      if (d < from || d >= today || isLongRace(r)) continue;
      if (!best || runKm(r) > best.km) best = { km: runKm(r), seconds: runSeconds(r), runId: r.id };
    }
    return best;
  }

  /** Snapped standard distance (m) of a run, or null: 5 km 4.95-5.2 km, others ±3 %. */
  function snapMeters(km) {
    const m = km * 1000;
    for (const std of STD_METERS) {
      const [lo, hi] = std === 5000 ? [FIVE_K_KM[0] * 1000, FIVE_K_KM[1] * 1000] : [std * (1 - ATTEMPT_TOLERANCE), std * (1 + ATTEMPT_TOLERANCE)];
      if (m >= lo - 1e-6 && m <= hi + 1e-6) return std;
    }
    return null;
  }
  function plausiblePace(run) { return runSeconds(run) / runKm(run) >= MIN_PLAUSIBLE_PACE; }
  /** A race-like time that can be real: 2:30-12:00 /km (the workout pace limits) and a score of 10-85. */
  function plausibleRace(seconds, meters) {
    if (!isNum(seconds) || !isNum(meters) || meters <= 0) return false;
    const pace = seconds / (meters / 1000);
    if (pace < 150 || pace > 720) return false;
    const score = dgScore(seconds, meters);
    return score >= 10 && score <= 85;
  }
  /** A run that can be real on its own (pace, distance): see PLAUSIBLE. */
  function plausibleRun(run) {
    const km = runKm(run), seconds = runSeconds(run), P = PLAUSIBLE;
    if (!isNum(km) || !isNum(seconds) || km <= 0 || seconds <= 0 || km > P.kmMax) return false;
    const pace = seconds / km;
    if (pace < P.fastest || pace > P.slowest) return false;
    return km < P.scoreFromKm || dgScore(seconds, km * 1000) <= P.scoreMax;
  }
  /** Valid runs that may feed the volume and the longest run (M5), chronological. */
  function plausibleRuns(runs) {
    const list = validRuns(runs).filter(plausibleRun);
    const P = PLAUSIBLE;
    const paces = list.filter(r => runKm(r) >= P.medianFromKm).map(r => runSeconds(r) / runKm(r)).sort((a, b) => a - b);
    if (paces.length < P.medianRuns) return list;
    const floor = P.medianShare * paces[Math.floor(paces.length / 2)];
    return list.filter(r => isRaceLike(r) || runKm(r) < P.medianFromKm || runSeconds(r) / runKm(r) >= floor);
  }
  /** A race too long to count as a training long run (M2). */
  function isLongRace(run) { return runKm(run) >= PLAUSIBLE.raceLongKm && (Runs.typeCode(run.type) === 'race' || run.allOut === true); }
  function isRaceLike(run) {
    const type = Runs.typeCode(run.type);
    return type === 'race' || type === 'test5k' || run.allOut === true;
  }

  /**
   * Anchor candidates (contract §3.1), sorted by weight (highest first; ties: newer first).
   * options: { today, goalMeters (null = goal fitness: distance factor 1, R6), maxAgeDays = 183 }.
   */
  function anchorCandidates(runs, options) {
    const opts = isObject(options) ? options : {};
    const today = requireToday(opts.today);
    const goal = isNum(opts.goalMeters) && opts.goalMeters > 0 ? opts.goalMeters : null;
    const maxAge = isNum(opts.maxAgeDays) || opts.maxAgeDays === Infinity ? opts.maxAgeDays : ANCHOR.maxAgeDays;
    const out = [];
    for (const run of validRuns(runs)) {
      const date = runDate(run);
      if (date >= today || !isRaceLike(run) || !plausiblePace(run) || run.completion === 'stopped') continue;
      const ageDays = Runs.daysBetween(date, today);
      if (ageDays > maxAge) continue;
      const meters = snapMeters(runKm(run));
      if (meters === null) continue;
      const course = run.course === undefined ? null : run.course;
      const seconds = runSeconds(run);
      const adjSeconds = courseAdjusted(seconds, meters, course);
      if (adjSeconds === null) continue;                          // 'very': excluded
      const avg = Number(run.averageHeartrate), max = Number(run.maxHeartrate);
      const hrFloor = isNum(avg) && isNum(max) && avg > 0 && max > 0 && avg < FLOOR_HR_RATIO * max;
      const floorOnly = run.allOut === false || hrFloor;
      const quality = floorOnly ? ANCHOR.halfQuality : 1;
      const distanceFactor = goal === null ? 1 : Math.exp(-Math.abs(Math.log(meters / goal)) / Math.LN2);
      const weight = Math.exp(-ageDays / ANCHOR.decayDays) * distanceFactor * quality;
      out.push({ runId: run.id, date, meters, seconds, adjSeconds, course, quality, floorOnly, ageDays, weight,
        score: dgScore(adjSeconds, meters) });
    }
    return out.sort((a, b) => b.weight - a.weight || b.date.localeCompare(a.date));
  }

  /**
   * Runs that may be all-out but are not confirmed (type 'run', effort >= 9, allOut unknown):
   * plan setup or the result view asks "Byl to běh naplno a ve formě?" before they count. Ids, newest first.
   */
  function suggestedCandidates(runs, options) {
    const opts = isObject(options) ? options : {};
    const today = requireToday(opts.today);
    return validRuns(runs).filter(run => {
      const date = runDate(run);
      return date < today && Runs.daysBetween(date, today) <= ANCHOR.maxAgeDays && Runs.typeCode(run.type) === 'run'
        && Number(run.effort) >= SUGGEST_EFFORT && (run.allOut === undefined || run.allOut === null)
        && run.course !== 'very' && snapMeters(runKm(run)) !== null && plausiblePace(run);
    }).map(r => r.id).reverse();
  }

  const inRange = (v, range) => isNum(v) && v >= range[0] && v <= range[1];
  /** Tanaka 208 − 0.7 × age from birthYear, or null (unknown or implausible year). */
  function tanakaOf(today, birthYear) {
    const year = Number(birthYear);
    if (!Number.isInteger(year) || year <= 1900) return null;
    const age = Number(today.slice(0, 4)) - year;
    if (age <= 0) return null;
    const bpm = Math.round(HR_RULES.tanaka[0] - HR_RULES.tanaka[1] * age);
    return inRange(bpm, HR_RULES.peakRange) ? bpm : null;
  }
  /**
   * HRmax: highest plausible peak on all-out candidate runs in 365 days, else Tanaka from birthYear (±11),
   * else null. A peak counts only between 120 and 220 bpm, within ±20 bpm of Tanaka when the age is known,
   * not below the run's average, and never from a run that was not all-out (floorOnly): a strap error must
   * not raise the easy cap and a jogged race must not lower it (0.6 review M9).
   */
  function hrMax(runs, today, options) {
    requireToday(today);
    const opts = isObject(options) ? options : {};
    const tanaka = tanakaOf(today, opts.birthYear);
    let best = null;
    const byId = new Map(validRuns(runs).map(r => [r.id, r]));
    for (const c of anchorCandidates(runs, { today, goalMeters: null, maxAgeDays: HR_WINDOW_DAYS })) {
      if (c.floorOnly) continue;
      const run = byId.get(c.runId);
      const peak = run ? Number(run.maxHeartrate) : NaN;
      if (!inRange(peak, HR_RULES.peakRange)) continue;
      if (tanaka !== null && Math.abs(peak - tanaka) > HR_RULES.maxTanakaGap) continue;
      const avg = Number(run.averageHeartrate);
      if (isNum(avg) && avg > peak) continue;
      if (!best || peak > best.bpm) best = { bpm: peak, source: 'observed', runId: c.runId };
    }
    if (best) return best;
    return tanaka !== null ? { bpm: tanaka, source: 'tanaka', plusMinus: HR_RULES.tanakaSd } : null;
  }

  /** LTHR estimate ("odhad"): average HR of the latest all-out 5 km / 10 km / half × factor midpoint. */
  function lthr(runs, today) {
    requireToday(today);
    const list = anchorCandidates(runs, { today, goalMeters: null })
      .filter(c => !c.floorOnly && HR_RULES.lthrFactor[c.meters])
      .sort((a, b) => b.date.localeCompare(a.date));
    const byId = new Map(validRuns(runs).map(r => [r.id, r]));
    for (const c of list) {
      const run = byId.get(c.runId);
      const avg = run ? Number(run.averageHeartrate) : NaN;
      if (!inRange(avg, HR_RULES.lthrRange)) continue;
      const [lo, hi] = HR_RULES.lthrFactor[c.meters];
      return { bpm: Math.round(avg * (lo + hi) / 2), low: Math.round(avg * lo), high: Math.round(avg * hi), source: c.runId, distanceM: c.meters };
    }
    return null;
  }

  function bpmOf(value) {
    if (isNum(value)) return value;
    if (isObject(value) && isNum(value.bpm)) return value.bpm;
    return null;
  }
  /**
   * HR caps from HRmax and/or LTHR (either may be null); null when both are unknown. Implausible values
   * (HRmax outside 120-220, LTHR outside 90-210 or above HRmax) are ignored, so a cap always fits a
   * workout target (60-220 bpm).
   */
  function hrCaps(maxHr, lthrBpm) {
    let max = bpmOf(maxHr), lt = bpmOf(lthrBpm);
    if (!inRange(max, HR_RULES.peakRange)) max = null;
    if (!inRange(lt, HR_RULES.lthrRange) || (max !== null && lt > max)) lt = null;
    if (max === null && lt === null) return null;
    const cap = (a, fa, b, fb) => {
      const parts = [];
      if (a !== null) parts.push(a * fa);
      if (b !== null) parts.push(b * fb);
      return parts.length ? Math.round(Math.min.apply(null, parts)) : null;
    };
    return {
      maxHr: max, lthr: lt,
      recoveryMax: cap(max, HR_RULES.z1MaxOfHrmax, lt, HR_RULES.z1MaxOfLthr),
      easyMax: cap(max, HR_RULES.z2CapOfHrmax, lt, HR_RULES.z2CapOfLthr),
      marathonMax: max === null ? null : Math.round(max * HR_RULES.mpCapOfHrmax)
    };
  }
  /** Accepts { maxHr, lthr } (numbers or hrMax()/lthr() results) or an Assessment.hr ({ max, lthr, caps }). */
  function hrInput(hr) {
    if (!isObject(hr)) return null;
    if (isObject(hr.caps) || 'max' in hr) return hrCaps(hr.max, hr.lthr);
    return hrCaps(hr.maxHr, hr.lthr);
  }

  /**
   * Pace (s/km) and HR zones for a score. The race paces come from the universal model applied to the
   * score's equivalent time at `fromMeters` (the anchor distance; default 5 km). Outside the model's
   * validated range the paces are held to a sane order: volume counts up to VALID.kmMax, a longer race is
   * never faster than a shorter one, and marathon pace is never slower than the slow end of easy at the score. The easy
   * range itself always starts at least 15 s/km slower than marathon pace (0.6 second review, M7).
   */
  function zones(score, options) {
    const opts = isObject(options) ? options : {};
    const km = isNum(opts.weeklyKm) ? Math.min(VALID.kmMax, opts.weeklyKm) : 0;
    const from = isNum(opts.fromMeters) && opts.fromMeters > 0 ? opts.fromMeters : 5000;
    const t = dgEquivalentTime(score, from);
    const racePace = d => predictTime(t, from, d, km) / (d / 1000);
    const F = ZONE_FRACTION;
    const easySlow = paceAtFraction(score, F.easy[0]);
    const tenK = racePace(10000);
    const fifteenK = Math.max(racePace(15000), tenK);
    const half = Math.max(racePace(21097.5), fifteenK);
    const marathon = Math.max(half, Math.min(Math.max(racePace(42195), half), easySlow));
    const easyFast = Math.max(paceAtFraction(score, F.easy[1]), marathon + EASY_BELOW_MP);
    return {
      score,
      easy: { fast: easyFast, slow: Math.max(easySlow, easyFast + EASY_MIN_WIDTH) },
      marathon, half, tenK, fifteenK,
      threshold: Math.max(paceAtFraction(score, F.threshold), tenK),   // T never faster than 10 km pace
      interval: { fast: paceAtFraction(score, F.interval[1]), slow: paceAtFraction(score, F.interval[0]) },
      rep: paceAtFraction(score, F.rep),
      sub: { 1000: fifteenK, 2000: half, 3000: { fast: half, slow: marathon } },
      hr: hrInput(opts.hr)
    };
  }

  // ---------------------------------------------------------------- basis of the accepted paces (M12)

  /** The standard distance of the first race-like run of `runIds` (the run a score came from), or null. */
  function scoreMeters(runIds, runs) {
    for (const id of Array.isArray(runIds) ? runIds : []) {
      const run = (Array.isArray(runs) ? runs : []).find(r => r && r.id === id);
      const m = run && isRaceLike(run) ? snapMeters(runKm(run)) : null;
      if (m) return m;
    }
    return null;
  }
  /**
   * paceBasis({ fitness, runs, intake, index? }) -> { fromMeters, weeklyKm } the race paces of the accepted
   * entry (default: the last one) were computed with. Fixed at acceptance, so paces never change without an
   * accepted proposal (M12): the stored fromMeters / weeklyKm when the entry has them, else derived as of
   * the entry's own date. A 'trend' entry keeps the basis of the entry it raises, a 'revert' entry takes the
   * basis of the entry whose score it restores.
   */
  function paceBasis(input) {
    const inp = isObject(input) ? input : {};
    const list = (Array.isArray(inp.fitness) ? inp.fitness : []).filter(e => isObject(e) && isNum(e.score));
    const index = Number.isInteger(inp.index) ? inp.index : list.length - 1;
    const e = list[index];
    if (!e) return { fromMeters: 5000, weeklyKm: 0 };
    let inherit = -1;
    if (e.source === 'trend') inherit = index - 1;
    else if (e.source === 'revert') {
      for (let j = index - 1; j >= 0 && inherit < 0; j--) if (Math.abs(list[j].score - e.score) < 0.005) inherit = j;
      if (inherit < 0) inherit = index - 1;
    }
    const base = inherit >= 0 ? paceBasis(Object.assign({}, inp, { fitness: list, index: inherit })) : null;
    let fromMeters = isNum(e.fromMeters) && e.fromMeters > 0 ? e.fromMeters : base ? base.fromMeters : scoreMeters(e.runIds, inp.runs) || 5000;
    let weeklyKm = isNum(e.weeklyKm) && e.weeklyKm >= 0 ? e.weeklyKm : base ? base.weeklyKm : basisKm(inp.runs, e.at, inp.intake);
    return { fromMeters, weeklyKm };
  }
  /** The weekly km a score accepted on `date` is (or was) combined with. */
  function basisKm(runs, date, intake) {
    if (!Runs.isDateKey(date)) return 0;
    const km = typicalWeeklyKm(Array.isArray(runs) ? runs : [], date, { declaredKm: isObject(intake) ? intake.weeklyKm : null }).km;
    return isNum(km) ? round2(km) : 0;
  }

  // ---------------------------------------------------------------- predictions

  /** Accepts a number or a personalBias() result; returns the b to apply (0 when not applied). */
  function biasOf(pb) {
    if (isNum(pb)) return pb;
    if (isObject(pb) && pb.applied && isNum(pb.b)) return pb.b;
    return 0;
  }
  function anchorList(anchorPair) {
    if (!isObject(anchorPair)) return [];
    const list = 'primary' in anchorPair ? [anchorPair.primary, anchorPair.secondary] : [anchorPair];
    return list.filter(isObject).map(c => ({
      t: isNum(c.adjSeconds) ? c.adjSeconds : isNum(c.seconds) ? c.seconds : c.t,
      d: isNum(c.meters) ? c.meters : c.d,
      c
    })).filter(a => isNum(a.t) && a.t > 0 && isNum(a.d) && a.d > 0);
  }
  function rawPredict(list, d2, km) {
    return list.length >= 2 ? predictTwo(list[0], list[1], d2, km) : predictTime(list[0].t, list[0].d, d2, km);
  }
  function nearOf(list, d2) {
    return list.reduce((a, b) => Math.abs(Math.log(d2 / b.d)) < Math.abs(Math.log(d2 / a.d)) ? b : a);
  }

  /**
   * Prediction for goalMeters from anchorPair ({ primary, secondary } candidates, or one { seconds|adjSeconds,
   * meters }) at weeklyKm (null = unknown: computed at 0 km and flagged). options: { personalBias (number or
   * personalBias() result), today, projectionKm } -> Prediction, or null without a usable anchor.
   */
  function prediction(anchorPair, goalMeters, weeklyKm, options) {
    const opts = isObject(options) ? options : {};
    const list = anchorList(anchorPair);
    if (!list.length || !isNum(goalMeters) || goalMeters <= 0) return null;
    const known = isNum(weeklyKm);
    const km = known ? weeklyKm : 0;
    const b = biasOf(opts.personalBias);
    const near = nearOf(list, goalMeters);
    const seconds = rawPredict(list, goalMeters, km) * Math.exp(b);
    const bd = band(seconds, goalMeters, km, { fromMeters: near.d });

    const flags = new Set();
    if (!known || km < LOW_KM) flags.add('lowVolume');
    if (bd.key === 'M' && seconds > MARATHON_SLOW_SECONDS) flags.add('marathonSlow');
    const ages = list.map(a => isNum(a.c.ageDays) ? a.c.ageDays
      : (opts.today && a.c.date && Runs.isDateKey(opts.today) && Runs.isDateKey(a.c.date) ? Runs.daysBetween(a.c.date, opts.today) : 0));
    if (ages.some(age => age > ANCHOR.maxAgeDays)) flags.add('anchorOld');
    if (list.some(a => a.c.floorOnly === true)) flags.add('anchorFloor');
    const score = dgScore(near.t, near.d);
    const marathon = rawPredict(list, 42195, km) * Math.exp(b);
    if (score < VALID.scoreMin || score > VALID.scoreMax || !known || km < VALID.kmMin || km > VALID.kmMax
      || marathon > VALID.marathonMaxSeconds) flags.add('outOfRange');
    const flagList = orderFlags(flags);

    const out = {
      meters: goalMeters, seconds, p50: bd.p50, p80: bd.p80, pct: bd.pct, key: bd.key,
      lowConfidence: flagList.length > 0, outOfRange: flags.has('outOfRange'), flags: flagList,
      modelVersion: MODEL_VERSION, personalBias: b,
      shadow: { riegel106: riegel(near.t, near.d, goalMeters, 1.06), danielsGilbert: dgEquivalentTime(score, goalMeters) }
    };
    if (isNum(opts.projectionKm)) {
      const ps = rawPredict(list, goalMeters, opts.projectionKm) * Math.exp(b);
      const pb = band(ps, goalMeters, opts.projectionKm, { fromMeters: near.d });
      out.projection = { seconds: ps, p50: pb.p50, p80: pb.p80, weeklyKm: opts.projectionKm };
    }
    return out;
  }

  /** Goal realism against TODAY's bands (report §3): inside/slower than 50 % realistic, to 80 % ambitious. */
  function realism(targetSeconds, pred) {
    if (!isNum(targetSeconds) || targetSeconds <= 0 || !isObject(pred) || !Array.isArray(pred.p50) || !Array.isArray(pred.p80)) return null;
    if (targetSeconds >= pred.p50[0]) return 'realistic';
    if (targetSeconds >= pred.p80[0]) return 'ambitious';
    return 'unrealistic';
  }

  /** Shrunk personal correction b = Σr / (n + 3) from honest (not late) results; applied when n >= 2. */
  function personalBias(predictionLog) {
    const rs = (Array.isArray(predictionLog) ? predictionLog : []).map(e => {
      if (isNum(e)) return e;
      if (isObject(e) && !e.late && isObject(e.result) && isNum(e.result.residual)) return e.result.residual;
      return null;
    }).filter(isNum);
    const n = rs.length;
    return { b: n ? rs.reduce((s, r) => s + r, 0) / (n + 3) : 0, n, applied: n >= 2 };
  }

  // ---------------------------------------------------------------- signals

  /** Resting-HR readiness signal (SIGNALS.restingHr). Logs dated after today are ignored. */
  function restingHrSignal(recoveryLogs, today) {
    requireToday(today);
    const S = SIGNALS.restingHr;
    const logs = (Array.isArray(recoveryLogs) ? recoveryLogs : [])
      .filter(l => isObject(l) && Runs.isDateKey(l.date) && isNum(l.restingHr) && l.restingHr >= 30 && l.restingHr <= 120 && l.date <= today)
      .sort((a, b) => a.date.localeCompare(b.date));
    const recentFrom = Runs.addDays(today, -(S.recentDays - 1));
    const baseFrom = Runs.addDays(recentFrom, -S.baselineDays);
    const values = logs.filter(l => l.date >= recentFrom).map(l => l.restingHr);
    const base = logs.filter(l => l.date >= baseFrom && l.date < recentFrom).map(l => l.restingHr);
    const baseline = base.length ? mean(base) : null;
    let level = null;
    if (base.length >= S.baselineMin) {
      const raised = values.filter(v => v / baseline - 1 >= S.rise - 1e-9).length;
      if (raised >= S.minDays) level = 'red';
    }
    return { level, baseline, values, n: base.length };
  }

  /**
   * Easy-run efficiency (SIGNALS.efficiency): beats per km = avg HR × pace / 60 on type 'easy' runs with
   * HR, dated before today (and with avg HR <= hrCap when given). recent = mean of the last 3, baseline =
   * mean and sample SD of the 10 before them (the full window is required). elevated: recent > baseline
   * + 2 SD (yellow readiness); improved: recent < baseline − 2 SD (a real response, for doseIncrease).
   */
  function easyEfficiency(runs, today, options) {
    requireToday(today);
    const opts = isObject(options) ? options : {};
    const S = SIGNALS.efficiency;
    const cap = isNum(opts.hrCap) ? opts.hrCap : null;
    const idx = validRuns(runs).filter(r => runDate(r) < today && Runs.typeCode(r.type) === 'easy'
      && isNum(Number(r.averageHeartrate)) && Number(r.averageHeartrate) > 0 && (cap === null || Number(r.averageHeartrate) <= cap))
      .map(r => Number(r.averageHeartrate) * (runSeconds(r) / runKm(r)) / 60);
    const recentList = idx.slice(-S.runs);
    const baseList = idx.slice(0, Math.max(0, idx.length - S.runs)).slice(-S.baselineRuns);
    const recent = recentList.length === S.runs ? mean(recentList) : null;
    const baseline = baseList.length ? mean(baseList) : null;
    const sd = baseList.length >= 2 ? sampleSd(baseList) : null;
    const ready = recent !== null && baseList.length >= S.baselineRuns;
    return {
      recent, baseline, sd, n: baseList.length,
      elevated: ready && recent > baseline + S.sd * sd,
      improved: ready && recent < baseline - S.sd * sd
    };
  }

  // ---------------------------------------------------------------- assessment

  function goalMetersOf(profile) {
    if (!isObject(profile) || profile.goalType === 'fitness') return null;
    const km = Number(profile.goalDistanceKm);
    return isNum(km) && km > 0 ? nearestInLog(km * 1000, GOAL_METERS) : null;
  }
  function lastFitness(training) {
    const list = isObject(training) && Array.isArray(training.fitness) ? training.fitness.filter(e => isObject(e) && isNum(e.score)) : [];
    return list.length ? list[list.length - 1] : null;
  }
  /** Planned mean km of the last 8 weeks before the taper (the "Pokud splníš plán" projection volume). */
  function projectionKmOf(plan) {
    if (!isObject(plan) || !Array.isArray(plan.weeks)) return null;
    const firstTaper = plan.weeks.findIndex(w => w && (w.kind === 'taper' || w.kind === 'race'));
    const before = (firstTaper < 0 ? plan.weeks : plan.weeks.slice(0, firstTaper)).filter(w => w && isNum(w.plannedKm));
    const last = before.slice(-PROJECTION_WEEKS);
    return last.length ? mean(last.map(w => w.plannedKm)) : null;
  }

  /**
   * assess({ runs, profile, training, today }) -> Assessment (contract §2.1, §3).
   * Extra fields beyond the contract: `suggested` (suggestedCandidates ids) and hr = { max, lthr, caps }.
   */
  function assess(input) {
    const inp = isObject(input) ? input : {};
    const today = requireToday(inp.today);
    const runs = Array.isArray(inp.runs) ? inp.runs : [];
    const profile = isObject(inp.profile) ? inp.profile : {};
    const training = isObject(inp.training) ? inp.training : {};
    const intake = isObject(training.intake) ? training.intake : {};
    const plan = isObject(training.plan) ? training.plan : null;

    const excludeWeeks = plan && Array.isArray(plan.weeks)
      ? plan.weeks.filter(w => w && ['recovery', 'taper', 'race'].includes(w.kind)).map(w => w.start) : [];
    const weekly = typicalWeeklyKm(runs, today, { declaredKm: intake.weeklyKm, excludeWeeks });
    const longest30 = longestRecent(runs, today, 30);
    const goalMeters = goalMetersOf(profile);

    let candidates = anchorCandidates(runs, { today, goalMeters });
    if (!candidates.length) candidates = anchorCandidates(runs, { today, goalMeters, maxAgeDays: Infinity }); // anchorOld fallback
    const anchor = candidates.length ? { primary: candidates[0], secondary: candidates[1] || null } : null;
    const candidateScore = anchor ? round2(anchor.primary.score) : null;

    const fit = lastFitness(training);
    const accepted = fit ? { score: fit.score, at: fit.at, source: fit.source } : null;
    // M7: a score this old must not set paces: older than 183 days when the plan was made (or with no plan),
    // or older than a year. The plan then starts with a test (VeyvoPlanner.generate).
    const scoreAge = fit && Runs.isDateKey(fit.at) ? Runs.daysBetween(fit.at, today) : 0;
    const planMade = plan && plan.status !== 'archived' && Runs.isDateKey(plan.createdAt) ? plan.createdAt : null;
    const ageAtPlan = planMade && fit && fit.at < planMade ? Runs.daysBetween(fit.at, planMade) : planMade ? 0 : scoreAge;
    const scoreStale = !!fit && (ageAtPlan > ANCHOR.maxAgeDays || scoreAge > SCORE_MAX_AGE_DAYS);

    const max = hrMax(runs, today, { birthYear: profile.birthYear });
    const lt = lthr(runs, today);
    const caps = hrCaps(max, lt);
    const hr = caps ? { max, lthr: lt, caps } : null;

    const statusScore = accepted ? accepted.score : candidateScore;
    const beginner = intake.level === 'beginner' || (statusScore !== null
      && (statusScore < BEGINNER.minScore || dgEquivalentTime(statusScore, 5000) > BEGINNER.fiveKSeconds));
    const status = beginner ? 'beginner' : (accepted || anchor ? 'anchored' : 'none');

    const base = {
      status, accepted, anchor, candidateScore, weeklyKm: weekly, longest30, hr,
      zones: null, paceBasis: null, scoreAgeDays: fit ? scoreAge : null, scoreStale,
      predictions: {}, goal: null, realism: null, flags: [],
      suggested: suggestedCandidates(runs, { today })
    };
    if (status !== 'anchored') return base;

    // Anchor for predictions: the candidates, else the accepted score's equivalent at its run's distance.
    // The race paces keep the distance and the weekly km of the moment the score was accepted (M12).
    const basis = fit ? paceBasis({ fitness: training.fitness, runs, intake }) : { fromMeters: 5000, weeklyKm: 0 };
    const fromMeters = basis.fromMeters;
    let pair = anchor;
    if (!pair) {
      const ageDays = Runs.isDateKey(accepted.at) ? Runs.daysBetween(accepted.at, today) : 0;
      pair = { primary: { meters: fromMeters, adjSeconds: dgEquivalentTime(accepted.score, fromMeters), ageDays, floorOnly: false }, secondary: null };
    }
    const km = weekly.km;
    const bias = personalBias(training.predictions);
    const predictions = {};
    for (const m of PREDICT_METERS) predictions[m] = prediction(pair, m, km, { personalBias: bias, today });
    const goal = goalMeters === null ? null
      : prediction(pair, goalMeters, km, { personalBias: bias, today, projectionKm: plan ? projectionKmOf(plan) : null });

    const flags = new Set(predictions[42195].flags.filter(f => f !== 'marathonSlow'));  // runner-level flags
    if (goal) goal.flags.forEach(f => flags.add(f));
    if (scoreAge > ANCHOR.maxAgeDays) flags.add('scoreOld');
    return Object.assign(base, {
      zones: accepted && !scoreStale ? zones(accepted.score, { weeklyKm: basis.weeklyKm, hr: caps, fromMeters }) : null,
      paceBasis: accepted ? basis : null,
      predictions, goal,
      realism: goal && isNum(profile.targetSeconds) ? realism(profile.targetSeconds, goal) : null,
      flags: orderFlags(flags)
    });
  }

  // ---------------------------------------------------------------- stored records and legacy shape

  /**
   * Frozen prediction record (contract §7.1 PredictionLogEntry). goal: { meters } or meters.
   * late = options.late, else today >= raceDate (frozen when the result may already be known).
   */
  function freezeRecord(input) {
    const inp = isObject(input) ? input : {};
    const today = requireToday(inp.today);
    const a = isObject(inp.assessment) ? inp.assessment : null;
    const meters = isNum(inp.goal) ? inp.goal : isObject(inp.goal) && isNum(inp.goal.meters) ? inp.goal.meters : null;
    const raceDate = inp.raceDate;
    if (!a || meters === null || !Runs.isDateKey(raceDate)) return null;
    let pred = a.goal && a.goal.meters === meters ? a.goal : (a.predictions && a.predictions[meters]) || null;
    if (!pred && a.anchor) pred = prediction(a.anchor, meters, a.weeklyKm ? a.weeklyKm.km : null, { today });
    if (!pred) return null;
    const p = a.anchor ? a.anchor.primary : null;
    const r = Math.round;
    return {
      id: raceDate + '|' + meters, raceDate, meters, frozenAt: today,
      late: typeof inp.late === 'boolean' ? inp.late : today >= raceDate,
      modelVersion: MODEL_VERSION, rulesVersion: isNum(inp.rulesVersion) ? inp.rulesVersion : null,
      anchor: p ? {
        runIds: [p.runId].concat(a.anchor.secondary ? [a.anchor.secondary.runId] : []),
        meters: p.meters, seconds: p.adjSeconds, score: round2(p.score), ageDays: p.ageDays, quality: p.quality
      } : (a.accepted ? { runIds: [], meters: null, seconds: null, score: a.accepted.score, ageDays: null, quality: null } : null),
      weeklyKm: a.weeklyKm ? a.weeklyKm.km : null,
      seconds: r(pred.seconds), p50: pred.p50.map(r), p80: pred.p80.map(r),
      lowConfidence: pred.lowConfidence, outOfRange: pred.outOfRange, flags: pred.flags.slice(),
      personalBias: pred.personalBias || 0,
      shadow: { riegel106: r(pred.shadow.riegel106), danielsGilbert: r(pred.shadow.danielsGilbert) },
      result: null
    };
  }

  /**
   * VeyvoWorkouts.derivePaces()-shaped paces from current-fitness zones (whole seconds), so the library,
   * zwo.optionsFromPaces, the workout sheet and nutrition keep working:
   *   easy = E range; rep400 = R at 100-102 %; rep1k = I range; threshold = T at 100-102 % (D11);
   *   currentSecPerKm = the score's 5 km equivalent pace; goalSecPerKm = target / 5, else current.
   */
  function legacyPaces(z, options) {
    if (!isObject(z) || !isNum(z.score)) return null;
    const opts = isObject(options) ? options : {};
    const target = isNum(opts.targetSeconds) && opts.targetSeconds > 0 ? opts.targetSeconds : null;
    const five = Math.round(dgEquivalentTime(z.score, 5000));
    const current = Math.round(five / 5);
    const range = (fast, slow) => ({ fastSecPerKm: Math.round(fast), slowSecPerKm: Math.round(slow) });
    return {
      goalSecPerKm: target !== null ? Math.round(target / 5) : current,
      currentSecPerKm: current,
      easy: range(z.easy.fast, z.easy.slow),
      rep400: range(pctOfPace(z.rep, 1.02), z.rep),
      rep1k: range(z.interval.fast, z.interval.slow),
      threshold: range(pctOfPace(z.threshold, 1.02), z.threshold),
      basis: { best5kSeconds: five, targetSeconds: target, currentFromGoal: false, goalFromBest: target === null, score: z.score, source: 'fitness' },
      goalReached: target !== null && five <= target
    };
  }

  const api = {
    MODEL_VERSION, COEF, STD_METERS, LEVEL_CUTS_S, BANDS, LOW_KM_BANDS, EXTRAPOLATION_80, COURSE_ADJ, VALID,
    ZONE_FRACTION, HR_RULES, ANCHOR, BEGINNER, SIGNALS,
    // formulas
    dgScore, velocityAtVo2, paceAtFraction, dgEquivalentTime, riegel, courseAdjusted, predictTime, predictTwo, band, pctOfPace,
    // from the runner's data
    typicalWeeklyKm, longestRecent, anchorCandidates, suggestedCandidates, hrMax, lthr, hrCaps, zones, assess, prediction,
    realism, restingHrSignal, easyEfficiency, personalBias, freezeRecord, legacyPaces,
    snapMeters, scoreMeters, paceBasis, basisKm, plausibleRace,
    // 0.6 second review (contract §14.11)
    PLAUSIBLE, plausibleRun, plausibleRuns, isLongRace
  };
  Object.freeze(api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.VeyvoFitness = api;
})(globalThis);
